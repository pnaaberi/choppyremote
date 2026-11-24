// Gateway checks: configuration safety, the access decision, and the HTTP and
// WebSocket behaviour against a fake VNC server on a unix socket.

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import WebSocket from 'ws';

import { createAccess, createRateLimiter } from '../../gateway/access.mjs';
import { ConfigError, validateConfig } from '../../gateway/config.mjs';
import { createGateway } from '../../gateway/server.mjs';
import { personalizeIndex } from '../../gateway/static.mjs';
import { FakeRfbServer } from '../support/fake-rfb.mjs';

const PRODUCTION_LIKE = {
  listen: { host: '127.0.0.1', port: 3590 },
  publicOrigin: 'https://mini.example.ts.net:3590',
  vncSocket: '/run/user/1000/choppyremote/vnc.sock',
  allowedLogins: ['Owner@Example.com'],
  allowedNodes: ['Workstation'],
};

describe('configuration', () => {
  test('accepts a loopback https configuration and normalises names', () => {
    const config = validateConfig(PRODUCTION_LIKE);
    assert.equal(config.publicHost, 'mini.example.ts.net:3590');
    assert.deepEqual(config.allowedLogins, ['owner@example.com']);
    assert.deepEqual(config.allowedNodes, ['workstation']);
  });

  test('refuses to bind a routable address', () => {
    for (const host of ['0.0.0.0', '100.64.0.60', '::']) {
      assert.throws(() => validateConfig({ ...PRODUCTION_LIKE, listen: { host, port: 3590 } }), ConfigError);
    }
  });

  test('refuses plain http for a non-local origin', () => {
    assert.throws(() => validateConfig({ ...PRODUCTION_LIKE, publicOrigin: 'http://mini.example.ts.net:3590' }), ConfigError);
  });

  test('refuses an empty allowlist', () => {
    assert.throws(() => validateConfig({ ...PRODUCTION_LIKE, allowedLogins: [] }), ConfigError);
    assert.throws(() => validateConfig({ ...PRODUCTION_LIKE, allowedNodes: undefined }), ConfigError);
  });

  test('describes ChoppyMini and x11vnc unless told otherwise', () => {
    const config = validateConfig(PRODUCTION_LIKE);
    assert.equal(config.machine.name, 'ChoppyMini');
    assert.equal(config.machine.vncUnit, 'choppyremote-vnc');
    assert.equal(config.engine, 'x11vnc');
    assert.equal(config.launcher, true);
  });

  test('accepts another machine running krfb', () => {
    const config = validateConfig({
      ...PRODUCTION_LIKE,
      machine: { name: 'ChoppyPC', sshHost: 'choppypc-1', gatewayUnit: 'choppyremote-gateway', vncUnit: 'app-org.kde.krfb@choppyremote' },
      engine: 'krfb',
      launcher: false,
    });
    assert.equal(config.machine.name, 'ChoppyPC');
    assert.equal(config.machine.vncUnit, 'app-org.kde.krfb@choppyremote');
    assert.equal(config.engine, 'krfb');
    assert.equal(config.launcher, false);
  });

  test('refuses machine names and commands that could carry markup or shell syntax', () => {
    for (const machine of [
      { name: '<b>PC</b>' },
      { name: '' },
      { sshHost: 'pc; rm -rf ~' },
      { vncUnit: '$(id)' },
      { gatewayUnit: 'a b' },
    ]) {
      assert.throws(() => validateConfig({ ...PRODUCTION_LIKE, machine }), ConfigError, JSON.stringify(machine));
    }
    assert.throws(() => validateConfig({ ...PRODUCTION_LIKE, engine: 'tigervnc' }), ConfigError);
    assert.throws(() => validateConfig({ ...PRODUCTION_LIKE, launcher: 'yes' }), ConfigError);
  });

  test('accepts a list of computers that includes this one once', () => {
    const computers = [
      { name: 'ChoppyPC', origin: 'https://pc.example.ts.net:3590', node: 'choppypc-1' },
      { name: 'ChoppyMini', origin: 'https://mini.example.ts.net:3590', node: 'ChoppyMini' },
    ];
    const config = validateConfig({ ...PRODUCTION_LIKE, computers });
    assert.equal(config.computers.length, 2);
    assert.equal(config.computers[1].node, 'choppymini');
  });

  test('refuses computer lists that miss this one, repeat it, or carry bad values', () => {
    const self = { name: 'ChoppyMini', origin: 'https://mini.example.ts.net:3590', node: 'mini' };
    const peer = { name: 'ChoppyPC', origin: 'https://pc.example.ts.net:3590', node: 'pc' };
    for (const computers of [
      [peer],
      [self, self],
      [self, { ...peer, origin: 'http://pc.example.ts.net:3590' }],
      [self, { ...peer, origin: 'https://pc.example.ts.net:3590/path' }],
      [self, { ...peer, name: '<i>PC</i>' }],
      [{ ...self, name: 'Other' }, peer],
      'not a list',
    ]) {
      assert.throws(() => validateConfig({ ...PRODUCTION_LIKE, computers }), ConfigError, JSON.stringify(computers));
    }
  });

  test('refuses a test identity on a real origin', () => {
    const devIdentity = { login: 'dev@example.test', node: 'devbox' };
    assert.throws(() => validateConfig({ ...PRODUCTION_LIKE, devIdentity }), ConfigError);
  });
});

