// The wrong-password lockout: its rules, the handshake reader that feeds it,
// and the gateway refusing a locked-out device.

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import WebSocket from 'ws';

import { validateConfig } from '../../gateway/config.mjs';
import { createLockout, RfbAuthWatcher } from '../../gateway/lockout.mjs';
import { createGateway } from '../../gateway/server.mjs';
import { FakeRfbServer } from '../support/fake-rfb.mjs';

describe('lockout rules', () => {
  function setup() {
    const clock = { time: 1_000_000 };
    const lockout = createLockout({
      maxFailures: 3,
      windowSeconds: 60,
      lockSeconds: 100,
      maxLockSeconds: 300,
      now: () => clock.time,
    });
    return { clock, lockout };
  }

  test('locks after the limit within the window, then unlocks', () => {
    const { clock, lockout } = setup();
    assert.equal(lockout.recordFailure('deck').locked, false);
    assert.equal(lockout.recordFailure('deck').locked, false);
    const third = lockout.recordFailure('deck');
    assert.deepEqual([third.locked, third.retryAfterSeconds], [true, 100]);
    assert.equal(lockout.status('deck').locked, true);
    assert.equal(lockout.status('laptop').locked, false, 'other devices are unaffected');
    clock.time += 100_001;
    assert.equal(lockout.status('deck').locked, false);
  });

  test('failures older than the window do not count', () => {
    const { clock, lockout } = setup();
    lockout.recordFailure('deck');
    lockout.recordFailure('deck');
    clock.time += 61_000;
    assert.equal(lockout.recordFailure('deck').locked, false);
  });

  test('each further lock doubles, up to the maximum', () => {
    const { clock, lockout } = setup();
    const lockWith = () => {
      let last;
      for (let index = 0; index < 3; index += 1) last = lockout.recordFailure('deck');
      clock.time += last.retryAfterSeconds * 1000 + 1;
      return last.retryAfterSeconds;
    };
    assert.deepEqual([lockWith(), lockWith(), lockWith(), lockWith()], [100, 200, 300, 300]);
  });

  test('a correct password clears failures and lock history', () => {
    const { clock, lockout } = setup();
    for (let index = 0; index < 3; index += 1) lockout.recordFailure('deck');
    clock.time += 100_001;
    lockout.recordSuccess('deck');
    lockout.recordFailure('deck');
    lockout.recordFailure('deck');
    assert.equal(lockout.recordFailure('deck').retryAfterSeconds, 100, 'back to the first lock length');
  });
});

describe('RFB handshake reader', () => {
  const banner = Buffer.from('RFB 003.008\n');

  function run(steps) {
    const verdicts = [];
    const watcher = new RfbAuthWatcher((accepted) => verdicts.push(accepted));
    for (const [side, bytes] of steps) {
      if (side === 'server') watcher.feedServer(Buffer.from(bytes));
      else watcher.feedClient(Buffer.from(bytes));
    }
    return { verdicts, watcher };
  }

  const vncAuth = (result) => [
    ['server', banner],
    ['client', banner],
    ['server', [1, 2]],
    ['client', [2]],
    ['server', Buffer.alloc(16, 7)],
    ['client', Buffer.alloc(16, 9)],
    ['server', [0, 0, 0, result]],
  ];

  test('reports a rejected and an accepted password', () => {
    assert.deepEqual(run(vncAuth(1)).verdicts, [false]);
    assert.deepEqual(run(vncAuth(0)).verdicts, [true]);
  });

  test('works when the bytes arrive split or merged', () => {
    const verdicts = [];
    const watcher = new RfbAuthWatcher((accepted) => verdicts.push(accepted));
    const server = Buffer.concat([banner, Buffer.from([2, 1, 2]), Buffer.alloc(16), Buffer.from([0, 0, 0, 1])]);
    watcher.feedServer(server.subarray(0, 5));
    watcher.feedClient(banner.subarray(0, 3));
    watcher.feedServer(server.subarray(5));
    watcher.feedClient(Buffer.concat([banner.subarray(3), Buffer.from([2]), Buffer.alloc(16)]));
    assert.deepEqual(verdicts, [false]);
    assert.equal(watcher.done, true);
  });

  test('gives no verdict for no password, protocol 3.3 or garbage', () => {
    const none = run([['server', banner], ['client', banner], ['server', [1, 1]], ['client', [1]], ['server', [0, 0, 0, 0]]]);
    assert.deepEqual(none.verdicts, []);
    assert.equal(none.watcher.done, true);
    assert.deepEqual(run([['server', 'RFB 003.003\n'], ['client', 'RFB 003.003\n']]).verdicts, []);
    assert.deepEqual(run([['server', 'HTTP/1.1 200\r\n'], ['client', banner]]).verdicts, []);
  });
});

