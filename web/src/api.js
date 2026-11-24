// One call to the gateway before every connection attempt. Its outcome tells
// the interface which layer is at fault when the desktop cannot be opened.

const GATEWAY_DOWN_STATUSES = new Set([502, 503, 504]);

// The service name a gateway reports. Releases before 0.10.0 used the old
// project name; the other computer may still run one.
const SERVICE_NAMES = new Set(['choppyremote', 'choppymini-remote']);

// Resolves to one of:
//   { kind: 'ok', status }              gateway answered; see status.vnc
//   { kind: 'unreachable' }             no answer at all: Tailscale or the host
//   { kind: 'gateway-down', http }      Tailscale Serve answered, gateway did not
//   { kind: 'forbidden', code, message } this account or device is not allowed
//   { kind: 'unexpected', http }        anything else
//
// origin: another computer's page origin, for the chooser. Its gateway allows
// this read for configured peers only (CORS). No credentials are sent;
// Tailscale identifies the device by its address, as for this page.
export async function fetchStatus(timeoutMs, origin = '') {
  let response;
  try {
    response = await fetch(`${origin}/api/status`, {
      cache: 'no-store',
      credentials: origin ? 'omit' : 'same-origin',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { kind: 'unreachable' };
  }

  if (GATEWAY_DOWN_STATUSES.has(response.status)) {
    return { kind: 'gateway-down', http: response.status };
  }

  let body = null;
  try {
    body = await response.json();
  } catch {
    // A non-JSON body is handled as an unexpected reply below.
  }

  if (response.status === 403) {
    return { kind: 'forbidden', code: body?.error ?? 'forbidden', message: body?.message ?? '' };
  }
  if (response.ok && SERVICE_NAMES.has(body?.service) && body.vnc) {
    return { kind: 'ok', status: body };
  }
  return { kind: 'unexpected', http: response.status };
}