describe('access decision', () => {
  const config = validateConfig(PRODUCTION_LIKE);
  const peers = {
    '100.64.0.10': { login: 'owner@example.com', node: 'workstation', tags: [] },
    '100.64.0.11': { login: 'owner@example.com', node: 'phone', tags: [] },
    '100.64.0.12': { login: 'guest@example.com', node: 'guest-laptop', tags: [] },
    '100.64.0.13': { login: 'owner@example.com', node: 'workstation', tags: ['tag:server'] },
  };
  const access = createAccess({ config, whois: async (address) => peers[address] ?? null });

  function request(overrides = {}) {
    return {
      headers: {
        host: 'mini.example.ts.net:3590',
        'tailscale-user-login': 'owner@example.com',
        'x-forwarded-for': '100.64.0.10',
        origin: 'https://mini.example.ts.net:3590',
        ...overrides,
      },
    };
  }

  test('allows the listed login on the listed device', async () => {
    const decision = await access.check(request());
    assert.equal(decision.ok, true);
    assert.deepEqual(decision.identity, { login: 'owner@example.com', node: 'workstation' });
  });

  const denials = [
    ['a request for another host name', { host: 'evil.example:3590' }, 'wrong-host'],
    ['a direct loopback request without identity', { 'tailscale-user-login': undefined }, 'no-identity'],
    ['another tailnet account', { 'tailscale-user-login': 'guest@example.com', 'x-forwarded-for': '100.64.0.12' }, 'login-not-allowed'],
    ['the owner on an unlisted device', { 'x-forwarded-for': '100.64.0.11' }, 'device-not-allowed'],
    ['a tagged device', { 'x-forwarded-for': '100.64.0.13' }, 'tagged-device'],
    ['a login that does not own the calling device', { 'x-forwarded-for': '100.64.0.12' }, 'identity-mismatch'],
    ['an address outside the tailnet range', { 'x-forwarded-for': '192.168.1.20' }, 'no-tailnet-address'],
    ['an address Tailscale does not know', { 'x-forwarded-for': '100.64.0.99' }, 'unknown-device'],
  ];
  for (const [name, headers, code] of denials) {
    test(`denies ${name}`, async () => {
      const decision = await access.check(request(headers));
      assert.equal(decision.ok, false);
      assert.equal(decision.code, code);
    });
  }

  test('fails closed when the whois lookup breaks', async () => {
    const broken = createAccess({
      config,
      whois: async () => {
        throw new Error('socket gone');
      },
    });
    assert.equal((await broken.check(request())).code, 'whois-failed');
  });

  test('accepts only the exact page origin', () => {
    assert.equal(access.checkOrigin(request()), true);
    assert.equal(access.checkOrigin(request({ origin: 'https://mini.example.ts.net' })), false);
    assert.equal(access.checkOrigin(request({ origin: 'https://evil.example' })), false);
    assert.equal(access.checkOrigin(request({ origin: undefined })), false);
  });
});

describe('page personalisation', () => {
  const page = { machine: { name: 'ChoppyPC', sshHost: 'choppypc-1' }, engine: 'krfb', launcher: false };

  test('fills in the machine name and the settings element', () => {
    const html = personalizeIndex('<title>{{machine}} desktop</title><meta name="cmr-settings" content=""><h1>{{machine}}</h1>', page);
    assert.match(html, /<title>ChoppyPC desktop<\/title>/);
    assert.match(html, /<h1>ChoppyPC<\/h1>/);
    const content = /content="([^"]*)"/.exec(html)[1].replaceAll('&quot;', '"');
    assert.deepEqual(JSON.parse(content), page);
  });

  test('refuses a page without the settings element', () => {
    assert.throws(() => personalizeIndex('<title>{{machine}}</title>', page), /cmr-settings/);
  });
});

