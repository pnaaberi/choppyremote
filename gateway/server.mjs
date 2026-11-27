// The ChoppyRemote gateway: serves the frontend and bridges one
// authorised browser WebSocket to the local VNC server socket.
//
// Request rules, in order:
//   1. Only GET and HEAD exist. There is nothing to POST to.
//   2. /healthz and the favicon answer anyone who can reach the loopback port.
//   3. Everything else needs an allowed Tailscale login and device, or, with
//      local access, a direct loopback connection (access.mjs).
//   4. /ws additionally needs the exact page Origin, a free session slot
//      and room in the connection rate limit.
//   5. /broadcast (only with a broadcast configuration) needs the same
//      identity and Origin as /ws and is bridged, message by message, to the
//      broadcast relay's owner socket. It never touches the VNC socket.

import http from 'node:http';
import { hostname } from 'node:os';
import WebSocket, { WebSocketServer } from 'ws';

import { createAccess, createRateLimiter } from './access.mjs';
import { createLockout, RfbAuthWatcher } from './lockout.mjs';
import { loadStaticFiles, pageSettings, securityHeaders, serveStatic } from './static.mjs';
import { CLOSE, bridge, openVncSocket, probeVnc } from './vnc.mjs';

// What /healthz and /api/status call this service. Releases before 0.10.0
// answered 'choppymini-remote'; web/src/api.js accepts both names.
const SERVICE_NAME = 'choppyremote';
const PROBE_CACHE_MS = 2000;
const KEEPALIVE_INTERVAL_MS = 25_000;
const MAX_CLIENT_MESSAGE_BYTES = 1024 * 1024;
const MAX_BROADCAST_MESSAGE_BYTES = 256 * 1024;
const BROADCAST_CONNECT_TIMEOUT_MS = 3000;
// Close code for the page when the broadcast relay is not running.
const BROADCAST_UNAVAILABLE = 4503;
const PUBLIC_FILES = new Set(['/favicon.svg']);

function escapeHtml(text) {
  return text.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]);
}

