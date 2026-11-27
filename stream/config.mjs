// Loads and validates the broadcast relay configuration.
//
// The relay is a separate process from the gateway. It never opens the VNC
// socket and has no setting that could name it. Its public side serves only
// the watch page and the viewers' signalling socket; the owner's side is a
// unix socket that only the gateway (same user) connects to.

import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);
const LOCAL_TEST_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
// Tailscale Funnel only listens on these ports.
const FUNNEL_PORTS = new Set([443, 8443, 10000]);

const DEFAULTS = {
  maxViewers: 5,
  // A public STUN server lets the owner's browser and a viewer find a direct
  // path through home routers. It sees both IP addresses, nothing else.
  iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
  tailscaleCommand: 'tailscale',
};

export class ConfigError extends Error {}

function validateIceServers(raw) {
  if (!Array.isArray(raw)) throw new ConfigError('iceServers must be a list');
  return Object.freeze(
    raw.map((server, index) => {
      const where = `iceServers[${index}]`;
      if (server === null || typeof server !== 'object') throw new ConfigError(`${where} must be an object`);
      const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
      if (urls.length === 0 || !urls.every((url) => typeof url === 'string' && /^(stun|stuns|turn|turns):/.test(url))) {
        throw new ConfigError(`${where}.urls must be stun:, stuns:, turn: or turns: addresses`);
      }
      const entry = { urls: urls.length === 1 ? urls[0] : urls };
      for (const key of ['username', 'credential']) {
        if (server[key] !== undefined) {
          if (typeof server[key] !== 'string') throw new ConfigError(`${where}.${key} must be a string`);
          entry[key] = server[key];
        }
      }
      return Object.freeze(entry);
    }),
  );
}

export function validateStreamConfig(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('configuration must be a JSON object');
  }

  // The public side: a unix socket (production: Funnel proxies to it and the
  // relay runs without any network of its own), or a loopback port (tests).
  const listen = raw.listen ?? {};
  let publicListen;
  if (listen.socket !== undefined) {
    if (typeof listen.socket !== 'string' || !isAbsolute(listen.socket)) {
      throw new ConfigError('listen.socket must be an absolute path');
    }
    publicListen = Object.freeze({ socket: listen.socket });
  } else {
    if (!LOOPBACK_HOSTS.has(listen.host)) {
      throw new ConfigError('listen.host must be 127.0.0.1 or ::1; Funnel reaches the relay through loopback');
    }
    if (!Number.isInteger(listen.port) || listen.port < 0 || listen.port > 65535) {
      throw new ConfigError('listen.port must be a TCP port number');
    }
    publicListen = Object.freeze({ host: listen.host, port: listen.port });
  }

  let origin;
  try {
    origin = new URL(raw.publicOrigin);
  } catch {
    throw new ConfigError('publicOrigin must be a URL such as https://host.example.ts.net:10000');
  }
  if (origin.origin !== raw.publicOrigin) {
    throw new ConfigError('publicOrigin must be a bare origin: scheme, host and optional port only');
  }
  const isLocalTestOrigin = LOCAL_TEST_HOSTNAMES.has(origin.hostname);
  if (origin.protocol !== 'https:' && !isLocalTestOrigin) {
    throw new ConfigError('publicOrigin must use https unless it is a localhost test origin');
  }

  if (typeof raw.ownerSocket !== 'string' || !isAbsolute(raw.ownerSocket)) {
    throw new ConfigError('ownerSocket must be an absolute path for the unix socket the gateway connects to');
  }
  if (raw.ownerSocket === publicListen.socket) throw new ConfigError('ownerSocket and listen.socket must differ');
  // The on-screen overlay (overlay/) reads viewers' cursors and ink here.
  // Optional; local only, like the owner socket.
  let overlaySocket = null;
  if (raw.overlaySocket !== undefined && raw.overlaySocket !== null) {
    if (typeof raw.overlaySocket !== 'string' || !isAbsolute(raw.overlaySocket)) {
      throw new ConfigError('overlaySocket must be an absolute path');
    }
    if ([raw.ownerSocket, publicListen.socket].includes(raw.overlaySocket)) {
      throw new ConfigError('overlaySocket must differ from the other sockets');
    }
    overlaySocket = raw.overlaySocket;
  }

  // funnel: { port } turns Tailscale Funnel on for exactly that port while a
  // broadcast runs, and off again when it stops. Absent: nothing is managed
  // (tests, or an installation reached some other way).
  let funnel = null;
  if (raw.funnel !== undefined && raw.funnel !== null) {
    const port = raw.funnel.port;
    if (!FUNNEL_PORTS.has(port)) throw new ConfigError('funnel.port must be 443, 8443 or 10000');
    if (isLocalTestOrigin) throw new ConfigError('funnel needs the real https publicOrigin');
    const expected = port === 443 ? '' : String(port);
    if (origin.port !== expected) throw new ConfigError('funnel.port must be the port in publicOrigin');
    funnel = Object.freeze({ port });
  }

  const maxViewers = raw.maxViewers ?? DEFAULTS.maxViewers;
  if (!Number.isInteger(maxViewers) || maxViewers < 1 || maxViewers > 20) {
    throw new ConfigError('maxViewers must be an integer from 1 to 20 (every viewer is a separate upload from the owner)');
  }

  // Host candidates carry the owner's LAN and tailnet addresses. Viewers are
  // on the internet and do not need them; tests on one machine do.
  const shareHostCandidates = raw.shareHostCandidates ?? false;
  if (typeof shareHostCandidates !== 'boolean') throw new ConfigError('shareHostCandidates must be true or false');

  const tailscaleCommand = raw.tailscaleCommand ?? DEFAULTS.tailscaleCommand;
  if (typeof tailscaleCommand !== 'string' || tailscaleCommand === '') {
    throw new ConfigError('tailscaleCommand must be a command name or path');
  }

  return Object.freeze({
    listen: publicListen,
    publicOrigin: origin.origin,
    ownerSocket: raw.ownerSocket,
    overlaySocket,
    funnel,
    maxViewers,
    iceServers: validateIceServers(raw.iceServers ?? DEFAULTS.iceServers),
    shareHostCandidates,
    tailscaleCommand,
  });
}

export function loadStreamConfig(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new ConfigError(`cannot read configuration ${path}: ${error.code ?? error.message}`);
  }
  try {
    return validateStreamConfig(JSON.parse(text));
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`configuration ${path} is not valid JSON: ${error.message}`);
  }
}
