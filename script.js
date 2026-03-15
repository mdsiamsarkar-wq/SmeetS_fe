/* ══════════════════════════════════════════════════════
   NexMeet — script.js
   Full WebRTC mesh + Socket.io signaling
══════════════════════════════════════════════════════ */

// ─────────────────────────────────────────────────────
// CONFIGURATION
// Replace this URL with your deployed Render backend URL
// when you deploy. For local testing, keep it as-is.
// ─────────────────────────────────────────────────────
const SIGNALING_SERVER =
  window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1"
    ? "http://localhost:3000"
    : "https://YOUR_RENDER_APP.onrender.com"; // <── replace after deploy

// STUN servers (free Google STUN for NAT traversal)
const ICE_SERVERS = {
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
  ],
};

// ─────────────────────────────────────────────────────
// STATE
// ─────────────────────────────────────────────────────
let socket;
let localStream = null;
let screenStream = null;
let myName = "";
let myRoom = "";
let isMicOn = true;
let isCamOn = true;
let isSharingScreen = false;
let callStartTime = null;
let timerInterval = null;
let unreadMessages = 0;

// Map of peerId → { pc: RTCPeerConnection, stream: MediaStream }
const peers = {};

// ─────────────────────────────────────────────────────
// DOM REFERENCES
// ─────────────────────────────────────────────────────
const lobbyScreen = document.getElementById("lobby");
const roomScreen  = document.getElementById("room");
const videoGrid   = document.getElementById("videoGrid");
const roomLabel   = document.getElementById("roomLabel");
const timerEl     = document.getElementById("callTimer");
const peerCountEl = document.getElementById("participantCount");
const chatPanel   = document.getElementById("chatPanel");
const chatMessages= document.getElementById("chatMessages");
const chatInput   = document.getElementById("chatInput");
const chatBadge   = document.getElementById("chatBadge");

// ─────────────────────────────────────────────────────
// LOBBY LOGIC
// ─────────────────────────────────────────────────────
document.getElementById("genBtn").addEventListener("click", () => {
  document.getElementById("roomInput").value = generateRoomId();
});

document.getElementById("joinBtn").addEventListener("click", joinRoom);
document.getElementById("nameInput").addEventListener("keydown", e => {
  if (e.key === "Enter") document.getElementById("roomInput").focus();
});
document.getElementById("roomInput").addEventListener("keydown", e => {
  if (e.key === "Enter") joinRoom();
});

function generateRoomId() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from({ length: 8 }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
}

async function joinRoom() {
  myName = document.getElementById("nameInput").value.trim() || "Guest";
  myRoom = document.getElementById("roomInput").value.trim().toUpperCase();
  if (!myRoom) { showToast("⚠ Please enter a Room ID"); return; }

  // Switch screens
  lobbyScreen.classList.remove("active");
  roomScreen.classList.add("active");
  roomLabel.textContent = `Room: ${myRoom}`;

  try {
    localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
  } catch (err) {
    showToast("⚠ Could not access camera/mic. Check permissions.");
    console.error(err);
    localStream = new MediaStream(); // empty stream so app keeps working
  }

  // Add local tile
  addVideoTile("local", localStream, `${myName} (You)`, true);

  // Connect to signaling server
  socket = io(SIGNALING_SERVER, { transports: ["websocket"] });
  setupSocketListeners();

  // Start timer
  callStartTime = Date.now();
  timerInterval = setInterval(updateTimer, 1000);
}

// ─────────────────────────────────────────────────────
// SOCKET.IO SIGNALING
// ─────────────────────────────────────────────────────
function setupSocketListeners() {
  socket.on("connect", () => {
    socket.emit("join-room", { room: myRoom, name: myName });
  });

  // Server tells us who is already in the room
  socket.on("room-users", async ({ users }) => {
    for (const user of users) {
      if (user.id !== socket.id) {
        await createPeerConnection(user.id, user.name, true); // initiator
      }
    }
    updateParticipantCount();
  });

  // New user joined → they will initiate, we just wait for offer
  socket.on("user-joined", ({ id, name }) => {
    showSystemMsg(`${name} joined`);
    updateParticipantCount();
  });

  // Incoming WebRTC offer
  socket.on("offer", async ({ from, name, sdp }) => {
    await createPeerConnection(from, name, false);
    const pc = peers[from].pc;
    await pc.setRemoteDescription(new RTCSessionDescription(sdp));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    socket.emit("answer", { to: from, sdp: pc.localDescription });
  });

  // Incoming answer to our offer
  socket.on("answer", async ({ from, sdp }) => {
    const peer = peers[from];
    if (!peer) return;
    await peer.pc.setRemoteDescription(new RTCSessionDescription(sdp));
  });

  // Incoming ICE candidate
  socket.on("ice-candidate", async ({ from, candidate }) => {
    const peer = peers[from];
    if (!peer) return;
    try { await peer.pc.addIceCandidate(new RTCIceCandidate(candidate)); }
    catch (e) { /* benign race condition */ }
  });

  // User left
  socket.on("user-left", ({ id, name }) => {
    showSystemMsg(`${name} left`);
    removePeer(id);
    updateParticipantCount();
  });

  // Chat message
  socket.on("chat-message", ({ name, text }) => {
    appendChatMsg(name, text, false);
    if (chatPanel.classList.contains("hidden")) {
      unreadMessages++;
      chatBadge.textContent = unreadMessages;
      chatBadge.classList.remove("hidden");
    }
  });
}