describe('rate limiter', () => {
  test('blocks the attempt after the limit and recovers after the window', () => {
    let clock = 0;
    const allow = createRateLimiter({ max: 2, windowSeconds: 10, now: () => clock });
    assert.equal(allow('a').ok, true);
    assert.equal(allow('a').ok, true);
    const blocked = allow('a');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.retryAfterSeconds, 10);
    assert.equal(allow('b').ok, true, 'other callers are unaffected');
    clock = 10_001;
    assert.equal(allow('a').ok, true);
  });
});

describe('gateway server', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cmr-unit-'));
  const publicDirectory = join(directory, 'public');
  const socketPath = join(directory, 'vnc.sock');
  let fakeVnc;
  let gateway;
  let origin;

  function webSocketUrl() {
    return origin.replace('http', 'ws') + '/ws';
  }

  function closeOf(webSocket) {
    return new Promise((resolve) => {
      webSocket.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
      webSocket.on('error', () => {});
    });
  }

  before(async () => {
    mkdirSync(join(publicDirectory, 'assets'), { recursive: true });
    writeFileSync(
      join(publicDirectory, 'index.html'),
      '<!doctype html><title>{{machine}} desktop</title><meta name="cmr-settings" content="">',
    );
    writeFileSync(join(publicDirectory, 'assets', 'app.js'), 'export {};');
    writeFileSync(join(publicDirectory, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    fakeVnc = new FakeRfbServer({ socketPath, password: 'testpass' });
    await fakeVnc.start();

    // Listen on an ephemeral port first to learn the origin, then build the
    // real gateway for that origin.
    const probe = createGateway({
      config: validateConfig({ ...testConfig(0) }),
      publicDirectory,
      version: 'test',
    });
    const { port } = await probe.listen();
    await probe.close();
    origin = `http://127.0.0.1:${port}`;
    gateway = createGateway({
      config: validateConfig(testConfig(port)),
      publicDirectory,
      version: 'test',
      log: () => {},
    });
    await gateway.listen();
  });

  function testConfig(port) {
    return {
      listen: { host: '127.0.0.1', port },
      publicOrigin: `http://127.0.0.1:${port}`,
      vncSocket: socketPath,
      allowedLogins: ['dev@example.test'],
      allowedNodes: ['devbox'],
      devIdentity: { login: 'dev@example.test', node: 'devbox' },
      computers: [
        { name: 'ChoppyMini', origin: `http://127.0.0.1:${port}`, node: 'mini' },
        { name: 'Peer', origin: 'http://127.0.0.1:1', node: 'peer' },
      ],
      maxSessions: 2,
      connectRate: { max: 6, windowSeconds: 60 },
    };
  }

  after(async () => {
    await gateway.close();
    await fakeVnc.stop();
    rmSync(directory, { recursive: true, force: true });
  });

  test('healthz answers without identity', async () => {
    const response = await fetch(`${origin}/healthz`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.service, 'choppyremote');
  });

  test('serves the frontend with security headers', async () => {
    const response = await fetch(`${origin}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
    // Nothing may load in a frame; default-src 'none' covers frames too.
    assert.doesNotMatch(response.headers.get('content-security-policy'), /frame-src/);
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.equal(response.headers.get('cache-control'), 'no-cache');
    assert.match(await response.text(), /<title>ChoppyMini desktop<\/title>/);
    const asset = await fetch(`${origin}/assets/app.js`);
    assert.match(asset.headers.get('cache-control'), /immutable/);
  });

  test('unknown paths and traversal attempts are 404', async () => {
    for (const path of ['/nope', '/assets/../../etc/passwd', '/%2e%2e/%2e%2e/etc/passwd']) {
      const response = await fetch(`${origin}${path}`);
      assert.equal(response.status, 404, path);
    }
  });

  test('refuses methods other than GET and HEAD', async () => {
    const response = await fetch(`${origin}/api/status`, { method: 'POST' });
    assert.equal(response.status, 405);
  });

  test('status reports the VNC server and that it wants a password', async () => {
    const status = await (await fetch(`${origin}/api/status`)).json();
    assert.deepEqual(status.vnc, { available: true, passwordRequired: true });
    assert.deepEqual(status.identity, { login: 'dev@example.test', node: 'devbox' });
  });

  test('only a configured peer page may read the status, and it needs no identity bypass', async () => {
    const peer = 'http://127.0.0.1:1';
    const plain = await fetch(`${origin}/api/status`, { headers: { origin: 'https://evil.example' } });
    assert.equal(plain.headers.get('access-control-allow-origin'), null);
    assert.equal(plain.headers.get('vary'), 'Origin');
    const fromPeer = await fetch(`${origin}/api/status`, { headers: { origin: peer } });
    assert.equal(fromPeer.headers.get('access-control-allow-origin'), peer);
    assert.equal(fromPeer.headers.get('access-control-allow-credentials'), null);
    assert.match(fromPeer.headers.get('content-security-policy'), new RegExp(`connect-src [^;]*${peer}`));
    const page = await fetch(`${origin}/`, { headers: { origin: peer } });
    assert.equal(page.headers.get('access-control-allow-origin'), null, 'the page itself is not shared');
  });

  test('requests for another Host are refused', async () => {
    const port = new URL(origin).port;
    const response = await fetch(`http://localhost:${port}/api/status`);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error, 'wrong-host');
  });

  test('the favicon is served without identity; nothing else is', async () => {
    // Another Host name fails the access check, like a caller without identity.
    const port = new URL(origin).port;
    const icon = await fetch(`http://localhost:${port}/favicon.svg`);
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get('content-type'), 'image/svg+xml');
    for (const path of ['/', '/index.html', '/assets/app.js', '/api/status']) {
      assert.equal((await fetch(`http://localhost:${port}${path}`)).status, 403, path);
    }
  });

  test('a WebSocket from another origin is refused before the upgrade', async () => {
    const webSocket = new WebSocket(webSocketUrl(), { origin: 'https://evil.example' });
    const error = await new Promise((resolve) => webSocket.on('error', resolve));
    assert.match(error.message, /403/);
    assert.equal(fakeVnc.connections.size, 0);
  });

  test('a WebSocket from the page origin reaches the VNC server', async () => {
    const webSocket = new WebSocket(webSocketUrl(), { origin });
    const banner = await new Promise((resolve) => webSocket.once('message', resolve));
    assert.equal(banner.toString('latin1'), 'RFB 003.008\n');
    assert.equal(gateway.activeSessions(), 1);
    const closed = closeOf(webSocket);
    webSocket.close();
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(gateway.activeSessions(), 0, 'the session slot is released');
    assert.equal(fakeVnc.connections.size, 0, 'the VNC connection is closed with the browser');
  });

  test('text frames are rejected', async () => {
    const webSocket = new WebSocket(webSocketUrl(), { origin });
    await new Promise((resolve) => webSocket.once('message', resolve));
    const closed = closeOf(webSocket);
    webSocket.send('hello');
    assert.equal((await closed).code, 1003);
  });

  test('the session limit and the rate limit use distinct close codes', async () => {
    const first = new WebSocket(webSocketUrl(), { origin });
    const second = new WebSocket(webSocketUrl(), { origin });
    await Promise.all([first, second].map((ws) => new Promise((resolve) => ws.once('message', resolve))));
    const third = new WebSocket(webSocketUrl(), { origin });
    assert.equal((await closeOf(third)).code, 4409);
    for (const webSocket of [first, second]) {
      const closed = closeOf(webSocket);
      webSocket.close();
      await closed;
    }
    // Attempts so far in this suite: 2 + 3 = 5 of 6 allowed per minute.
    const sixth = new WebSocket(webSocketUrl(), { origin });
    await new Promise((resolve) => sixth.once('message', resolve));
    sixth.close();
    const seventh = new WebSocket(webSocketUrl(), { origin });
    const refusal = await closeOf(seventh);
    assert.equal(refusal.code, 4429);
    assert.match(refusal.reason, /^retry-after=\d+$/);
  });

  test('a stopped VNC server is reported, not hidden', async () => {
    await fakeVnc.stop();
    await new Promise((resolve) => setTimeout(resolve, 2100)); // let the probe cache expire
    const status = await (await fetch(`${origin}/api/status`)).json();
    assert.equal(status.vnc.available, false);
    assert.equal(status.vnc.reason, 'not-running');
  });
});
