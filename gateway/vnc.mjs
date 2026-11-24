// Talks to the one fixed VNC server socket: a readiness probe, and the
// byte bridge between a browser WebSocket and the VNC stream.

import net from 'node:net';

const PROBE_TIMEOUT_MS = 1500;
const RFB_BANNER_LENGTH = 12;
const SECURITY_TYPE_NONE = 1;
const SECURITY_TYPE_VNC_AUTH = 2;

// Pause reading from one side when this much data is waiting on the other.
const HIGH_WATER_BYTES = 1024 * 1024;

// Close codes the browser client understands (4000-4999 is the private range).
export const CLOSE = Object.freeze({
  vncUnavailable: 4503,
  vncClosed: 4500,
  rateLimited: 4429,
  lockedOut: 4423,
  tooManySessions: 4409,
  serverStopping: 1001,
});

// Opens the VNC socket far enough to learn whether the server is answering
// and whether it will ask for a password. Nothing is authenticated.
export function probeVnc(socketPath) {
  return new Promise((resolve) => {
    const socket = net.connect({ path: socketPath });
    let received = Buffer.alloc(0);
    let greeted = false;
    let settled = false;

    function finish(result) {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    }

    socket.setTimeout(PROBE_TIMEOUT_MS, () => finish({ available: false, reason: 'timeout' }));
    socket.on('error', (error) => {
      const reason = error.code === 'ENOENT' || error.code === 'ECONNREFUSED' ? 'not-running' : 'socket-error';
      finish({ available: false, reason, errorCode: error.code });
    });
    socket.on('close', () => finish({ available: false, reason: 'closed-early' }));
    socket.on('data', (chunk) => {
      received = Buffer.concat([received, chunk]);
      if (!greeted) {
        if (received.length < RFB_BANNER_LENGTH) return;
        const banner = received.subarray(0, RFB_BANNER_LENGTH).toString('latin1');
        if (!/^RFB \d{3}\.\d{3}\n$/.test(banner)) {
          finish({ available: false, reason: 'not-rfb' });
          return;
        }
        greeted = true;
        received = received.subarray(RFB_BANNER_LENGTH);
        socket.write('RFB 003.008\n');
      }
      if (received.length < 1) return;
      const typeCount = received[0];
      if (typeCount === 0) {
        // The server refused before offering any security type.
        finish({ available: false, reason: 'refused' });
        return;
      }
      if (received.length < 1 + typeCount) return;
      const types = [...received.subarray(1, 1 + typeCount)];
      finish({
        available: true,
        passwordRequired: types.includes(SECURITY_TYPE_VNC_AUTH) && !types.includes(SECURITY_TYPE_NONE),
      });
    });
  });
}

// Connects to the VNC socket; resolves with the open socket or null.
export function openVncSocket(socketPath) {
  return new Promise((resolve) => {
    const socket = net.connect({ path: socketPath });
    socket.once('connect', () => {
      socket.removeAllListeners('error');
      resolve(socket);
    });
    socket.once('error', () => resolve(null));
  });
}

// Copies bytes both ways until either side ends, with backpressure so a slow
// browser cannot make the gateway buffer the whole desktop stream in memory.
// An optional watcher (lockout.mjs) sees the same bytes; it never changes them.
export function bridge(webSocket, vncSocket, onEnd, watcher = null) {
  const stats = { bytesToClient: 0, bytesToServer: 0 };
  let ended = false;

  function end(closeCode, reason) {
    if (ended) return;
    ended = true;
    vncSocket.destroy();
    if (webSocket.readyState === webSocket.OPEN) {
      webSocket.close(closeCode, reason);
    } else {
      webSocket.terminate();
    }
    onEnd(stats);
  }

  vncSocket.on('data', (chunk) => {
    stats.bytesToClient += chunk.length;
    if (watcher && !watcher.done) watcher.feedServer(chunk);
    webSocket.send(chunk, { binary: true }, () => {
      if (vncSocket.isPaused() && webSocket.bufferedAmount < HIGH_WATER_BYTES / 2) {
        vncSocket.resume();
      }
    });
    if (webSocket.bufferedAmount > HIGH_WATER_BYTES) {
      vncSocket.pause();
    }
  });
  vncSocket.on('drain', () => webSocket.resume());
  vncSocket.on('error', () => end(CLOSE.vncClosed, 'vnc-error'));
  vncSocket.on('close', () => end(CLOSE.vncClosed, 'vnc-closed'));

  webSocket.on('message', (data, isBinary) => {
    if (!isBinary) {
      // RFB is a binary protocol; a text frame is a protocol violation.
      end(1003, 'binary-only');
      return;
    }
    stats.bytesToServer += data.length;
    if (watcher && !watcher.done) watcher.feedClient(data);
    if (!vncSocket.write(data)) {
      webSocket.pause();
    }
  });
  webSocket.on('error', () => end(1011, 'websocket-error'));
  webSocket.on('close', () => end(1000, 'client-closed'));

  return { end, stats };
}