describe('gateway lockout', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cmr-lockout-'));
  const publicDirectory = join(directory, 'public');
  const socketPath = join(directory, 'vnc.sock');
  const lines = [];
  let fakeVnc;
  let gateway;
  let origin;

  before(async () => {
    mkdirSync(publicDirectory, { recursive: true });
    writeFileSync(join(publicDirectory, 'index.html'), '<title>{{machine}}</title><meta name="cmr-settings" content="">');
    fakeVnc = new FakeRfbServer({ socketPath, password: 'testpass' });
    await fakeVnc.start();
    const configFor = (port) =>
      validateConfig({
        listen: { host: '127.0.0.1', port },
        publicOrigin: `http://127.0.0.1:${port}`,
        vncSocket: socketPath,
        allowedLogins: ['dev@example.test'],
        allowedNodes: ['devbox'],
        devIdentity: { login: 'dev@example.test', node: 'devbox' },
        connectRate: { max: 100, windowSeconds: 60 },
        lockout: { maxFailures: 2, windowSeconds: 60, lockSeconds: 30, maxLockSeconds: 60 },
      });
    const finder = createGateway({ config: configFor(0), publicDirectory, version: 'test', log: () => {} });
    const { port } = await finder.listen();
    await finder.close();
    origin = `http://127.0.0.1:${port}`;
    gateway = createGateway({ config: configFor(port), publicDirectory, version: 'test', log: (line) => lines.push(line) });
    await gateway.listen();
  });

  after(async () => {
    await gateway.close();
    await fakeVnc.stop();
    rmSync(directory, { recursive: true, force: true });
  });

  // Speaks just enough RFB to answer the password challenge with garbage.
  function wrongPassword() {
    return new Promise((resolve) => {
      const webSocket = new WebSocket(origin.replace('http', 'ws') + '/ws', { origin });
      let stage = 0;
      webSocket.on('message', (data) => {
        if (stage === 0) {
          webSocket.send(Buffer.from('RFB 003.008\n'));
          stage = 1;
        } else if (stage === 1) {
          webSocket.send(Buffer.from([2]));
          stage = 2;
        } else if (stage === 2 && data.length >= 16) {
          webSocket.send(Buffer.alloc(16));
          stage = 3;
        }
      });
      webSocket.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
      webSocket.on('error', () => {});
    });
  }

  test('two wrong passwords lock the device; the next connection is refused', async () => {
    await wrongPassword();
    let status = await (await fetch(`${origin}/api/status`)).json();
    assert.deepEqual(status.lockout, { locked: false });
    await wrongPassword();
    status = await (await fetch(`${origin}/api/status`)).json();
    assert.equal(status.lockout.locked, true);
    assert.ok(status.lockout.retryAfterSeconds > 25 && status.lockout.retryAfterSeconds <= 30);

    const refused = await wrongPassword();
    assert.equal(refused.code, 4423);
    assert.match(refused.reason, /^retry-after=\d+$/);
    assert.equal(fakeVnc.connections.size, 0, 'a locked-out device never reaches the desktop server');
    assert.ok(lines.some((line) => line.startsWith('auth-failed node=devbox failures=1')));
    assert.ok(lines.some((line) => line.startsWith('lockout node=devbox seconds=30')));
    assert.ok(lines.some((line) => line.startsWith('refuse code=locked-out node=devbox')));
  });
});
