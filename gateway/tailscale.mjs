// Asks the local tailscaled which tailnet device owns an address.
//
// Tailscale Serve tells the gateway the caller's login in a header and the
// caller's tailnet address in X-Forwarded-For. The whois lookup turns that
// address into a device name so access can be limited to named devices.

import http from 'node:http';

const WHOIS_TIMEOUT_MS = 2000;
const CACHE_TTL_MS = 30_000;

function firstDnsLabel(name) {
  return String(name ?? '').split('.')[0];
}

export function createWhoisClient({ socketPath, now = Date.now }) {
  const cache = new Map();

  function lookup(address) {
    return new Promise((resolve, reject) => {
      const request = http.request(
        {
          socketPath,
          method: 'GET',
          path: `/localapi/v0/whois?addr=${encodeURIComponent(address)}`,
          headers: { Host: 'local-tailscaled.sock' },
          timeout: WHOIS_TIMEOUT_MS,
        },
        (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () => {
            if (response.statusCode === 404) {
              resolve(null);
              return;
            }
            if (response.statusCode !== 200) {
              reject(new Error(`tailscaled whois returned HTTP ${response.statusCode}`));
              return;
            }
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              const node = body.Node ?? {};
              resolve({
                login: String(body.UserProfile?.LoginName ?? '').toLowerCase(),
                node: String(node.ComputedName || firstDnsLabel(node.Name)).toLowerCase(),
                tags: Array.isArray(node.Tags) ? node.Tags : [],
              });
            } catch (error) {
              reject(new Error(`tailscaled whois reply was not understood: ${error.message}`));
            }
          });
        },
      );
      request.on('timeout', () => request.destroy(new Error('tailscaled whois timed out')));
      request.on('error', reject);
      request.end();
    });
  }

  // Returns { login, node, tags }, or null when the address is not a tailnet peer.
  return async function whois(address) {
    const cached = cache.get(address);
    if (cached && cached.expires > now()) {
      return cached.value;
    }
    const value = await lookup(address);
    if (value) {
      cache.set(address, { value, expires: now() + CACHE_TTL_MS });
      if (cache.size > 64) {
        cache.delete(cache.keys().next().value);
      }
    }
    return value;
  };
}
