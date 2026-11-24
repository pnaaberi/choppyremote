// Locks a device out after repeated wrong desktop passwords, like fail2ban.
//
// The VNC password is checked by the desktop server, not by the gateway, but
// every login passes through the gateway's bridge. RfbAuthWatcher reads the
// first bytes of each connection, without changing them, until the server's
// security result. The lockout counts the failures per Tailscale device.
//
// Rules:
//   - maxFailures wrong passwords within windowSeconds lock the device;
//   - the first lock lasts lockSeconds, each further lock twice as long, up
//     to maxLockSeconds;
//   - a correct password clears the device's failures and lock history;
//   - locks are per device, so a guessing device cannot lock out the others.
// State lives in memory: restarting the gateway clears it. Only allowlisted
// devices get this far, and restarting the gateway needs a shell on the host.

const DAY_MS = 24 * 60 * 60 * 1000;

export function createLockout({ maxFailures, windowSeconds, lockSeconds, maxLockSeconds, now = Date.now }) {
  // key -> { failures: [time, ...], lockedUntil, locks, lastFailure }
  const devices = new Map();

  function entry(key) {
    let device = devices.get(key);
    if (!device) {
      device = { failures: [], lockedUntil: 0, locks: 0, lastFailure: 0 };
      devices.set(key, device);
    }
    return device;
  }

  function forgetStale() {
    const time = now();
    for (const [key, device] of devices) {
      // A day without failures forgets the lock history too.
      if (device.lockedUntil <= time && time - device.lastFailure > DAY_MS) devices.delete(key);
    }
  }

  // { locked: false } or { locked: true, retryAfterSeconds }
  function status(key) {
    const device = devices.get(key);
    const time = now();
    if (!device || device.lockedUntil <= time) return { locked: false };
    return { locked: true, retryAfterSeconds: Math.ceil((device.lockedUntil - time) / 1000) };
  }

  // Returns the status after this failure.
  function recordFailure(key) {
    forgetStale();
    const device = entry(key);
    const time = now();
    device.lastFailure = time;
    device.failures = device.failures.filter((at) => time - at < windowSeconds * 1000);
    device.failures.push(time);
    if (device.failures.length >= maxFailures) {
      device.locks += 1;
      const seconds = Math.min(lockSeconds * 2 ** (device.locks - 1), maxLockSeconds);
      device.lockedUntil = time + seconds * 1000;
      device.failures = [];
    }
    return { ...status(key), failures: device.failures.length };
  }

  function recordSuccess(key) {
    devices.delete(key);
  }

  return { status, recordFailure, recordSuccess };
}

const SECURITY_TYPE_NONE = 1;
const SECURITY_TYPE_VNC_AUTH = 2;
const RESULT_OK = 0;

// Follows one RFB 3.7/3.8 handshake far enough to see whether the password
// was accepted, then stops looking. Calls onResult(true | false) at most
// once. Anything it does not recognise (protocol 3.3, other security types,
// a malformed stream) ends the watch without a verdict.
export class RfbAuthWatcher {
  #server = Buffer.alloc(0); // server bytes not yet understood
  #client = Buffer.alloc(0);
  #stage = 'banner'; // banner, types, choice, challenge, result, done
  #minor = 0;
  #chosen = null;
  #onResult;

  constructor(onResult) {
    this.#onResult = onResult;
  }

  get done() {
    return this.#stage === 'done';
  }

  feedServer(chunk) {
    if (this.done) return;
    this.#server = Buffer.concat([this.#server, chunk]);
    this.#advance();
  }

  feedClient(chunk) {
    if (this.done) return;
    this.#client = Buffer.concat([this.#client, chunk]);
    this.#advance();
  }

  #stop(verdict) {
    this.#stage = 'done';
    this.#server = Buffer.alloc(0);
    this.#client = Buffer.alloc(0);
    if (verdict !== undefined) this.#onResult(verdict);
  }

  #takeServer(length) {
    const part = this.#server.subarray(0, length);
    this.#server = this.#server.subarray(length);
    return part;
  }

  #advance() {
    for (;;) {
      switch (this.#stage) {
        case 'banner': {
          // Both sides send "RFB 003.00x\n"; the lower minor version applies.
          if (this.#server.length < 12 || this.#client.length < 12) return;
          const server = /^RFB 003\.(\d{3})\n$/.exec(this.#server.subarray(0, 12).toString('latin1'));
          const client = /^RFB 003\.(\d{3})\n$/.exec(this.#client.subarray(0, 12).toString('latin1'));
          if (!server || !client) return this.#stop();
          this.#minor = Math.min(Number(server[1]), Number(client[1]));
          if (this.#minor < 7) return this.#stop(); // 3.3 sends no result for us to read
          this.#takeServer(12);
          this.#client = this.#client.subarray(12);
          this.#stage = 'types';
          break;
        }
        case 'types': {
          if (this.#server.length < 1) return;
          const count = this.#server[0];
          if (count === 0) return this.#stop(); // refused before authentication
          if (this.#server.length < 1 + count) return;
          this.#takeServer(1 + count);
          this.#stage = 'choice';
          break;
        }
        case 'choice': {
          if (this.#client.length < 1) return;
          this.#chosen = this.#client[0];
          this.#client = this.#client.subarray(1);
          if (this.#chosen === SECURITY_TYPE_VNC_AUTH) this.#stage = 'challenge';
          else if (this.#chosen === SECURITY_TYPE_NONE) return this.#stop(); // no password to guess
          else return this.#stop();
          break;
        }
        case 'challenge': {
          if (this.#server.length < 16) return;
          this.#takeServer(16);
          this.#stage = 'result';
          break;
        }
        case 'result': {
          if (this.#server.length < 4) return;
          return this.#stop(this.#server.readUInt32BE(0) === RESULT_OK);
        }
        default:
          return;
      }
    }
  }
}
