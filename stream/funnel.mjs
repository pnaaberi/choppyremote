// Turns Tailscale Funnel on for one port while a broadcast runs.
//
// Only the configured port is ever named, so no other Serve or Funnel route is
// touched. Commands run one at a time in order; the latest wish wins.

import { execFile } from 'node:child_process';

const COMMAND_TIMEOUT_MS = 20_000;
// A failed "off" is tried again until it works: Funnel must not stay on
// because tailscaled was restarting at the wrong moment.
const OFF_RETRY_MS = 30_000;

function run(command, args) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: COMMAND_TIMEOUT_MS }, (error, stdout, stderr) => {
      resolve({ ok: !error, output: `${stdout}${stderr}`.trim().slice(0, 300) });
    });
  });
}

// funnel: validated config.funnel, or null (nothing to manage).
// target: the relay's own loopback address, http://127.0.0.1:PORT.
export function createFunnel({ funnel, target, command = 'tailscale', log = console.log, runCommand = run }) {
  let state = funnel ? 'off' : 'unmanaged';
  let message = '';
  let wanted = false;
  let queue = Promise.resolve();
  let retryTimer = null;
  let closed = false;
  const listeners = new Set();

  function notify() {
    for (const listener of listeners) listener(status());
  }

  function status() {
    return { state, message };
  }

  function apply(on) {
    wanted = on;
    clearTimeout(retryTimer);
    retryTimer = null;
    if (!funnel) return queue;
    queue = queue.then(async () => {
      if (wanted !== on) return; // a later call changed its mind
      state = on ? 'starting' : 'stopping';
      notify();
      const args = on
        ? ['funnel', '--bg', '--yes', `--https=${funnel.port}`, target]
        : ['funnel', `--https=${funnel.port}`, 'off'];
      const result = await runCommand(command, args);
      // "off" for a port that has no route is not a failure worth showing.
      const harmless = !on && /does not exist|not found|no serve config|nothing to/i.test(result.output);
      if (result.ok || harmless) {
        state = on ? 'on' : 'off';
        message = '';
      } else {
        state = 'error';
        message = result.output || 'tailscale funnel failed';
      }
      log(`funnel ${on ? 'on' : 'off'} port=${funnel.port} result=${state}${message ? ` message=${JSON.stringify(message)}` : ''}`);
      notify();
      if (!on && state === 'error' && !closed && !wanted) {
        retryTimer = setTimeout(() => apply(false), OFF_RETRY_MS);
        retryTimer.unref?.();
      }
    });
    return queue;
  }

  return {
    on: () => apply(true),
    off: () => apply(false),
    status,
    // Stops retrying; used when the relay exits after its last "off".
    close() {
      closed = true;
      clearTimeout(retryTimer);
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
