// Broadcast: show a screen or window, and the microphone, to people outside
// the tailnet through a watch link. They can only watch and listen.
//
// The browser captures the screen (getDisplayMedia) and the microphone, and
// sends both straight to each viewer over WebRTC, send-only. The gateway's
// /broadcast socket (owner identity checked) carries only the small
// signalling messages to the broadcast relay, which hands them to viewers.
// Nothing here touches the remote-desktop session.

import { byId, el, writeClipboard } from './dom.js';

const VIDEO_BITRATE = 8_000_000; // charts are mostly still; text stays sharp
const VIDEO_FRAME_RATE = 30;
// Measured on chart-like content in Firefox: VP9 sends a still chart at full
// resolution for about an eighth of VP8's bitrate, at the same quality. AV1
// is smaller still, but older Macs and iPhones cannot play it, and in Firefox
// it sends a 4K screen at a lower resolution. A viewer who can play neither
// gets VP8. H.264 comes last: Firefox sends it at 1280×720 at most, and sends
// nothing at all until its H.264 plugin has downloaded. Each viewer's browser
// picks the first one it can play.
const VIDEO_CODEC_ORDER = ['video/VP9', 'video/AV1', 'video/VP8', 'video/H264'];
const STATS_MS = 2000;
const PICKER_LATE_MS = 5000; // no answer from the picker by then: say where to look

// What the page says when the browser refuses the screen. Silence here
// looked like a broken button.
function pickerError(error) {
  switch (error?.name) {
    case 'AbortError':
      return 'The screen picker was closed without choosing. Press Start broadcast to try again.';
    case 'NotAllowedError':
      return (
        'Screen sharing was refused. If you did not refuse it, the browser blocked it for this page: ' +
        'in normal Firefox, click the screen icon left of the address and remove the block, then try again.'
      );
    case 'NotFoundError':
    case 'NotReadableError':
      return 'No screen could be captured. Is the desktop session running, and is screen sharing allowed in KDE?';
    default:
      return error?.message ? `The broadcast could not start: ${error.message}` : 'The broadcast could not start.';
  }
}

const FUNNEL_TEXT = Object.freeze({
  starting: 'Opening the public address…',
  on: 'The link works from anywhere on the internet while you broadcast.',
  stopping: 'Closing the public address…',
  off: '',
  unmanaged: '',
});

function closeText(code, host) {
  return (
    {
      4409: 'The broadcast moved to another ChoppyRemote page.',
      4503: `The broadcast service is not running on ${host.name}.`,
      1001: 'The broadcast service stopped.',
    }[code] ?? null
  );
}

