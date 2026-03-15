/* ══════════════════════════════════════════════════════
   NexMeet — script.js (SCREEN SHARE FIXED)
   Key fix: renegotiation after replaceTrack()
══════════════════════════════════════════════════════ */

const SIGNALING_SERVER =
  window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1"
    ? "http://localhost:3000"
    : "https://YOUR_RENDER_APP.onrender.com"; // <── replace with your Render URL

const ICE_SERVERS = {
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
  ],
};

// ─────────────────────────────────────────────────────
// DEBUG: Check devices on page load
// ─────────────────────────────────────────────────────
async function checkDevices() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const hasVideo = devices.some(d => d.kind === "videoinput");
    const hasAudio = devices.some(d => d.kind === "audioinput");
    console.log("Camera:", hasVideo, "| Mic:", hasAudio);
    if (!hasVideo) showToast("⚠ No camera detected");
    if (!hasAudio) showToast("⚠ No microphone detected");
  } catch (e) {
    console.error("Device check failed:", e);
  }
}
navigator.mediaDevices?.addEventListener("devicechange", checkDevices);
checkDevices();

// ─────────────────────────────────────────────────────
// STATE
// ─────────────────────────────────────────────────────
let socket;
let localStream    = null;
let screenStream   = null;
let myName         = "";
let myRoom         = "";
let isMicOn        = true;
let isCamOn        = true;
let isSharingScreen = false;
let callStartTime  = null;
let timerInterval  = null;
let unreadMessages = 0;

const peers = {}; // peerId → { pc, name }

// ─────────────────────────────────────────────────────
// DOM
// ─────────────────────────────────────────────────────
const lobbyScreen  = document.getElementById("lobby");
const roomScreen   = document.getElementById("room");
const videoGrid    = document.getElementById("videoGrid");
const roomLabel    = document.getElementById("roomLabel");
const timerEl      = document.getElementById("callTimer");
const peerCountEl  = document.getElementById("participantCount");
const chatPanel    = document.getElementById("chatPanel");
const chatMessages = document.getElementById("chatMessages");
const chatInput    = document.getElementById("chatInput");
const chatBadge    = document.getElementById("chatBadge");

// ─────────────────────────────────────────────────────
// LOBBY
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

  lobbyScreen.classList.remove("active");
  roomScreen.classList.add("active");
  roomLabel.textContent = `Room: ${myRoom}`;

  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: { echoCancellation: true, noiseSuppression: true }
    });
  } catch (err) {
    console.warn("Video+audio failed:", err.name);
    try {
      localStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      showToast("⚠ Camera not available — audio only");
    } catch (err2) {
      console.warn("Audio also failed:", err2.name);
      showToast("⚠ No camera or mic. Check permissions.");
      localStream = new MediaStream();
    }
  }

  addVideoTile("local", localStream, `${myName} (You)`, true);

  socket = io(SIGNALING_SERVER, { transports: ["websocket"] });
  setupSocketListeners();

  callStartTime = Date.now();
  timerInterval = setInterval(updateTimer, 1000);
}