// ─────────────────────────────────────────────────────
// WebRTC PEER CONNECTION
// ─────────────────────────────────────────────────────
async function createPeerConnection(peerId, peerName, isInitiator) {
  const pc = new RTCPeerConnection(ICE_SERVERS);
  peers[peerId] = { pc, name: peerName };

  // Add local tracks to the connection
  if (localStream) {
    localStream.getTracks().forEach(track => pc.addTrack(track, localStream));
  }

  // ICE candidate: send to peer via signaling server
  pc.onicecandidate = ({ candidate }) => {
    if (candidate) {
      socket.emit("ice-candidate", { to: peerId, candidate });
    }
  };

  // When we receive remote tracks
  pc.ontrack = (event) => {
    const [remoteStream] = event.streams;
    if (document.getElementById(`tile-${peerId}`)) return; // already added
    addVideoTile(peerId, remoteStream, peerName, false);
  };

  // Connection state
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
      removePeer(peerId);
    }
  };

  // If initiator, create and send offer
  if (isInitiator) {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    socket.emit("offer", { to: peerId, name: myName, sdp: pc.localDescription });
  }

  return pc;
}

function removePeer(peerId) {
  if (peers[peerId]) {
    peers[peerId].pc.close();
    delete peers[peerId];
  }
  const tile = document.getElementById(`tile-${peerId}`);
  if (tile) tile.remove();
  updateGrid();
}

// ─────────────────────────────────────────────────────
// VIDEO TILES
// ─────────────────────────────────────────────────────
function addVideoTile(id, stream, label, isLocal) {
  const tile = document.createElement("div");
  tile.className = "video-tile";
  tile.id = `tile-${id}`;

  const video = document.createElement("video");
  video.autoplay = true;
  video.playsInline = true;
  if (isLocal) video.muted = true; // prevent echo
  video.srcObject = stream;

  const nameTag = document.createElement("div");
  nameTag.className = "name-tag";
  nameTag.textContent = label;

  const mutedIcon = document.createElement("div");
  mutedIcon.className = "muted-icon";
  mutedIcon.textContent = "🔇";

  const avatar = document.createElement("div");
  avatar.className = "avatar-placeholder";
  avatar.textContent = label.charAt(0).toUpperCase();

  tile.appendChild(video);
  tile.appendChild(nameTag);
  tile.appendChild(mutedIcon);
  tile.appendChild(avatar);
  videoGrid.appendChild(tile);
  updateGrid();
}

function updateGrid() {
  const count = videoGrid.children.length;
  videoGrid.className = "video-area";
  if (count > 1) videoGrid.classList.add(`grid-${Math.min(count, 6)}`);
}

// ─────────────────────────────────────────────────────
// CONTROLS
// ─────────────────────────────────────────────────────

// Toggle Microphone
document.getElementById("btnMic").addEventListener("click", () => {
  if (!localStream) return;
  isMicOn = !isMicOn;
  localStream.getAudioTracks().forEach(t => (t.enabled = isMicOn));
  toggleActiveState("btnMic", isMicOn);
  showToast(isMicOn ? "🎙 Mic on" : "🔇 Mic off");

  // Notify peers about mute status
  socket?.emit("mute-status", { room: myRoom, muted: !isMicOn });
});

// Toggle Camera
document.getElementById("btnCam").addEventListener("click", async () => {
  if (!localStream) return;
  isCamOn = !isCamOn;
  localStream.getVideoTracks().forEach(t => (t.enabled = isCamOn));
  toggleActiveState("btnCam", isCamOn);
  const tile = document.getElementById("tile-local");
  if (tile) tile.classList.toggle("no-video", !isCamOn);
  showToast(isCamOn ? "📹 Camera on" : "📷 Camera off");
});

