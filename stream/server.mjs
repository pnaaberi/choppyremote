// The broadcast relay: lets people outside the tailnet watch and hear a
// screen the owner shares from the ChoppyRemote page. Read-only by design.
//
// Two sides, never mixed:
//   owner   a unix socket (config.ownerSocket). Only the gateway connects to
//           it, after its own Tailscale identity and Origin checks. One owner
//           connection at a time; when it closes, the broadcast ends.
//   public  loopback HTTP (Funnel in front while live): the watch page, its
//           files, and the /live signalling socket. A viewer needs the current
//           link's secret, sent inside the socket, never in a URL.
//
// Media does not pass through here. The owner's browser sends it to each
// viewer over WebRTC (send-only on the owner's side, receive-only on the
// viewer's). This process only forwards the small signalling messages that
// set those connections up, after checking their shape and size. There is
// no message a viewer can send that reaches the desktop: this process has no
// way to the VNC server at all.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { rmSync } from 'node:fs';
import http from 'node:http';
import { WebSocketServer } from 'ws';

import { createRateLimiter } from '../gateway/access.mjs';
import { loadStaticFiles, serveStatic } from '../gateway/static.mjs';
import { createFunnel } from './funnel.mjs';

const SERVICE_NAME = 'choppyremote-stream';
const MAX_VIEWER_MESSAGE_BYTES = 64 * 1024;
const MAX_OWNER_MESSAGE_BYTES = 256 * 1024;
const MAX_SDP_LENGTH = 60_000;
const MAX_CANDIDATE_LENGTH = 1_000;
const MAX_NAME_LENGTH = 40;
const MAX_NOTICE_LENGTH = 200;
// The watch page joins the moment its socket opens; a slow join is an idle
// socket holding a slot.
const JOIN_TIMEOUT_MS = 3_000;
const MAX_UNJOINED_SOCKETS = 50;
const VIEWER_MESSAGE_BUDGET = { max: 400, windowSeconds: 60 };
const KEEPALIVE_INTERVAL_MS = 25_000;

// Close codes the watch page understands.
export const VIEWER_CLOSE = Object.freeze({
  protocol: 4400,
  badLink: 4401,
  removed: 4403,
  notLive: 4404,
  full: 4409,
  ended: 4410,
  closedToNew: 4423,
  tooManyTries: 4429,
  stopping: 1001,
});

export const OWNER_CLOSE = Object.freeze({ replaced: 4409, stopping: 1001 });

function newSecret() {
  return randomBytes(18).toString('base64url'); // 144 bits
}

function sameSecret(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// A name the owner sees in the viewer list: printable, short, never markup
// (the page writes it with textContent anyway).
export function cleanName(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const name = raw
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME_LENGTH);
  return name || fallback;
}

// The owner's message to viewers: one plain line.
export function cleanNotice(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NOTICE_LENGTH);
}

function isCandidate(value) {
  if (value === null) return true; // end of candidates
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const { candidate, sdpMid, sdpMLineIndex, usernameFragment, ...rest } = value;
  if (Object.keys(rest).length > 0) return false;
  if (typeof candidate !== 'string' || candidate.length > MAX_CANDIDATE_LENGTH) return false;
  if (sdpMid !== undefined && sdpMid !== null && (typeof sdpMid !== 'string' || sdpMid.length > 64)) return false;
  if (sdpMLineIndex !== undefined && sdpMLineIndex !== null && !(Number.isInteger(sdpMLineIndex) && sdpMLineIndex >= 0 && sdpMLineIndex < 64)) return false;
  if (usernameFragment !== undefined && usernameFragment !== null && (typeof usernameFragment !== 'string' || usernameFragment.length > 256)) return false;
  return true;
}

function isSdp(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_SDP_LENGTH;
}

function parse(data, isBinary) {
  if (isBinary) return null;
  try {
    const message = JSON.parse(data.toString('utf8'));
    return message && typeof message === 'object' && !Array.isArray(message) && typeof message.type === 'string' ? message : null;
  } catch {
    return null;
  }
}

function send(webSocket, message) {
  if (webSocket.readyState === webSocket.OPEN) webSocket.send(JSON.stringify(message));
}