// ─────────────────────────────────────────────────────
// SOCKET LISTENERS
// ─────────────────────────────────────────────────────
function setupSocketListeners() {
  socket.on("connect", () => {
    socket.emit("join-room", { room: myRoom, name: myName });
  });

  socket.on("room-users", async ({ users }) => {
    for (const user of users) {
      if (user.id !== socket.id) {
        await createPeerConnection(user.id, user.name, true);
      }
    }
    updateParticipantCount();
  });

  socket.on("user-joined", ({ id, name }) => {
    showSystemMsg(`${name} joined`);
    updateParticipantCount();
  });

  socket.on("offer", async ({ from, name, sdp }) => {
    // Create peer connection if it doesn't exist yet
    if (!peers[from]) {
      await createPeerConnection(from, name, false);
    }
    const pc = peers[from].pc;
    await pc.setRemoteDescription(new RTCSessionDescription(sdp));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    socket.emit("answer", { to: from, sdp: pc.localDescription });
  });

  socket.on("answer", async ({ from, sdp }) => {
    const peer = peers[from];
    if (!peer) return;
    // Only set if we're in the right state
    if (peer.pc.signalingState === "have-local-offer") {
      await peer.pc.setRemoteDescription(new RTCSessionDescription(sdp));
    }
  });

  socket.on("ice-candidate", async ({ from, candidate }) => {
    const peer = peers[from];
    if (!peer) return;
    try { await peer.pc.addIceCandidate(new RTCIceCandidate(candidate)); }
    catch (e) { /* race condition, safe to ignore */ }
  });

  socket.on("user-left", ({ id, name }) => {
    showSystemMsg(`${name} left`);
    removePeer(id);
    updateParticipantCount();
  });

  socket.on("chat-message", ({ name, text }) => {
    appendChatMsg(name, text, false);
    if (chatPanel.classList.contains("hidden")) {
      unreadMessages++;
      chatBadge.textContent = unreadMessages;
      chatBadge.classList.remove("hidden");
    }
  });

  socket.on("screen-share-started", ({ name }) => {
    showToast(`🖥 ${name} is sharing their screen`);
  });

  socket.on("screen-share-stopped", ({ name }) => {
    showToast(`🖥 ${name} stopped sharing`);
  });
}

// ─────────────────────────────────────────────────────
// PEER CONNECTION
// ─────────────────────────────────────────────────────
async function createPeerConnection(peerId, peerName, isInitiator) {
  const pc = new RTCPeerConnection(ICE_SERVERS);
  peers[peerId] = { pc, name: peerName };

  // Add all local tracks
  if (localStream) {
    localStream.getTracks().forEach(track => pc.addTrack(track, localStream));
  }

  // Send ICE candidates
  pc.onicecandidate = ({ candidate }) => {
    if (candidate) socket.emit("ice-candidate", { to: peerId, candidate });
  };

  // ── KEY FIX: handle renegotiation ──────────────────
  // This fires when tracks are added/replaced and a new offer is needed
  pc.onnegotiationneeded = async () => {
    // Only the initiator side triggers renegotiation offers
    if (!isInitiator) return;
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      socket.emit("offer", { to: peerId, name: myName, sdp: pc.localDescription });
    } catch (e) {
      console.error("Renegotiation failed:", e);
    }
  };

  // Receive remote tracks
  pc.ontrack = (event) => {
    console.log("ontrack fired for peer:", peerId, event.track.kind);
    const [remoteStream] = event.streams;

    const existingTile = document.getElementById(`tile-${peerId}`);
    if (existingTile) {
      // ── KEY FIX: update existing video srcObject ────
      // This handles screen share arriving as a new track
      const video = existingTile.querySelector("video");
      if (video) {
        video.srcObject = remoteStream;
        console.log("Updated existing tile srcObject for:", peerId);
      }
    } else {
      addVideoTile(peerId, remoteStream, peerName, false);
    }
  };

  pc.onconnectionstatechange = () => {
    console.log(`Peer ${peerId} state:`, pc.connectionState);
    if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
      removePeer(peerId);
    }
  };

  // Initiator creates the first offer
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
  if (isLocal) video.muted = true;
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
// MIC TOGGLE
// ─────────────────────────────────────────────────────
document.getElementById("btnMic").addEventListener("click", () => {
  if (!localStream) return;
  isMicOn = !isMicOn;
  localStream.getAudioTracks().forEach(t => (t.enabled = isMicOn));
  toggleActiveState("btnMic", isMicOn);
  showToast(isMicOn ? "🎙 Mic on" : "🔇 Mic off");
  socket?.emit("mute-status", { room: myRoom, muted: !isMicOn });
});

// ─────────────────────────────────────────────────────
// CAMERA TOGGLE
// ─────────────────────────────────────────────────────
document.getElementById("btnCam").addEventListener("click", () => {
  if (!localStream) return;
  isCamOn = !isCamOn;
  localStream.getVideoTracks().forEach(t => (t.enabled = isCamOn));
  toggleActiveState("btnCam", isCamOn);
  const tile = document.getElementById("tile-local");
  if (tile) tile.classList.toggle("no-video", !isCamOn);
  showToast(isCamOn ? "📹 Camera on" : "📷 Camera off");
});

