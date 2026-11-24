// The connection to the remote desktop as a small state machine around noVNC's RFB.
//
// States:
//   idle          not connected, nothing in progress
//   checking      asking the gateway whether the desktop is available
//   auth          waiting for the user to enter the desktop password
//   connecting    WebSocket and VNC handshake in progress
//   connected     desktop is live
//   reconnecting  an established connection dropped; retrying with backoff
//   failed        stopped with a problem the user has to act on
//
// Rules this class enforces:
//   - one attempt at a time: every asynchronous step checks that it still
//     belongs to the current attempt, so late results are ignored;
//   - a rejected password is never retried automatically;
//   - reconnection is bounded by a fixed list of delays;
//   - the password lives only in this object, for reconnects, and is dropped
//     on disconnect or rejection.

import { ENGINE } from './settings.js';
import RFB from '@novnc/novnc';

import { fetchStatus } from './api.js';
import { attachCursorChoice } from './cursor.js';
import { installModifierHints } from './keyhints.js';

const DEFAULT_TIMINGS = Object.freeze({
  statusMs: 6000,
  handshakeMs: 15000,
  retryDelaysMs: [1000, 2000, 4000, 8000, 15000],
  // Pauses before the first check is tried again; see FIRST_CHECK_RETRIED.
  firstCheckDelaysMs: [1000, 2000, 3000],
});

// Close codes sent by the gateway (see gateway/vnc.mjs).
const CLOSE_VNC_UNAVAILABLE = 4503;
const CLOSE_RATE_LIMITED = 4429;
const CLOSE_LOCKED_OUT = 4423;
const CLOSE_TOO_MANY_SESSIONS = 4409;

// Answers to the very first check that are tried again a few times before
// they are shown: no answer at all, or Tailscale Serve answering for a
// gateway that is not listening. Both happen for a few seconds after
// ChoppyPC wakes from sleep, while Tailscale reconnects, or while the
// gateway restarts. Definite answers (not authorized, desktop server down)
// are shown at once.
const FIRST_CHECK_RETRIED = new Set(['unreachable', 'gateway-down']);

// Problems worth retrying while reconnecting; the rest stop immediately.
const TRANSIENT_PROBLEMS = new Set(['unreachable', 'gateway-down', 'vnc-down', 'timeout', 'lost', 'unexpected']);

export class RemoteSession extends EventTarget {
  state = 'idle';
  problem = null; // { kind, ... } while state is 'failed'
  authError = false; // the last password was rejected
  retry = null; // { attempt, max, at, waiting, last } while reconnecting
  checkRetry = null; // { attempt, max } while the first check is being tried again
  rfb = null; // the live noVNC object, if any
  gatewayStatus = null; // last /api/status body
  desktopName = '';
  connectedAt = null;

  #screen;
  #webSocketUrl;
  #timings;
  #password = null;
  #attemptId = 0;
  #retryTimer = null;
  #handshakeTimer = null;

  #cursorMode;

  // cursorMode: () => 'host' | 'local' | 'both', read at each handshake (cursor.js).
  constructor({ screen, webSocketUrl, timings = {}, cursorMode = () => 'local' }) {
    super();
    this.#screen = screen;
    this.#cursorMode = cursorMode;
    this.#webSocketUrl = webSocketUrl;
    this.#timings = { ...DEFAULT_TIMINGS, ...timings };
    window.addEventListener('online', () => this.#retryIfWaiting());
  }

  // True while a connection exists or is being made.
  get isBusy() {
    return this.state !== 'idle' && this.state !== 'failed';
  }

  connect() {
    if (this.isBusy) return;
    this.retry = null;
    this.problem = null;
    this.#startAttempt(false);
  }

  submitPassword(password) {
    if (this.state !== 'auth') return;
    this.#password = password;
    this.authError = false;
    this.retry = null;
    this.#startAttempt(false);
  }

  // Ends whatever is in progress. The remote desktop itself is untouched:
  // only this viewer detaches.
  disconnect() {
    this.#attemptId += 1;
    this.#clearTimers();
    this.#password = null;
    const rfb = this.rfb;
    this.rfb = null;
    if (rfb) {
      try {
        rfb.disconnect();
      } catch {
        // Already closed.
      }
    }
    this.retry = null;
    this.checkRetry = null;
    this.problem = null;
    this.authError = false;
    this.#setState('idle');
  }

  retryNow() {
    if (this.state === 'failed') {
      this.connect();
    } else {
      this.#retryIfWaiting();
    }
  }

  // Used when a second window takes over: the password moves between two
  // same-origin windows in memory and is never written anywhere.
  peekPassword() {
    return this.#password;
  }

  adoptPassword(password) {
    if (!this.isBusy) this.#password = password;
  }

  #setState(state) {
    this.state = state;
    this.dispatchEvent(new Event('change'));
  }