function securityHeaders(publicOrigin) {
  const webSocketOrigin = publicOrigin.replace(/^http/, 'ws');
  return {
    'Content-Security-Policy': [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "media-src 'self' blob: mediastream:",
      `connect-src 'self' ${webSocketOrigin}`,
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), display-capture=(), geolocation=(), fullscreen=(self), autoplay=(self)',
    // Search engines have no business with a private watch link.
    'X-Robots-Tag': 'noindex, nofollow',
  };
}

// The pure broadcast state: who is watching, the current link, whether new
// viewers may join. The server below wires sockets to it.
export function createHub({ config, funnel, log }) {
  let owner = null; // the owner's WebSocket
  let live = false;
  let open = true;
  // What viewers are told besides the picture: the screen is paused (the
  // owner's page also stops sending it), and an optional message.
  let paused = false;
  let notice = '';
  let secret = newSecret();
  let nextViewer = 1;
  const viewers = new Map(); // id → { id, name, joinedAt, webSocket }

  function link() {
    return `${config.publicOrigin}/#${secret}`;
  }

  function state() {
    return {
      type: 'state',
      live,
      open,
      paused,
      notice,
      link: link(),
      maxViewers: config.maxViewers,
      viewers: [...viewers.values()].map(({ id, name, joinedAt }) => ({ id, name, joinedAt })),
      funnel: funnel.status(),
      iceServers: config.iceServers,
      shareHostCandidates: config.shareHostCandidates,
    };
  }

  function tellOwner(message) {
    if (owner) send(owner, message);
  }

  function dropViewer(id, code, reason) {
    const viewer = viewers.get(id);
    if (!viewer) return false;
    viewers.delete(id);
    viewer.webSocket.close(code, reason);
    tellOwner({ type: 'viewer-left', viewer: id });
    log(`viewer-left id=${id} reason=${reason} watching=${viewers.size}`);
    return true;
  }

  function dropAllViewers(code, reason) {
    for (const id of [...viewers.keys()]) dropViewer(id, code, reason);
  }

  function viewerStatus() {
    return { type: 'status', paused, notice };
  }

  function tellViewers(message) {
    for (const viewer of viewers.values()) send(viewer.webSocket, message);
  }

  function stop(reason) {
    if (!live) return;
    live = false;
    paused = false;
    notice = '';
    dropAllViewers(VIEWER_CLOSE.ended, 'ended');
    funnel.off();
    log(`broadcast-stopped reason=${reason}`);
  }

  function attachOwner(webSocket) {
    if (owner) {
      // The newest page wins; the old page's peer connections go with it.
      const previous = owner;
      stop('owner-replaced');
      owner = null;
      previous.close(OWNER_CLOSE.replaced, 'replaced');
    }
    owner = webSocket;
    log('owner-connected');
    send(owner, state());
  }

  function detachOwner(webSocket) {
    if (owner !== webSocket) return;
    owner = null;
    stop('owner-left');
    log('owner-disconnected');
  }

  // Every owner command answers with the full state, so the page never has
  // to guess what happened.
  function ownerMessage(webSocket, message) {
    if (owner !== webSocket || !message) return;
    switch (message.type) {
      case 'start':
        if (!live) {
          live = true;
          funnel.on();
          log('broadcast-started');
        }
        break;
      case 'stop':
        stop('owner');
        break;
      case 'new-link':
        secret = newSecret();
        dropAllViewers(VIEWER_CLOSE.badLink, 'link-replaced');
        log('link-replaced');
        break;
      case 'admit':
        open = message.open === true;
        break;
      case 'pause':
        paused = message.paused === true;
        tellViewers(viewerStatus());
        log(`screen-${paused ? 'paused' : 'resumed'}`);
        break;
      case 'notice':
        notice = cleanNotice(message.text);
        tellViewers(viewerStatus());
        break;
      case 'kick':
        dropViewer(message.viewer, VIEWER_CLOSE.removed, 'removed');
        break;
      case 'offer':
      case 'ice': {
        const viewer = viewers.get(message.viewer);
        if (!viewer) return;
        if (message.type === 'offer' && isSdp(message.sdp)) send(viewer.webSocket, { type: 'offer', sdp: message.sdp });
        if (message.type === 'ice' && isCandidate(message.candidate)) send(viewer.webSocket, { type: 'ice', candidate: message.candidate });
        return; // signalling needs no state echo
      }
      default:
        return;
    }
    send(owner, state());
  }

  // Returns a close code when the viewer may not join, or the new viewer.
  function join(webSocket, message) {
    if (!sameSecret(message.token, secret)) return { refuse: VIEWER_CLOSE.badLink, reason: 'bad-link' };
    if (!live || !owner) return { refuse: VIEWER_CLOSE.notLive, reason: 'not-live' };
    if (!open) return { refuse: VIEWER_CLOSE.closedToNew, reason: 'closed' };
    if (viewers.size >= config.maxViewers) return { refuse: VIEWER_CLOSE.full, reason: 'full' };
    const id = `v${nextViewer++}`;
    const viewer = { id, name: cleanName(message.name, `Viewer ${id.slice(1)}`), joinedAt: Date.now(), webSocket };
    viewers.set(id, viewer);
    log(`viewer-joined id=${id} watching=${viewers.size}`);
    tellOwner({ type: 'viewer-joined', viewer: id, name: viewer.name });
    tellOwner(state());
    return { viewer, status: viewerStatus() };
  }

  function viewerMessage(viewer, message) {
    if (!viewers.has(viewer.id)) return true;
    if (message.type === 'answer' && isSdp(message.sdp)) {
      tellOwner({ type: 'answer', viewer: viewer.id, sdp: message.sdp });
      return true;
    }
    if (message.type === 'ice' && isCandidate(message.candidate)) {
      tellOwner({ type: 'ice', viewer: viewer.id, candidate: message.candidate });
      return true;
    }
    return false; // anything else is a protocol error
  }

  function viewerClosed(viewer) {
    if (viewers.get(viewer.id)?.webSocket !== viewer.webSocket) return;
    viewers.delete(viewer.id);
    tellOwner({ type: 'viewer-left', viewer: viewer.id });
    tellOwner(state());
    log(`viewer-left id=${viewer.id} reason=closed watching=${viewers.size}`);
  }

  funnel.onChange(() => tellOwner(state()));

  return {
    attachOwner,
    detachOwner,
    ownerMessage,
    join,
    viewerMessage,
    viewerClosed,
    shutdown() {
      stop('relay-stopping');
      if (owner) owner.close(OWNER_CLOSE.stopping, 'relay-stopping');
    },
    get live() {
      return live;
    },
    get viewerCount() {
      return viewers.size;
    },
  };
}