// ─────────────────────────────────────────────────────
// SCREEN SHARE — FULLY FIXED
// Uses replaceTrack() + onnegotiationneeded renegotiation
// Remote ontrack updates existing video srcObject
// ─────────────────────────────────────────────────────
document.getElementById("btnScreen").addEventListener("click", async () => {
  if (!isSharingScreen) {
    await startScreenShare();
  } else {
    await stopScreenShare();
  }
});

async function startScreenShare() {
  try {
    screenStream = await navigator.mediaDevices.getDisplayMedia({
      video: { cursor: "always" },
      audio: false
    });
  } catch (err) {
    if (err.name !== "NotAllowedError") {
      showToast("⚠ Screen share failed: " + err.message);
      console.error(err);
    }
    return;
  }

  const screenTrack = screenStream.getVideoTracks()[0];

  // Replace the video track in every peer connection
  // onnegotiationneeded will automatically fire and send a new offer
  for (const peerId of Object.keys(peers)) {
    const pc = peers[peerId].pc;
    const senders = pc.getSenders();
    const videoSender = senders.find(s => s.track && s.track.kind === "video");

    if (videoSender) {
      // replaceTrack triggers onnegotiationneeded → new offer → remote updates
      await videoSender.replaceTrack(screenTrack);
    } else {
      // No video sender — add fresh track (triggers onnegotiationneeded too)
      pc.addTrack(screenTrack, screenStream);
    }
  }

  // Update local preview
  const localVideo = document.querySelector("#tile-local video");
  if (localVideo) localVideo.srcObject = screenStream;

  // Tell everyone in the room
  socket.emit("screen-share-started", { room: myRoom, name: myName });

  isSharingScreen = true;
  document.getElementById("btnScreen").classList.add("active");
  showToast("🖥 Screen sharing started");

  // When user clicks browser's Stop Sharing button
  screenTrack.addEventListener("ended", () => stopScreenShare());
}

async function stopScreenShare() {
  if (!isSharingScreen) return;

  // Stop screen tracks
  screenStream?.getTracks().forEach(t => t.stop());
  screenStream = null;

  // Restore camera track in every peer connection
  const camTrack = localStream?.getVideoTracks()[0];
  if (camTrack) {
    for (const peerId of Object.keys(peers)) {
      const pc = peers[peerId].pc;
      const senders = pc.getSenders();
      const videoSender = senders.find(s => s.track && s.track.kind === "video");
      if (videoSender) {
        await videoSender.replaceTrack(camTrack);
        // replaceTrack triggers onnegotiationneeded → new offer → remote updates
      }
    }
  }

  // Restore local preview
  const localVideo = document.querySelector("#tile-local video");
  if (localVideo) localVideo.srcObject = localStream;

  socket.emit("screen-share-stopped", { room: myRoom, name: myName });

  isSharingScreen = false;
  document.getElementById("btnScreen").classList.remove("active");
  showToast("🖥 Screen share stopped");
}

// ─────────────────────────────────────────────────────
// LEAVE
// ─────────────────────────────────────────────────────
document.getElementById("btnLeave").addEventListener("click", leaveRoom);

function leaveRoom() {
  localStream?.getTracks().forEach(t => t.stop());
  screenStream?.getTracks().forEach(t => t.stop());
  for (const id in peers) peers[id].pc.close();
  socket?.disconnect();
  clearInterval(timerInterval);

  localStream = null; screenStream = null;
  isMicOn = true; isCamOn = true; isSharingScreen = false;
  Object.keys(peers).forEach(k => delete peers[k]);

  videoGrid.innerHTML = "";
  chatMessages.innerHTML = "";
  unreadMessages = 0;
  chatBadge.classList.add("hidden");
  chatPanel.classList.add("hidden");

  roomScreen.classList.remove("active");
  lobbyScreen.classList.add("active");
}

// ─────────────────────────────────────────────────────
// CHAT
// ─────────────────────────────────────────────────────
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
chatInput.addEventListener("keydown", e => { if (e.key === "Enter") sendChatMessage(); });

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
  div.innerHTML = `<span class="msg-sender">${escapeHtml(name)}</span>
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
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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
