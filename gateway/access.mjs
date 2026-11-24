// Decides whether a request may use the remote desktop.
//
// Tailscale access: every request must arrive through Tailscale Serve for the
// configured origin, carry an allowed Tailscale login, and come from an
// allowed device.
// Local access (no Tailscale): every request must be a direct loopback
// connection for the configured localhost origin, which only this computer
// and SSH tunnels to it can make. Anything that looks relayed is refused.
// The WebSocket additionally needs the exact page origin (checkOrigin), so a
// page on another site cannot open the desktop from an authorised browser.

import { isIP } from 'node:net';

// Tailscale assigns addresses from the CGNAT range 100.64.0.0/10 and from
// the ULA prefix fd7a:115c:a1e0::/48.
function isTailscaleAddress(address) {
  if (isIP(address) === 4) {
    const [first, second] = address.split('.').map(Number);
    return first === 100 && second >= 64 && second <= 127;
  }
  if (isIP(address) === 6) {
    return address.toLowerCase().startsWith('fd7a:115c:a1e0:');
  }
  return false;
}

function singleHeader(request, name) {
  const value = request.headers[name];
  return typeof value === 'string' ? value.trim() : '';
}

// What a reverse proxy adds. Local access is never meant to sit behind one:
// a proxy would publish a desktop that only the short VNC password protects.
const PROXY_HEADERS = Object.freeze([
  'forwarded',
  'via',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'tailscale-user-login',
]);
const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOCAL_IDENTITY = Object.freeze({ login: 'local', node: 'local' });

function deny(code, message) {
  return { ok: false, code, message };
}

export function createAccess({ config, whois }) {
  const allowedLogins = new Set(config.allowedLogins);
  const allowedNodes = new Set(config.allowedNodes);

  async function check(request) {
    if (singleHeader(request, 'host').toLowerCase() !== config.publicHost) {
      return deny(
        'wrong-host',
        config.access === 'local'
          ? `This service only answers at ${config.publicOrigin}.`
          : 'This service only answers on its Tailscale Serve address.',
      );
    }

    if (config.access === 'local') {
      // Fails closed: an unknown peer address is not a loopback one.
      if (!LOOPBACK_PEERS.has(request.socket?.remoteAddress)) {
        return deny('not-loopback', 'Local access only answers connections made on this computer.');
      }
      if (PROXY_HEADERS.some((name) => request.headers[name] !== undefined)) {
        return deny(
          'proxied',
          'Local access answers only this computer and SSH tunnels to it, not a proxy. Use Tailscale access to publish it.',
        );
      }
      return { ok: true, identity: { ...LOCAL_IDENTITY }, address: 'local' };
    }

    if (config.devIdentity) {
      // Localhost tests only (config.mjs enforces that). The fixed identity
      // still has to pass the same allowlists as a real one.
      const identity = { ...config.devIdentity };
      if (!allowedLogins.has(identity.login)) {
        return deny('login-not-allowed', 'This Tailscale account is not on the allowlist.');
      }
      if (!allowedNodes.has(identity.node)) {
        return { ...deny('device-not-allowed', `The device "${identity.node}" is not on the allowlist.`), identity };
      }
      return { ok: true, identity, address: 'dev' };
    }

    const login = singleHeader(request, 'tailscale-user-login').toLowerCase();
    if (!login) {
      return deny(
        'no-identity',
        'Tailscale did not supply a user identity. Tagged or shared devices are not accepted.',
      );
    }
    if (!allowedLogins.has(login)) {
      return deny('login-not-allowed', 'This Tailscale account is not on the allowlist.');
    }

    const address = singleHeader(request, 'x-forwarded-for');
    if (!isTailscaleAddress(address)) {
      return deny('no-tailnet-address', 'The request did not come from a tailnet address.');
    }

    let peer;
    try {
      peer = await whois(address);
    } catch (error) {
      return deny('whois-failed', `Could not verify the device with Tailscale: ${error.message}`);
    }
    if (!peer) {
      return deny('unknown-device', 'Tailscale does not recognise the calling device.');
    }
    if (peer.tags.length > 0) {
      return deny('tagged-device', 'Tagged devices are not accepted.');
    }
    if (peer.login !== login) {
      return deny('identity-mismatch', 'The device owner does not match the signed-in account.');
    }
    if (!allowedNodes.has(peer.node)) {
      return {
        ...deny('device-not-allowed', `The device "${peer.node}" is not on the allowlist.`),
        identity: { login, node: peer.node },
      };
    }

    return { ok: true, identity: { login, node: peer.node }, address };
  }

  function checkOrigin(request) {
    return singleHeader(request, 'origin') === config.publicOrigin;
  }

  return { check, checkOrigin };
}

// Sliding-window limit on new desktop connections per caller. It bounds
// password guessing against the VNC server behind the gateway.
export function createRateLimiter({ max, windowSeconds, now = Date.now }) {
  const attempts = new Map();
  const windowMs = windowSeconds * 1000;

  return function allow(key) {
    const cutoff = now() - windowMs;
    const recent = (attempts.get(key) ?? []).filter((time) => time > cutoff);
    if (recent.length >= max) {
      attempts.set(key, recent);
      const retryAfterSeconds = Math.ceil((recent[0] + windowMs - now()) / 1000);
      return { ok: false, retryAfterSeconds: Math.max(retryAfterSeconds, 1) };
    }
    recent.push(now());
    attempts.set(key, recent);
    return { ok: true };
  };
}