// Screen Share
document.getElementById("btnScreen").addEventListener("click", async () => {
  if (!isSharingScreen) {
    try {
      screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      const screenTrack = screenStream.getVideoTracks()[0];

      // Replace video track in all peer connections
      for (const peerId in peers) {
        const sender = peers[peerId].pc.getSenders().find(s => s.track?.kind === "video");
        if (sender) sender.replaceTrack(screenTrack);
      }

      // Show screen in local tile
      const localVideo = document.querySelector("#tile-local video");
      if (localVideo) localVideo.srcObject = screenStream;

      isSharingScreen = true;
      toggleActiveState("btnScreen", true);
      showToast("🖥 Screen sharing started");

      // When user stops via browser UI
      screenTrack.onended = () => stopScreenShare();
    } catch (err) {
      showToast("⚠ Screen share cancelled or not supported");
    }
  } else {
    stopScreenShare();
  }
});

async function stopScreenShare() {
  if (!isSharingScreen) return;
  screenStream?.getTracks().forEach(t => t.stop());

  // Restore camera track
  const camTrack = localStream?.getVideoTracks()[0];
  if (camTrack) {
    for (const peerId in peers) {
      const sender = peers[peerId].pc.getSenders().find(s => s.track?.kind === "video");
      if (sender) sender.replaceTrack(camTrack);
    }
    const localVideo = document.querySelector("#tile-local video");
    if (localVideo) localVideo.srcObject = localStream;
  }

  isSharingScreen = false;
  toggleActiveState("btnScreen", false);
  showToast("🖥 Screen share stopped");
}

// Leave
document.getElementById("btnLeave").addEventListener("click", leaveRoom);

function leaveRoom() {
  // Stop all media
  localStream?.getTracks().forEach(t => t.stop());
  screenStream?.getTracks().forEach(t => t.stop());

  // Close all peer connections
  for (const id in peers) peers[id].pc.close();

  // Disconnect socket
  socket?.disconnect();

  // Clear timer
  clearInterval(timerInterval);

  // Reset state
  localStream = null; screenStream = null;
  isMicOn = true; isCamOn = true; isSharingScreen = false;
  Object.keys(peers).forEach(k => delete peers[k]);

  // Clear video grid
  videoGrid.innerHTML = "";

  // Go back to lobby
  roomScreen.classList.remove("active");
  lobbyScreen.classList.add("active");
}

// Chat
document.getElementById("btnChat").addEventListener("click", () => {
  chatPanel.classList.toggle("hidden");
  if (!chatPanel.classList.contains("hidden")) {
    unreadMessages = 0;
    chatBadge.classList.add("hidden");
    chatInput.focus();
  }
});
document.getElementById("closeChat").addEventListener("click", () => {
  chatPanel.classList.add("hidden");
});
document.getElementById("sendMsg").addEventListener("click", sendChatMessage);
chatInput.addEventListener("keydown", e => {
  if (e.key === "Enter") sendChatMessage();
});

function sendChatMessage() {
  const text = chatInput.value.trim();
  if (!text) return;
  socket.emit("chat-message", { room: myRoom, name: myName, text });
  appendChatMsg(myName, text, true);
  chatInput.value = "";
}

function appendChatMsg(name, text, isSelf) {
  const div = document.createElement("div");
  div.className = `chat-msg${isSelf ? " self" : ""}`;
  div.innerHTML = `<span class="msg-sender">${name}</span>
                   <div class="msg-bubble">${escapeHtml(text)}</div>`;
  chatMessages.appendChild(div);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function showSystemMsg(text) {
  const div = document.createElement("div");
  div.className = "system-msg";
  div.textContent = text;
  chatMessages.appendChild(div);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

// ─────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────
function toggleActiveState(btnId, isOn) {
  document.getElementById(btnId).classList.toggle("active", isOn);
}

function updateParticipantCount() {
  const count = Object.keys(peers).length + 1;
  peerCountEl.textContent = `${count} participant${count !== 1 ? "s" : ""}`;
}

function updateTimer() {
  const elapsed = Math.floor((Date.now() - callStartTime) / 1000);
  const m = String(Math.floor(elapsed / 60)).padStart(2, "0");
  const s = String(elapsed % 60).padStart(2, "0");
  timerEl.textContent = `${m}:${s}`;
}

function escapeHtml(str) {
  return str.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
}

function showToast(msg) {
  const existing = document.querySelector(".toast");
  if (existing) existing.remove();
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.textContent = msg;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 2600);
}