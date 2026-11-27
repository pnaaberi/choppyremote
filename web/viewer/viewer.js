// The watch page: receives one screen and the host's microphone over WebRTC.
//
// Receive-only. The page adds no tracks and opens no data channel, so the
// connection carries nothing back to the host except what WebRTC itself
// needs. The link's secret is in the address fragment, which browsers never
// send to a server; the page passes it inside the signalling socket.

import { createInk } from './ink.js';

const stage = document.getElementById('stage');
const video = document.getElementById('video');
const card = document.getElementById('card');
const cardTitle = document.getElementById('card-title');
const cardText = document.getElementById('card-text');
const joinForm = document.getElementById('join-form');
const nameInput = document.getElementById('name');
const watchButton = document.getElementById('watch');
const retryButton = document.getElementById('retry');
const controls = document.getElementById('controls');
const soundButton = document.getElementById('sound');
const fullscreenButton = document.getElementById('fullscreen');
const pausedBox = document.getElementById('paused');
const pausedNote = document.getElementById('paused-note');
const banner = document.getElementById('banner');

const ink = createInk({
  stage,
  video,
  canvas: document.getElementById('ink'),
  cursorLayer: document.getElementById('cursors'),
  tool: document.getElementById('tool'),
  handle: document.getElementById('tool-handle'),
  penButton: document.getElementById('pen'),
  send: (message) => send(message),
});

const IDLE_MS = 2500;
const NAME_KEY = 'live-screen-name';

// What a refusal or ending means, by the relay's close code.
const CLOSED = {
  4400: ['Something went wrong', 'The page and the host could not agree. Reload the page.', true],
  4401: ['This link no longer works', 'The host replaced or ended it. Ask them for the new link.', false],
  4403: ['You were removed', 'The host removed you from the broadcast.', false],
  4404: ['Not live right now', 'The host is not broadcasting at the moment. Try again when they start.', true],
  4409: ['The broadcast is full', 'Too many people are watching. Try again in a moment.', true],
  4410: ['The broadcast has ended', 'Thanks for watching. If the host starts again, you can rejoin with the same link.', true],
  4423: ['Closed to new viewers', 'The host is not letting anyone else in right now.', true],
  4429: ['Too many tries', 'Wait a minute, then try again.', true],
  1001: ['The broadcast service stopped', 'Try again in a moment.', true],
};

const token = location.hash.slice(1);
let socket = null;
let pc = null;
let chain = Promise.resolve();
let attempt = 0;

function setState(state) {
  stage.dataset.state = state;
  controls.hidden = state !== 'watching';
  ink.setWatching(state === 'watching');
  render();
}

function showCard(title, text, { retry = false, form = false } = {}) {
  cardTitle.textContent = title;
  cardText.textContent = text;
  joinForm.hidden = !form;
  retryButton.hidden = !retry;
}

// What the broadcaster says besides the picture: paused or not, and a
// message. Text only, through textContent.
let status = { paused: false, notice: '' };

function applyStatus(next) {
  status = {
    paused: next?.paused === true,
    notice: typeof next?.notice === 'string' ? next.notice : '',
  };
  ink.configure({ interactive: next?.interactive !== false, overlay: next?.overlay === true, colour: next?.colour, paused: status.paused });
  render();
}

function render() {
  const watching = stage.dataset.state === 'watching';
  pausedBox.hidden = !(watching && status.paused);
  pausedNote.textContent = status.notice;
  pausedNote.hidden = status.notice === '';
  banner.textContent = status.notice;
  banner.hidden = !(watching && !status.paused && status.notice !== '');
}

function teardown() {
  const old = socket;
  socket = null;
  old?.close(1000);
  pc?.close();
  pc = null;
  chain = Promise.resolve();
  ink.reset();
  video.srcObject = null;
}

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function setSound(on) {
  video.muted = !on;
  soundButton.setAttribute('aria-pressed', String(on));
  soundButton.textContent = on ? 'Sound on' : 'Tap for sound';
}

// Plays with sound when the browser allows it. If it refuses (iPhone Safari
// can, because the picture arrives seconds after the Watch click), play
// muted rather than show nothing, and offer the sound button.
function startPlayback() {
  video.play().catch((error) => {
    if (error?.name !== 'NotAllowedError') return; // e.g. interrupted by a new source
    setSound(false);
    video.play().catch(() => {});
  });
}

function createPeer(iceServers) {
  const connection = new RTCPeerConnection({ iceServers });
  connection.addEventListener('track', (event) => {
    const [stream] = event.streams;
    if (stream && video.srcObject !== stream) video.srcObject = stream;
    else if (!stream) {
      if (!(video.srcObject instanceof MediaStream)) video.srcObject = new MediaStream();
      video.srcObject.addTrack(event.track);
    }
    startPlayback();
  });
  connection.addEventListener('icecandidate', (event) => {
    if (event.candidate) send({ type: 'ice', candidate: event.candidate.toJSON() });
  });
  connection.addEventListener('connectionstatechange', () => {
    if (connection !== pc) return;
    if (connection.connectionState === 'failed') {
      teardown();
      setState('message');
      showCard(
        'Could not connect to the host',
        "Your network and the host's could not reach each other directly. Try again, or try another network (for example your phone's data).",
        { retry: true },
      );
    }
  });
  return connection;
}