  #clearTimers() {
    clearTimeout(this.#retryTimer);
    clearTimeout(this.#handshakeTimer);
    this.#retryTimer = null;
    this.#handshakeTimer = null;
  }

  #retryIfWaiting() {
    if (this.state !== 'reconnecting' || !this.retry?.waiting) return;
    clearTimeout(this.#retryTimer);
    this.retry.waiting = false;
    this.#startAttempt(true);
  }

  async #startAttempt(isRetry) {
    const attemptId = ++this.#attemptId;
    this.#setState(isRetry ? 'reconnecting' : 'checking');

    let result = await fetchStatus(this.#timings.statusMs);
    if (attemptId !== this.#attemptId) return;

    if (!isRetry) {
      // Bounded, visible and cancellable: the panel shows the attempt count
      // and Cancel works throughout, because disconnect() makes this attempt stale.
      const delays = this.#timings.firstCheckDelaysMs;
      for (let index = 0; index < delays.length && FIRST_CHECK_RETRIED.has(result.kind); index += 1) {
        this.checkRetry = { attempt: index + 2, max: delays.length + 1 };
        this.#setState('checking');
        await new Promise((resolve) => {
          this.#retryTimer = setTimeout(resolve, delays[index]);
        });
        if (attemptId !== this.#attemptId) return;
        result = await fetchStatus(this.#timings.statusMs);
        if (attemptId !== this.#attemptId) return;
      }
      this.checkRetry = null;
    }

    if (result.kind !== 'ok') {
      this.#attemptFailed(isRetry, result);
      return;
    }
    this.gatewayStatus = result.status;
    if (result.status.lockout?.locked) {
      this.#password = null;
      this.#stop({ kind: 'locked-out', retryAfterSeconds: result.status.lockout.retryAfterSeconds });
      return;
    }
    if (!result.status.vnc.available) {
      this.#attemptFailed(isRetry, { kind: 'vnc-down', reason: result.status.vnc.reason });
      return;
    }
    if (result.status.vnc.passwordRequired && this.#password === null) {
      this.retry = null;
      this.#setState('auth');
      return;
    }
    this.#open(attemptId, isRetry);
  }

  #open(attemptId, isRetry) {
    this.#setState(isRetry ? 'reconnecting' : 'connecting');

    let closeCode = null;
    let closeReason = '';
    let securityFailed = false;
    let passwordWanted = false;
    let timedOut = false;
    let wasConnected = false;

    let socket;
    let rfb;
    try {
      // The socket is created here, not by noVNC, so the gateway's close
      // code can be read when the connection ends.
      socket = new WebSocket(this.#webSocketUrl);
      socket.addEventListener('close', (event) => {
        closeCode = event.code;
        closeReason = event.reason;
      });
      rfb = new RFB(this.#screen, socket, {
        shared: true,
        credentials: this.#password === null ? {} : { password: this.#password },
      });
    } catch {
      this.#attemptFailed(isRetry, { kind: 'unexpected' });
      return;
    }
    if (ENGINE.needsModifierHints) installModifierHints(rfb);
    attachCursorChoice(rfb, this.#cursorMode);
    this.rfb = rfb;

    this.#handshakeTimer = setTimeout(() => {
      timedOut = true;
      rfb.disconnect();
    }, this.#timings.handshakeMs);

    rfb.addEventListener('credentialsrequired', () => {
      // The server wants a password that the status check did not predict.
      passwordWanted = true;
      rfb.disconnect();
    });
    rfb.addEventListener('securityfailure', () => {
      securityFailed = true;
    });
    rfb.addEventListener('desktopname', (event) => {
      this.desktopName = event.detail.name;
      this.dispatchEvent(new Event('change'));
    });
    rfb.addEventListener('clipboard', (event) => {
      if (attemptId !== this.#attemptId) return;
      this.dispatchEvent(new CustomEvent('remoteclipboard', { detail: { text: event.detail.text } }));
    });
    rfb.addEventListener('connect', () => {
      if (attemptId !== this.#attemptId) return;
      clearTimeout(this.#handshakeTimer);
      wasConnected = true;
      this.connectedAt = new Date();
      this.retry = null;
      this.problem = null;
      this.#setState('connected');
    });
    rfb.addEventListener('disconnect', () => {
      if (attemptId !== this.#attemptId) return; // cancelled or replaced
      clearTimeout(this.#handshakeTimer);
      this.rfb = null;

      if (securityFailed) {
        this.#password = null;
        this.authError = true;
        this.retry = null;
        this.#setState('auth');
        this.#showLockoutIfAny();
        return;
      }
      if (passwordWanted) {
        this.#password = null;
        this.retry = null;
        this.#setState('auth');
        return;
      }
      if (closeCode === CLOSE_RATE_LIMITED) {
        const seconds = Number(/^retry-after=(\d+)$/.exec(closeReason)?.[1] ?? 60);
        this.#stop({ kind: 'rate-limited', retryAfterSeconds: seconds });
        return;
      }
      if (closeCode === CLOSE_LOCKED_OUT) {
        this.#password = null;
        const seconds = Number(/^retry-after=(\d+)$/.exec(closeReason)?.[1] ?? 900);
        this.#stop({ kind: 'locked-out', retryAfterSeconds: seconds });
        return;
      }
      if (closeCode === CLOSE_TOO_MANY_SESSIONS) {
        this.#stop({ kind: 'too-many-sessions' });
        return;
      }

      let problem = { kind: 'lost' };
      if (closeCode === CLOSE_VNC_UNAVAILABLE) problem = { kind: 'vnc-down' };
      else if (timedOut) problem = { kind: 'timeout' };

      if (wasConnected) {
        // A working connection dropped: start a fresh, bounded retry cycle.
        this.retry = null;
        this.#scheduleRetry(problem);
      } else {
        this.#attemptFailed(isRetry, problem);
      }
    });
  }

  // After a wrong password: if that one locked this device out, say so now
  // instead of offering a password form that cannot work.
  async #showLockoutIfAny() {
    const attemptId = this.#attemptId;
    const result = await fetchStatus(this.#timings.statusMs);
    if (attemptId !== this.#attemptId || this.state !== 'auth') return;
    if (result.kind === 'ok' && result.status.lockout?.locked) {
      this.#stop({ kind: 'locked-out', retryAfterSeconds: result.status.lockout.retryAfterSeconds });
    }
  }

  #stop(problem) {
    this.#clearTimers();
    this.retry = null;
    this.problem = problem;
    this.#setState('failed');
  }

  async #attemptFailed(isRetry, problem) {
    if (isRetry && TRANSIENT_PROBLEMS.has(problem.kind)) {
      this.#scheduleRetry(problem);
      return;
    }
    if (problem.kind === 'lost') {
      // The socket closed without a reason. Ask the gateway again to learn
      // which layer is actually at fault before telling the user.
      const attemptId = this.#attemptId;
      const result = await fetchStatus(this.#timings.statusMs);
      if (attemptId !== this.#attemptId) return;
      if (result.kind !== 'ok') {
        problem = result;
      } else if (!result.status.vnc.available) {
        problem = { kind: 'vnc-down', reason: result.status.vnc.reason };
      }
    }
    this.#stop(problem);
  }

  #scheduleRetry(problem) {
    const delays = this.#timings.retryDelaysMs;
    const attempt = (this.retry?.attempt ?? 0) + 1;
    if (attempt > delays.length) {
      this.#stop({ kind: 'retries-exhausted', attempts: delays.length, last: problem });
      return;
    }
    const delay = delays[attempt - 1];
    const attemptId = ++this.#attemptId; // anything still in flight is now stale
    this.retry = { attempt, max: delays.length, at: Date.now() + delay, waiting: true, last: problem };
    this.#setState('reconnecting');
    this.#retryTimer = setTimeout(() => {
      if (attemptId !== this.#attemptId) return;
      this.retry.waiting = false;
      this.#startAttempt(true);
    }, delay);
  }
}