// host: { name, origin, self }, the computer whose gateway runs Broadcast.
export function createBroadcast({ notice, host, onLiveChange }) {
  let deviceName = null; // the computer this browser runs on, when known
  const ui = {
    title: byId('bc-title'),
    guide: byId('bc-guide'),
    guideLate: byId('bc-guide-late'),
    guideCancel: byId('bc-guide-cancel'),
    liveControls: byId('bc-live-controls'),
    pause: byId('bc-pause'),
    pauseHelp: byId('bc-pause-help'),
    notice: byId('bc-notice'),
    noticeSend: byId('bc-notice-send'),
    noticeClear: byId('bc-notice-clear'),
    noticeShown: byId('bc-notice-shown'),
    noticeBox: byId('bc-notice-box'),
    interactBox: byId('bc-interact-box'),
    interact: byId('bc-interact'),
    interactHelp: byId('bc-interact-help'),
    pickHint: byId('bc-pick-hint'),
    preview: byId('bc-preview'),
    warning: byId('bc-warning'),
    intro: byId('bc-intro'),
    button: byId('btn-broadcast'),
    mark: byId('broadcast-mark'),
    state: byId('bc-state'),
    stateText: byId('bc-state-text'),
    publicNote: byId('bc-public'),
    start: byId('bc-start'),
    change: byId('bc-change'),
    stop: byId('bc-stop'),
    mic: byId('bc-mic'),
    micHelp: byId('bc-mic-help'),
    level: byId('bc-level'),
    levelBar: byId('bc-level-bar'),
    link: byId('bc-link'),
    copy: byId('bc-copy'),
    newLink: byId('bc-new-link'),
    open: byId('bc-open'),
    viewers: byId('bc-viewers'),
    viewersEmpty: byId('bc-viewers-empty'),
  };

  let socket = null;
  let relay = null; // the relay's latest state message
  let screen = null; // MediaStream from getDisplayMedia
  let mic = null; // MediaStream from getUserMedia, while the microphone is on
  let meter = null; // { context, frame }
  let busy = false;
  let micPending = false; // getUserMedia is waiting for the browser's answer
  let generation = 0; // bumped by every stop, so late picker answers are dropped
  let paused = false; // screen paused: no video track is sent to anyone
  const peers = new Map(); // viewer id → { pc, chain, video, audio, state }

  const live = () => relay?.live === true && screen !== null;

  // ----- relay connection -----

  function socketUrl() {
    return `${host.origin.replace(/^http/, 'ws')}/broadcast`;
  }

  function send(message) {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }

  function connect() {
    if (socket && socket.readyState <= WebSocket.OPEN) {
      return socket.readyState === WebSocket.OPEN ? Promise.resolve() : new Promise((resolve, reject) => {
        socket.addEventListener('open', () => resolve(), { once: true });
        socket.addEventListener('close', () => reject(new Error('closed')), { once: true });
      });
    }
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(socketUrl());
      socket = ws;
      let opened = false;
      ws.addEventListener('open', () => {
        opened = true;
        resolve();
      });
      ws.addEventListener('message', (event) => {
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        handleRelay(message);
      });
      ws.addEventListener('close', (event) => {
        if (socket !== ws) return;
        socket = null;
        const wasLive = live();
        relay = null;
        endMedia();
        if (!opened) reject(new Error(closeText(event.code, host) ?? `The broadcast service on ${host.name} did not answer.`));
        else if (wasLive) notice.show(closeText(event.code, host) ?? 'The broadcast ended: the connection to the broadcast service dropped.', { sticky: true });
        render();
      });
    });
  }

  function handleRelay(message) {
    switch (message.type) {
      case 'state':
        relay = message;
        // The microphone opens once the broadcast is really live.
        if (live() && ui.mic.checked && !mic && !micPending) setMicrophone(true);
        // Viewers the relay no longer lists are gone.
        for (const id of peers.keys()) {
          if (!message.viewers.some((viewer) => viewer.id === id)) closePeer(id);
        }
        render();
        break;
      case 'viewer-joined':
        if (screen) addPeer(message.viewer);
        break;
      case 'viewer-left':
        closePeer(message.viewer);
        render();
        break;
      case 'answer':
        queue(message.viewer, (peer) => peer.pc.setRemoteDescription({ type: 'answer', sdp: message.sdp }));
        break;
      case 'ice':
        if (message.candidate) queue(message.viewer, (peer) => peer.pc.addIceCandidate(message.candidate));
        break;
      default:
        break;
    }
  }

  // ----- one WebRTC connection per viewer -----

  function queue(id, step) {
    const peer = peers.get(id);
    if (!peer) return;
    peer.chain = peer.chain.then(() => step(peer)).catch(() => {});
  }

  // Puts the preferred codecs first; repair formats (rtx, red, fec) stay.
  function preferCodecs(transceiver) {
    const codecs = globalThis.RTCRtpSender?.getCapabilities?.('video')?.codecs;
    if (!codecs || typeof transceiver.setCodecPreferences !== 'function') return;
    const rank = (codec) => {
      const at = VIDEO_CODEC_ORDER.indexOf(codec.mimeType);
      return at === -1 ? VIDEO_CODEC_ORDER.length : at;
    };
    try {
      transceiver.setCodecPreferences([...codecs].sort((a, b) => rank(a) - rank(b)));
    } catch {
      // The browser's own order still works.
    }
  }

  // When the connection is short of bandwidth, lower the frame rate, never the
  // resolution: small chart text must stay readable.
  async function keepResolution(sender) {
    try {
      const parameters = sender.getParameters();
      parameters.degradationPreference = 'maintain-resolution';
      await sender.setParameters(parameters);
    } catch {
      // Not supported: contentHint 'detail' asks for the same where it works.
    }
  }

  function addPeer(id) {
    if (peers.has(id)) return;
    const pc = new RTCPeerConnection({ iceServers: relay?.iceServers ?? [] });
    const outgoing = new MediaStream();
    const [videoTrack] = screen.getVideoTracks();
    // While paused the video line exists but carries nothing.
    const video = pc.addTransceiver(paused ? 'video' : videoTrack, {
      direction: 'sendonly',
      streams: [outgoing],
      sendEncodings: [{ maxBitrate: VIDEO_BITRATE, maxFramerate: VIDEO_FRAME_RATE }],
    });
    const micTrack = mic?.getAudioTracks()[0];
    // The audio line exists from the start, so the microphone can be turned
    // on and off later without renegotiating.
    const audio = pc.addTransceiver(micTrack ?? 'audio', { direction: 'sendonly', streams: [outgoing] });
    preferCodecs(video);
    const peer = { pc, chain: Promise.resolve(), video, audio, state: 'connecting', quality: null, sample: null };
    peers.set(id, peer);

    pc.addEventListener('icecandidate', (event) => {
      if (!event.candidate) return send({ type: 'ice', viewer: id, candidate: null });
      const candidate = publicCandidate(event.candidate.toJSON());
      if (candidate) send({ type: 'ice', viewer: id, candidate });
    });
    pc.addEventListener('connectionstatechange', () => {
      peer.state = pc.connectionState;
      renderViewers();
    });
    queue(id, async () => {
      await keepResolution(video.sender);
      await pc.setLocalDescription(await pc.createOffer());
      send({ type: 'offer', viewer: id, sdp: pc.localDescription.sdp });
    });
  }

  // Which of this computer's own addresses a viewer may see. A viewer on the
  // same home network needs the LAN address (most home routers do not loop
  // a connection to their own public address back in), and a LAN address
  // tells a stranger nothing useful. Tailnet addresses (100.64.0.0/10,
  // fd7a:115c:a1e0::/48) and any other address stay out. Tests on one
  // machine share everything.
  function hostCandidateAllowed(text) {
    if (relay?.shareHostCandidates) return true;
    const address = text.split(' ')[4] ?? '';
    const parts = address.split('.').map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return false;
    const [a, b] = parts;
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }

  // Server-reflexive candidates carry the public address STUN found; their
  // "raddr" (the local address behind it) is blanked.
  function publicCandidate(json) {
    const text = json.candidate ?? '';
    if (/ typ host( |$)/.test(text) && !hostCandidateAllowed(text)) return null;
    return { ...json, candidate: text.replace(/ raddr \S+ rport \d+/, ' raddr 0.0.0.0 rport 0') };
  }

  function closePeer(id) {
    const peer = peers.get(id);
    if (!peer) return;
    peers.delete(id);
    peer.pc.close();
  }

  // ----- media -----

  async function captureScreen() {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: VIDEO_FRAME_RATE, max: VIDEO_FRAME_RATE } },
      audio: false,
    });
    const [track] = stream.getVideoTracks();
    // Favour sharp text and lines over smooth motion.
    if ('contentHint' in track) track.contentHint = 'detail';
    // The browser's own "Stop sharing" ends the broadcast.
    track.addEventListener('ended', () => {
      if (screen === stream) stopBroadcast();
    });
    return stream;
  }

  // What the owner picked, when it is probably not what they meant: a
  // browser tab, or a window of ChoppyRemote itself (which shows a remote
  // desktop, not this computer). Browsers say little about a pick, so this
  // reads the surface type and the label where they exist.
  function pickWarning() {
    const track = screen?.getVideoTracks()[0];
    if (!track) return '';
    const surface = track.getSettings?.().displaySurface ?? '';
    const label = track.label ?? '';
    if (surface === 'browser') return 'You are sharing a browser tab. Use Change screen and pick a whole screen.';
    if (/choppyremote/i.test(label)) {
      return 'You are sharing the ChoppyRemote window, which shows a remote desktop. Use Change screen and pick a whole screen.';
    }
    return '';
  }

  function showPreview() {
    if (ui.preview.srcObject !== screen) ui.preview.srcObject = screen;
    if (screen) ui.preview.play().catch(() => {});
  }

  function trackLabel() {
    const label = screen?.getVideoTracks()[0]?.label;
    return label ? `Sharing: ${label}` : 'Sharing your screen';
  }

  async function setMicrophone(on) {
    if (micPending) return;
    if (on && !mic) {
      let opened;
      micPending = true;
      render();
      try {
        opened = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          video: false,
        });
      } catch (error) {
        micPending = false;
        ui.mic.checked = false;
        ui.micHelp.textContent =
          error?.name === 'NotAllowedError'
            ? 'The browser did not allow the microphone. Allow it for this page and try again.'
            : 'No microphone could be opened.';
        render();
        return;
      }
      micPending = false;
      // Unticked, or the broadcast stopped, while the browser was asking:
      // never send a microphone nobody wants on.
      if (!ui.mic.checked || !live()) {
        for (const track of opened.getTracks()) track.stop();
        render();
        return;
      }
      mic = opened;
      startMeter();
    }
    if (!on && mic) {
      for (const track of mic.getTracks()) track.stop();
      mic = null;
      stopMeter();
    }
    const track = mic?.getAudioTracks()[0] ?? null;
    for (const peer of peers.values()) peer.audio.sender.replaceTrack(track).catch(() => {});
    render();
  }

  function startMeter() {
    try {
      const context = new AudioContext();
      const analyser = context.createAnalyser();
      analyser.fftSize = 512;
      context.createMediaStreamSource(mic).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      const draw = () => {
        analyser.getFloatTimeDomainData(samples);
        let peak = 0;
        for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
        ui.levelBar.style.transform = `scaleX(${Math.min(1, peak * 1.6).toFixed(3)})`;
        meter.frame = requestAnimationFrame(draw);
      };
      meter = { context, frame: 0 };
      draw();
    } catch {
      meter = null;
    }
  }

  function stopMeter() {
    if (!meter) return;
    cancelAnimationFrame(meter.frame);
    meter.context.close().catch(() => {});
    meter = null;
  }

  // Stops everything this page captured. The microphone checkbox keeps its
  // place, so the next broadcast starts with the same choice.
  function endMedia() {
    generation += 1;
    paused = false;
    for (const id of [...peers.keys()]) closePeer(id);
    for (const track of screen?.getTracks() ?? []) track.stop();
    screen = null;
    ui.preview.srcObject = null;
    for (const track of mic?.getTracks() ?? []) track.stop();
    mic = null;
    stopMeter();
  }

  // ----- owner actions -----

  let pickerTimer = 0;
  function showGuide(on) {
    clearTimeout(pickerTimer);
    ui.guide.hidden = !on;
    ui.guideLate.hidden = true;
    if (on) pickerTimer = setTimeout(() => (ui.guideLate.hidden = false), PICKER_LATE_MS);
    render();
  }
  // A browser cannot cancel its own picker; Cancel just stops waiting for it.
  ui.guideCancel.addEventListener('click', () => {
    generation += 1;
    showGuide(false);
    busy = false;
    render();
  });

  async function startBroadcast() {
    if (busy) return;
    busy = true;
    render();
    showGuide(true);
    const mine = generation;
    try {
      // Ask for the screen first: browsers allow it only right after a click.
      const captured = await captureScreen();
      showGuide(false);
      if (mine !== generation) {
        for (const track of captured.getTracks()) track.stop();
        return;
      }
      screen = captured;
      await connect();
      send({ type: 'start' });
      sendSurface();
    } catch (error) {
      if (mine !== generation) return; // cancelled while the picker was open
      showGuide(false);
      endMedia();
      notice.show(pickerError(error), { sticky: true });
    } finally {
      busy = false;
      render();
    }
  }

  async function changeScreen() {
    if (!live() || busy) return;
    busy = true;
    showGuide(true);
    try {
      const mine = generation;
      const next = await captureScreen();
      showGuide(false);
      if (mine !== generation || !screen) {
        // Stopped while the picker was open: drop the new capture.
        for (const track of next.getTracks()) track.stop();
        return;
      }
      const previous = screen;
      screen = next;
      const [track] = next.getVideoTracks();
      if (!paused) await Promise.all([...peers.values()].map((peer) => peer.video.sender.replaceTrack(track)));
      for (const old of previous.getTracks()) old.stop();
      sendSurface();
    } catch {
      // Cancelled in the picker: keep sharing what was shared.
      showGuide(false);
    } finally {
      busy = false;
      render();
    }
  }

  function stopBroadcast() {
    send({ type: 'stop' });
    endMedia();
    if (relay) relay = { ...relay, live: false, viewers: [] };
    render();
  }

  ui.start.addEventListener('click', startBroadcast);
  ui.change.addEventListener('click', changeScreen);
  ui.stop.addEventListener('click', stopBroadcast);
  ui.mic.addEventListener('change', () => {
    if (live()) setMicrophone(ui.mic.checked);
    else render();
  });
  ui.copy.addEventListener('click', async () => {
    const copied = await writeClipboard(ui.link.value);
    if (!copied) ui.link.select();
    ui.copy.textContent = copied ? 'Copied' : 'Select and copy';
    setTimeout(() => {
      ui.copy.textContent = 'Copy link';
    }, 1500);
  });
  ui.newLink.addEventListener('click', () => send({ type: 'new-link' }));

  // Pause: every viewer's video sender drops the track, so no pixel leaves
  // this computer; the relay tells viewers to show the paused screen.
  async function setPaused(next) {
    if (!live()) return;
    paused = next;
    const track = paused ? null : (screen?.getVideoTracks()[0] ?? null);
    await Promise.all([...peers.values()].map((peer) => peer.video.sender.replaceTrack(track).catch(() => {})));
    send({ type: 'pause', paused });
    render();
  }
  ui.pause.addEventListener('click', () => setPaused(!paused));
  ui.interact.addEventListener('change', () => send({ type: 'interact', on: ui.interact.checked }));

  // What is shared, so the on-screen overlay finds that screen.
  function sendSurface() {
    const settings = screen?.getVideoTracks()[0]?.getSettings?.() ?? {};
    send({ type: 'surface', width: Math.round(settings.width ?? 0), height: Math.round(settings.height ?? 0), displaySurface: settings.displaySurface ?? '' });
  }

  function sendNotice(text) {
    send({ type: 'notice', text });
  }
  ui.notice.addEventListener('input', render);
  ui.notice.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !ui.noticeSend.disabled) {
      event.preventDefault();
      sendNotice(ui.notice.value);
    }
  });
  ui.noticeSend.addEventListener('click', () => sendNotice(ui.notice.value));
  ui.noticeClear.addEventListener('click', () => {
    ui.notice.value = '';
    sendNotice('');
  });
  ui.open.addEventListener('change', () => send({ type: 'admit', open: ui.open.checked }));

  // ----- drawing -----

  const PEER_TEXT = { new: 'Connecting…', connecting: 'Connecting…', connected: 'Watching', disconnected: 'Connection unstable', failed: 'Could not connect', closed: 'Left' };

  // What each viewer is getting: codec, picture size and bitrate.
  async function measurePeer(peer) {
    if (peer.state !== 'connected' || paused) {
      peer.quality = null;
      peer.sample = null;
      return;
    }
    let report;
    try {
      report = await peer.video.sender.getStats();
    } catch {
      return;
    }
    let outbound = null;
    const codecs = new Map();
    report.forEach((entry) => {
      if (entry.type === 'outbound-rtp' && entry.kind !== 'audio') outbound = entry;
      if (entry.type === 'codec') codecs.set(entry.id, entry.mimeType);
    });
    if (!outbound) return;
    const sample = { bytes: outbound.bytesSent ?? 0, at: outbound.timestamp ?? performance.now() };
    const previous = peer.sample;
    peer.sample = sample;
    const seconds = previous ? (sample.at - previous.at) / 1000 : 0;
    peer.quality = {
      codec: (codecs.get(outbound.codecId) ?? '').replace(/^video\//, ''),
      width: outbound.frameWidth ?? 0,
      height: outbound.frameHeight ?? 0,
      mbps: seconds > 0 ? ((sample.bytes - previous.bytes) * 8) / seconds / 1e6 : null,
    };
  }

  function qualityText(quality) {
    if (!quality) return '';
    const parts = [];
    if (quality.codec) parts.push(quality.codec);
    if (quality.width && quality.height) parts.push(`${quality.width}×${quality.height}`);
    if (quality.mbps !== null && quality.mbps >= 0) parts.push(`${quality.mbps < 0.1 ? '<0.1' : quality.mbps.toFixed(1)} Mbit/s`);
    return parts.length ? ` · ${parts.join(' · ')}` : '';
  }

  function peerNote(id) {
    const peer = peers.get(id);
    const state = peer?.state ?? 'connecting';
    const failedHelp = state === 'failed' ? ' Their network blocks a direct connection.' : '';
    return `${PEER_TEXT[state] ?? state}${state === 'connected' ? qualityText(peer.quality) : ''}${failedHelp}`;
  }

  // Updates the notes in place, so a Remove button is never rebuilt under
  // the owner's pointer.
  async function refreshQuality() {
    if (!peers.size) return;
    await Promise.all([...peers.values()].map(measurePeer));
    for (const [id] of peers) {
      const note = ui.viewers.querySelector(`[data-viewer="${CSS.escape(id)}"] .computer-note`);
      if (note) note.textContent = peerNote(id);
    }
  }
  setInterval(() => {
    refreshQuality().catch(() => {});
  }, STATS_MS);

  function renderViewers() {
    const list = relay?.viewers ?? [];
    ui.viewers.replaceChildren(
      ...list.map((viewer) => {
        const state = peers.get(viewer.id)?.state ?? 'connecting';
        const tone = state === 'connected' ? 'ok' : state === 'failed' ? 'danger' : 'busy';
        const remove = el('button', { type: 'button', class: 'button', text: 'Remove' });
        remove.addEventListener('click', () => send({ type: 'kick', viewer: viewer.id }));
        return el('li', { class: 'computer', 'data-tone': tone, 'data-viewer': viewer.id }, [
          el('span', { class: 'computer-dot', 'aria-hidden': 'true' }),
          el('span', { class: 'computer-text' }, [
            el('span', { class: 'computer-name', text: viewer.name }),
            el('span', { class: 'computer-note', text: peerNote(viewer.id) }),
          ]),
          remove,
        ]);
      }),
    );
    ui.viewersEmpty.hidden = list.length > 0;
    ui.viewersEmpty.textContent = live() ? 'Nobody yet. Send them the link.' : 'Nobody.';
  }

  function render() {
    const isLive = live();
    const funnel = relay?.funnel ?? { state: 'unmanaged', message: '' };
    const count = relay?.viewers?.length ?? 0;

    let tone = 'idle';
    let text = 'Off';
    if (busy && !isLive) {
      tone = 'busy';
      text = ui.guide.hidden ? 'Starting…' : 'Waiting for you to choose a screen…';
    } else if (isLive && funnel.state === 'error') {
      tone = 'danger';
      text = 'Live, but the public address failed';
    } else if (isLive) {
      tone = paused ? 'busy' : funnel.state === 'starting' ? 'busy' : 'ok';
      text = `${paused ? 'Paused' : 'Live'} · ${count} of ${relay.maxViewers} watching · ${mic ? 'microphone on' : 'microphone off'}`;
    }
    ui.state.dataset.tone = tone;
    ui.stateText.textContent = text;
    ui.title.textContent = deviceName ? `Broadcast ${deviceName}` : 'Broadcast';
    ui.intro.textContent =
      `Show a screen or window of ${deviceName ?? 'this computer'} to people outside your tailnet. ` +
      'They see it and hear your microphone. They cannot control anything. ' +
      'This is not remote control and needs no desktop connection.';
    ui.publicNote.textContent = funnel.state === 'error' ? `Tailscale Funnel: ${funnel.message}` : isLive ? `${trackLabel()}. ${FUNNEL_TEXT[funnel.state] ?? ''}`.trim() : '';
    if (!isLive && !host.self && funnel.state !== 'error') ui.publicNote.textContent = `Shares a screen of the computer this browser runs on. The watch link runs on ${host.name}.`;
    ui.publicNote.hidden = ui.publicNote.textContent === '';

    ui.pickHint.hidden = isLive;
    ui.preview.hidden = !screen;
    if (screen) showPreview();
    const warning = isLive ? pickWarning() : '';
    ui.warning.textContent = warning;
    ui.warning.hidden = warning === '';

    ui.liveControls.hidden = !isLive;
    ui.noticeBox.hidden = !isLive;
    ui.interactBox.hidden = !isLive;
    ui.interact.checked = relay?.interactive ?? true;
    ui.interactHelp.textContent = relay?.overlay
      ? 'Their cursors and fading ink, with their names, show on your screen and to each other.'
      : 'Their cursors and fading ink, with their names, show to each other. On your own screen they appear while the ChoppyRemote overlay runs and a whole screen is shared.';
    ui.pause.textContent = paused ? 'Resume screen' : 'Pause screen';
    ui.pause.setAttribute('aria-pressed', String(paused));
    ui.pauseHelp.hidden = !(isLive && paused);
    const shown = relay?.notice ?? '';
    const typed = ui.notice.value.trim();
    ui.noticeSend.disabled = !isLive || typed === '' || typed === shown;
    ui.noticeClear.disabled = !isLive || (shown === '' && typed === '');
    ui.noticeShown.textContent = shown ? `Viewers see: “${shown}”` : '';
    ui.noticeShown.hidden = !isLive || shown === '';

    ui.start.hidden = isLive;
    ui.start.disabled = busy;
    ui.change.hidden = !isLive;
    ui.stop.hidden = !isLive;

    ui.mic.disabled = busy || micPending;
    ui.micHelp.textContent = micPending
      ? 'Waiting for the browser to allow the microphone…'
      : mic
      ? 'Viewers hear you. Turn off to mute.'
      : isLive
        ? 'Off. Viewers hear nothing.'
        : ui.mic.checked
          ? 'Turns on when the broadcast starts.'
          : 'Viewers hear you while this is on.';
    ui.level.hidden = !mic;

    ui.link.value = relay?.link ?? '';
    ui.copy.disabled = !relay?.link;
    ui.newLink.disabled = !relay;
    ui.open.disabled = !isLive;
    ui.open.checked = relay?.open ?? true;

    ui.mark.hidden = !isLive;
    ui.button.dataset.live = String(isLive);
    ui.button.setAttribute('aria-label', isLive ? `Broadcast, live, ${count} watching` : 'Broadcast');
    renderViewers();
    onLiveChange?.(isLive);
  }

  // Closing the page ends the broadcast: the relay stops it when this socket goes.
  window.addEventListener('pagehide', () => {
    endMedia();
    socket?.close(1000, 'page-closed');
  });

  render();
  return {
    render,
    isLive: live,
    setDeviceName(name) {
      deviceName = name;
      render();
    },
  };
}