function onMessage(message) {
  switch (message.type) {
    case 'joined':
      pc = createPeer(Array.isArray(message.iceServers) ? message.iceServers : []);
      showCard('Connecting…', 'Waiting for the picture from the host.');
      applyStatus(message);
      break;
    case 'status':
      applyStatus(message);
      // Joined while paused: no picture will come until they resume, so
      // show the paused screen instead of waiting.
      if (status.paused && pc && stage.dataset.state !== 'watching') setState('watching');
      break;
    case 'offer':
      // Joined while paused: the paused screen replaces "waiting".
      if (status.paused && stage.dataset.state !== 'watching') setState('watching');
      chain = chain
        .then(async () => {
          await pc.setRemoteDescription({ type: 'offer', sdp: message.sdp });
          await pc.setLocalDescription(await pc.createAnswer());
          send({ type: 'answer', sdp: pc.localDescription.sdp });
        })
        .catch(() => {});
      break;
    case 'ice':
      if (message.candidate) chain = chain.then(() => pc?.addIceCandidate(message.candidate)).catch(() => {});
      break;
    case 'pointer':
    case 'ink':
    case 'gone':
      ink.message(message);
      break;
    default:
      break;
  }
}

function connect() {
  teardown();
  const mine = ++attempt;
  setState('connecting');
  showCard('Connecting…', 'Joining the broadcast.');
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live`);
  socket = ws;
  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ type: 'join', token, name: nameInput.value }));
  });
  ws.addEventListener('message', (event) => {
    if (mine !== attempt) return;
    try {
      onMessage(JSON.parse(event.data));
    } catch {
      // ignore a malformed message
    }
  });
  ws.addEventListener('close', (event) => {
    if (mine !== attempt || socket !== ws) return;
    teardown();
    setState('message');
    const [title, text, retry] = CLOSED[event.code] ?? [
      'Connection lost',
      'The connection to the broadcast dropped. Check your internet connection and try again.',
      true,
    ];
    showCard(title, text, { retry });
  });
}

video.addEventListener('playing', () => {
  if (pc) setState('watching');
});

joinForm.addEventListener('submit', (event) => {
  event.preventDefault();
  try {
    localStorage.setItem(NAME_KEY, nameInput.value.trim());
  } catch {
    // private window: the name is simply not remembered
  }
  // This click is what lets the browser play sound.
  setSound(true);
  video.play().catch(() => {});
  connect();
});

retryButton.addEventListener('click', () => {
  setSound(true); // a click again, so sound is allowed
  connect();
});

soundButton.addEventListener('click', () => {
  setSound(video.muted);
  video.play().catch(() => {});
});

function fullscreenElement() {
  return document.fullscreenElement ?? document.webkitFullscreenElement ?? null;
}

function toggleFullscreen() {
  if (fullscreenElement()) {
    (document.exitFullscreen ?? document.webkitExitFullscreen)?.call(document);
  } else if (stage.requestFullscreen) {
    stage.requestFullscreen().catch(() => {});
  } else if (stage.webkitRequestFullscreen) {
    stage.webkitRequestFullscreen(); // Safari before 16.4
  } else if (video.webkitEnterFullscreen) {
    video.webkitEnterFullscreen(); // iPhone Safari: only the video can go full screen; Done leaves it
  }
}

fullscreenButton.addEventListener('click', toggleFullscreen);
video.addEventListener('dblclick', toggleFullscreen);
document.addEventListener('keydown', (event) => {
  if (stage.dataset.state !== 'watching' || event.target instanceof HTMLInputElement) return;
  if (event.key === 'f') toggleFullscreen();
  if (event.key === 'm') soundButton.click();
});
for (const type of ['fullscreenchange', 'webkitfullscreenchange']) {
  document.addEventListener(type, () => {
    fullscreenButton.textContent = fullscreenElement() ? 'Exit full screen' : 'Full screen';
  });
}

// Controls and the pointer fade out while nothing moves.
let idleTimer = 0;
function wake() {
  controls.dataset.idle = 'false';
  stage.dataset.idle = 'false';
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (stage.dataset.state !== 'watching') return;
    controls.dataset.idle = 'true';
    stage.dataset.idle = 'true';
  }, IDLE_MS);
}
for (const type of ['pointermove', 'pointerdown', 'keydown']) document.addEventListener(type, wake);

// ----- start -----

try {
  nameInput.value = localStorage.getItem(NAME_KEY) ?? '';
} catch {
  // storage unavailable
}
if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) {
  setState('message');
  showCard('This link is incomplete', 'Ask the host to send the whole link again. The part after # is needed.');
} else {
  setState('join');
  showCard(cardTitle.textContent, cardText.textContent, { form: true });
  watchButton.disabled = false;
}