export function createStreamServer({ config, publicDirectory, version, log = console.log, runCommand }) {
  const files = loadStaticFiles(publicDirectory, null);
  const headers = securityHeaders(config.publicOrigin);
  const funnel = createFunnel({
    funnel: config.funnel,
    target: config.listen.socket ? `unix:${config.listen.socket}` : `http://127.0.0.1:${config.listen.port}`,
    command: config.tailscaleCommand,
    log,
    runCommand,
  });
  const hub = createHub({ config, funnel, log });
  let unjoined = 0;

  // ----- public side -----

  const publicServer = http.createServer((request, response) => {
    for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' });
      response.end();
      return;
    }
    const { pathname } = new URL(request.url, config.publicOrigin);
    if (pathname === '/healthz') {
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ ok: true, service: SERVICE_NAME, version }));
      return;
    }
    if (!serveStatic(files, request, response, pathname)) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Not found\n');
    }
  });

  const viewerSockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_VIEWER_MESSAGE_BYTES });

  publicServer.on('upgrade', (request, socket, head) => {
    socket.on('error', () => socket.destroy());
    const { pathname } = new URL(request.url, config.publicOrigin);
    const refuse = (status, text) => socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    if (pathname !== '/live') return refuse(404, 'Not Found');
    if (request.headers.origin !== config.publicOrigin) {
      log(`deny code=wrong-origin path=/live origin=${JSON.stringify(request.headers.origin ?? null)}`);
      return refuse(403, 'Forbidden');
    }
    if (unjoined >= MAX_UNJOINED_SOCKETS) return refuse(503, 'Service Unavailable');
    viewerSockets.handleUpgrade(request, socket, head, (webSocket) => startViewer(webSocket));
  });

  function startViewer(webSocket) {
    unjoined += 1;
    let viewer = null;
    let alive = true;
    const allowMessage = createRateLimiter(VIEWER_MESSAGE_BUDGET);
    const leaveUnjoined = () => {
      if (!viewer && unjoined > 0) unjoined -= 1;
    };
    const joinTimer = setTimeout(() => webSocket.close(VIEWER_CLOSE.protocol, 'join-timeout'), JOIN_TIMEOUT_MS);
    const keepalive = setInterval(() => {
      if (!alive) return webSocket.terminate();
      alive = false;
      webSocket.ping();
    }, KEEPALIVE_INTERVAL_MS);
    webSocket.on('pong', () => {
      alive = true;
    });

    webSocket.on('message', (data, isBinary) => {
      if (!allowMessage('viewer').ok) return webSocket.close(VIEWER_CLOSE.protocol, 'too-many-messages');
      const message = parse(data, isBinary);
      if (!message) return webSocket.close(VIEWER_CLOSE.protocol, 'protocol');

      if (!viewer) {
        if (message.type !== 'join') return webSocket.close(VIEWER_CLOSE.protocol, 'protocol');
        clearTimeout(joinTimer);
        // No guess limit: a 144-bit secret cannot be guessed, and a shared
        // limit would let any stranger lock real viewers out. Wrong links
        // are logged.
        const result = hub.join(webSocket, message);
        if (result.refuse) {
          log(`refuse code=${result.reason} path=/live`);
          return webSocket.close(result.refuse, result.reason);
        }
        unjoined -= 1;
        viewer = result.viewer;
        send(webSocket, { type: 'joined', iceServers: config.iceServers, paused: result.status.paused, notice: result.status.notice });
        return;
      }
      if (!hub.viewerMessage(viewer, message)) webSocket.close(VIEWER_CLOSE.protocol, 'protocol');
    });

    webSocket.on('close', () => {
      clearTimeout(joinTimer);
      clearInterval(keepalive);
      leaveUnjoined();
      if (viewer) hub.viewerClosed(viewer);
    });
    webSocket.on('error', () => webSocket.terminate());
  }

  // ----- owner side -----

  const ownerServer = http.createServer((request, response) => {
    response.writeHead(404);
    response.end();
  });
  const ownerSockets = new WebSocketServer({ server: ownerServer, path: '/owner', perMessageDeflate: false, maxPayload: MAX_OWNER_MESSAGE_BYTES });
  ownerSockets.on('connection', (webSocket) => {
    hub.attachOwner(webSocket);
    webSocket.on('message', (data, isBinary) => hub.ownerMessage(webSocket, parse(data, isBinary)));
    webSocket.on('close', () => hub.detachOwner(webSocket));
    webSocket.on('error', () => webSocket.terminate());
  });

  async function listen() {
    rmSync(config.ownerSocket, { force: true });
    if (config.listen.socket) rmSync(config.listen.socket, { force: true });
    await new Promise((resolve, reject) => {
      ownerServer.once('error', reject);
      ownerServer.listen(config.ownerSocket, () => {
        ownerServer.off('error', reject);
        resolve();
      });
    });
    const address = await new Promise((resolve, reject) => {
      publicServer.once('error', reject);
      const ready = () => {
        publicServer.off('error', reject);
        resolve(config.listen.socket ? { address: config.listen.socket, port: 0 } : publicServer.address());
      };
      if (config.listen.socket) publicServer.listen(config.listen.socket, ready);
      else publicServer.listen(config.listen.port, config.listen.host, ready);
    });
    // A Funnel route left behind by a crash comes down before anyone can use it.
    await funnel.off();
    return address;
  }

  async function close() {
    hub.shutdown();
    await funnel.off();
    funnel.close();
    for (const client of viewerSockets.clients) client.close(VIEWER_CLOSE.stopping, 'relay-stopping');
    await Promise.all(
      [publicServer, ownerServer].map(
        (server) =>
          new Promise((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          }),
      ),
    );
    rmSync(config.ownerSocket, { force: true });
    if (config.listen.socket) rmSync(config.listen.socket, { force: true });
  }

  return { listen, close, hub, funnel };
}