function deniedPage(decision, machineName, accessMode) {
  const name = escapeHtml(machineName);
  const device = decision.identity?.node
    ? `<p>Device as seen by Tailscale: <strong>${escapeHtml(decision.identity.node)}</strong></p>`
    : '';
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="color-scheme" content="dark light">
<title>ChoppyRemote: access denied</title></head>
<body>
<h1>ChoppyRemote on ${name}</h1>
<p><strong>This browser is not allowed to control ${name}.</strong></p>
<p>${escapeHtml(decision.message)}</p>
${device}
${
  accessMode === 'local'
    ? `<p>This installation does not use Tailscale. Open it on ${name} itself, or through an SSH tunnel
to ${name} (<code>ssh -L</code>), at the exact address in its gateway configuration.</p>`
    : `<p>Access is limited to the Tailscale accounts and devices listed in the gateway
configuration on ${name} (<code>allowedLogins</code>, <code>allowedNodes</code>).</p>`
}
<p>Reason code: <code>${escapeHtml(decision.code)}</code></p>
</body>
</html>
`;
}

export function createGateway({ config, publicDirectory, version, whois, log = console.log }) {
  const access = createAccess({ config, whois });
  const allowConnection = createRateLimiter(config.connectRate);
  const lockout = createLockout(config.lockout);
  const files = loadStaticFiles(publicDirectory, pageSettings(config));
  const peerOrigins = new Set(
    config.computers.map((computer) => computer.origin).filter((origin) => origin !== config.publicOrigin),
  );
  const baseHeaders = securityHeaders(config.publicOrigin, [...peerOrigins]);
  const sessions = new Set();
  let cachedProbe = { time: 0, promise: null };

  function probe() {
    if (!cachedProbe.promise || Date.now() - cachedProbe.time > PROBE_CACHE_MS) {
      cachedProbe = { time: Date.now(), promise: probeVnc(config.vncSocket) };
    }
    return cachedProbe.promise;
  }

  function sendJson(response, status, body) {
    response.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    response.end(JSON.stringify(body));
  }

  // A peer's chooser may read /healthz and /api/status, refusals included.
  // Only the exact configured origins; no credentials, no other paths.
  function allowPeerRead(request, response, pathname) {
    response.setHeader('Vary', 'Origin');
    const origin = request.headers.origin;
    if ((pathname === '/healthz' || pathname === '/api/status') && peerOrigins.has(origin)) {
      // CORP same-origin stays: it governs no-cors loads, not this CORS read.
      response.setHeader('Access-Control-Allow-Origin', origin);
    }
  }

  async function handleRequest(request, response) {
    for (const [name, value] of Object.entries(baseHeaders)) {
      response.setHeader(name, value);
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' });
      response.end();
      return;
    }

    const { pathname } = new URL(request.url, config.publicOrigin);
    allowPeerRead(request, response, pathname);

    if (pathname === '/healthz') {
      sendJson(response, 200, { ok: true, service: SERVICE_NAME, version });
      return;
    }
    // The icon carries no information about the desktop, and browsers and
    // the host's favicon check fetch it without an identity.
    if (PUBLIC_FILES.has(pathname) && serveStatic(files, request, response, pathname)) {
      return;
    }

    const decision = await access.check(request);
    if (!decision.ok) {
      log(`deny code=${decision.code} node=${decision.identity?.node ?? '-'} path=${pathname}`);
      if (pathname.startsWith('/api/')) {
        sendJson(response, 403, { error: decision.code, message: decision.message });
      } else {
        response.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end(deniedPage(decision, config.machine.name, config.access));
      }
      return;
    }

    if (pathname === '/api/status') {
      sendJson(response, 200, {
        service: SERVICE_NAME,
        version,
        hostname: hostname(),
        identity: decision.identity,
        vnc: await probe(),
        lockout: lockout.status(decision.identity.node),
        sessions: { active: sessions.size, max: config.maxSessions },
      });
      return;
    }

    if (!serveStatic(files, request, response, pathname)) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Not found\n');
    }
  }

  const server = http.createServer((request, response) => {
    handleRequest(request, response).catch((error) => {
      log(`error request-failed message=${JSON.stringify(error.message)}`);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });

  const webSocketServer = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false, // VNC encodings are already compressed
    maxPayload: MAX_CLIENT_MESSAGE_BYTES,
  });

  function refuseUpgrade(socket, status, text) {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }

  async function handleUpgrade(request, socket, head) {
    socket.on('error', () => socket.destroy());

    const { pathname } = new URL(request.url, config.publicOrigin);
    const isBroadcast = pathname === '/broadcast' && config.broadcast !== null;
    if (pathname !== '/ws' && !isBroadcast) {
      refuseUpgrade(socket, 404, 'Not Found');
      return;
    }
    const decision = await access.check(request);
    if (!decision.ok) {
      log(`deny code=${decision.code} node=${decision.identity?.node ?? '-'} path=${pathname}`);
      refuseUpgrade(socket, 403, 'Forbidden');
      return;
    }
    // /broadcast also takes the pages of the other listed computers: the
    // app window may show ChoppyMini's page while Broadcast runs here.
    const originOk = access.checkOrigin(request) || (isBroadcast && peerOrigins.has(request.headers.origin));
    if (!originOk) {
      log(`deny code=wrong-origin node=${decision.identity.node} path=${pathname} origin=${JSON.stringify(request.headers.origin ?? null)}`);
      refuseUpgrade(socket, 403, 'Forbidden');
      return;
    }
    if (isBroadcast) {
      broadcastSockets.handleUpgrade(request, socket, head, (webSocket) => bridgeBroadcast(webSocket, decision.identity));
      return;
    }

    webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
      startSession(webSocket, decision.identity).catch((error) => {
        log(`error session-failed message=${JSON.stringify(error.message)}`);
        webSocket.terminate();
      });
    });
  }

  // From here on the browser can read a close code, so refusals use codes
  // the client turns into a specific message.
  async function startSession(webSocket, identity) {
    const rate = allowConnection(identity.node);
    if (!rate.ok) {
      log(`refuse code=rate-limited node=${identity.node}`);
      webSocket.close(CLOSE.rateLimited, `retry-after=${rate.retryAfterSeconds}`);
      return;
    }
    const locked = lockout.status(identity.node);
    if (locked.locked) {
      log(`refuse code=locked-out node=${identity.node} retry_after=${locked.retryAfterSeconds}`);
      webSocket.close(CLOSE.lockedOut, `retry-after=${locked.retryAfterSeconds}`);
      return;
    }
    if (sessions.size >= config.maxSessions) {
      log(`refuse code=too-many-sessions node=${identity.node}`);
      webSocket.close(CLOSE.tooManySessions, 'too-many-sessions');
      return;
    }

    // Reserve the slot before the asynchronous connect so two simultaneous
    // upgrades cannot both pass the limit check.
    const session = { identity, startedAt: Date.now(), alive: true, link: null };
    sessions.add(session);

    // Client bytes that arrive while the VNC socket is still opening.
    const early = [];
    const collectEarly = (data) => early.push(data);
    webSocket.on('message', collectEarly);

    const vncSocket = await openVncSocket(config.vncSocket);
    webSocket.off('message', collectEarly);

    if (!vncSocket) {
      sessions.delete(session);
      log(`refuse code=vnc-unavailable node=${identity.node}`);
      webSocket.close(CLOSE.vncUnavailable, 'vnc-unavailable');
      return;
    }
    if (webSocket.readyState !== webSocket.OPEN) {
      sessions.delete(session);
      vncSocket.destroy();
      return;
    }

    log(`open node=${identity.node} active=${sessions.size}`);
    const keepalive = setInterval(() => {
      if (!session.alive) {
        webSocket.terminate();
        return;
      }
      session.alive = false;
      webSocket.ping();
    }, KEEPALIVE_INTERVAL_MS);
    webSocket.on('pong', () => {
      session.alive = true;
    });

    const watcher = new RfbAuthWatcher((accepted) => {
      if (accepted) {
        lockout.recordSuccess(identity.node);
        return;
      }
      const after = lockout.recordFailure(identity.node);
      log(
        after.locked
          ? `lockout node=${identity.node} seconds=${after.retryAfterSeconds}`
          : `auth-failed node=${identity.node} failures=${after.failures}`,
      );
    });
    session.link = bridge(webSocket, vncSocket, (stats) => {
      clearInterval(keepalive);
      sessions.delete(session);
      const seconds = Math.round((Date.now() - session.startedAt) / 1000);
      log(
        `close node=${identity.node} seconds=${seconds} ` +
          `to_client=${stats.bytesToClient} to_server=${stats.bytesToServer} active=${sessions.size}`,
      );
    }, watcher);
    for (const data of early) {
      watcher.feedClient(data);
      vncSocket.write(data);
    }
  }

  // ----- broadcast: owner page ↔ relay owner socket -----

  const broadcastSockets = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MAX_BROADCAST_MESSAGE_BYTES,
  });
  const broadcastLinks = new Set();

  function bridgeBroadcast(page, identity) {
    const relay = new WebSocket(`ws+unix://${config.broadcast.socket}:/owner`, {
      perMessageDeflate: false,
      maxPayload: MAX_BROADCAST_MESSAGE_BYTES,
      handshakeTimeout: BROADCAST_CONNECT_TIMEOUT_MS,
    });
    const link = { page, relay };
    broadcastLinks.add(link);
    const early = [];
    let opened = false;
    let finished = false;
    // A page that went away without closing (a laptop asleep, Wi-Fi gone)
    // must end the broadcast, so Funnel does not stay on for nobody.
    let alive = true;
    const keepalive = setInterval(() => {
      if (!alive) return finish(1001, 'owner-unresponsive');
      alive = false;
      page.ping();
    }, KEEPALIVE_INTERVAL_MS);
    page.on('pong', () => {
      alive = true;
    });

    function finish(code, reason) {
      if (finished) return;
      finished = true;
      clearInterval(keepalive);
      broadcastLinks.delete(link);
      if (reason === 'owner-unresponsive') page.terminate();
      else if (page.readyState === WebSocket.OPEN || page.readyState === WebSocket.CONNECTING) page.close(code, reason);
      if (relay.readyState === WebSocket.OPEN || relay.readyState === WebSocket.CONNECTING) relay.terminate();
      log(`broadcast-close node=${identity.node} code=${code} reason=${reason}`);
    }

    // Only text messages pass; the protocol is JSON both ways.
    page.on('message', (data, isBinary) => {
      if (isBinary) return finish(1003, 'text-only');
      if (opened) relay.send(data.toString('utf8'));
      else early.push(data.toString('utf8'));
    });
    relay.on('open', () => {
      opened = true;
      log(`broadcast-open node=${identity.node}`);
      for (const text of early.splice(0)) relay.send(text);
    });
    relay.on('message', (data, isBinary) => {
      if (!isBinary && page.readyState === WebSocket.OPEN) page.send(data.toString('utf8'));
    });
    relay.on('error', () => finish(BROADCAST_UNAVAILABLE, 'broadcast-unavailable'));
    relay.on('close', (code) => finish(opened && code >= 4000 ? code : BROADCAST_UNAVAILABLE, opened ? 'relay-closed' : 'broadcast-unavailable'));
    page.on('close', () => finish(1000, 'page-closed'));
    page.on('error', () => page.terminate());
  }

  server.on('upgrade', (request, socket, head) => {
    handleUpgrade(request, socket, head).catch((error) => {
      log(`error upgrade-failed message=${JSON.stringify(error.message)}`);
      socket.destroy();
    });
  });

  function listen() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.listen.port, config.listen.host, () => {
        server.off('error', reject);
        resolve(server.address());
      });
    });
  }

  function close() {
    for (const session of sessions) {
      session.link?.end(CLOSE.serverStopping, 'gateway-stopping');
    }
    for (const { page, relay } of broadcastLinks) {
      page.close(CLOSE.serverStopping, 'gateway-stopping');
      relay.terminate();
    }
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  return { server, listen, close, activeSessions: () => sessions.size };
}
