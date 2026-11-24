// Local access: the gateway without Tailscale. The page is opened on the
// computer itself or through an SSH tunnel to its loopback port. These tests
// hold the limits that keep that mode from being published by mistake.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

import { createAccess } from '../../gateway/access.mjs';
import { ConfigError, validateConfig } from '../../gateway/config.mjs';
import { createGateway } from '../../gateway/server.mjs';
import { pageSettings } from '../../gateway/static.mjs';
import { FakeRfbServer } from '../support/fake-rfb.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const LOCAL = {
  access: 'local',
  listen: { host: '127.0.0.1', port: 3590 },
  publicOrigin: 'http://localhost:3590',
  vncSocket: '/run/user/1000/choppyremote/vnc.sock',
};

describe('local access: configuration', () => {
  test('needs no Tailscale allowlists and tells the page', () => {
    const config = validateConfig(LOCAL);
    assert.equal(config.access, 'local');
    assert.deepEqual(config.allowedLogins, []);
    assert.deepEqual(config.allowedNodes, []);
    assert.equal(pageSettings(config).access, 'local');
  });

  test('Tailscale access stays the default and still needs its allowlists', () => {
    const { access, ...withoutMode } = LOCAL;
    assert.throws(() => validateConfig({ ...withoutMode, publicOrigin: 'https://mini.example.ts.net:3590' }), ConfigError);
    assert.throws(() => validateConfig(withoutMode), ConfigError);
    assert.throws(() => validateConfig({ ...LOCAL, access: 'open' }), ConfigError);
  });

  test('only a plain-http localhost origin is accepted', () => {
    for (const publicOrigin of [
      'https://mini.example.ts.net:3590',
      'http://mini.example.ts.net:3590',
      'http://192.168.1.20:3590',
      'https://localhost:3590',
    ]) {
      assert.throws(() => validateConfig({ ...LOCAL, publicOrigin }), ConfigError, publicOrigin);
    }
    for (const publicOrigin of ['http://127.0.0.1:3590', 'http://[::1]:3590']) {
      assert.equal(validateConfig({ ...LOCAL, publicOrigin }).access, 'local');
    }
  });

  test('still refuses to bind a routable address', () => {
    for (const host of ['0.0.0.0', '192.168.1.20', '::']) {
      assert.throws(() => validateConfig({ ...LOCAL, listen: { host, port: 3590 } }), ConfigError);
    }
  });

  test('cannot be mixed with Tailscale settings or the test identity', () => {
    const extras = {
      allowedLogins: ['owner@example.com'],
      allowedNodes: ['workstation'],
      computers: [{ name: 'ChoppyMini', origin: 'http://localhost:3590', node: 'mini' }],
      devIdentity: { login: 'dev@example.test', node: 'devbox' },
    };
    for (const [key, value] of Object.entries(extras)) {
      assert.throws(() => validateConfig({ ...LOCAL, [key]: value }), ConfigError, key);
    }
  });
});

describe('local access: decision', () => {
  const access = createAccess({
    config: validateConfig(LOCAL),
    whois: async () => {
      throw new Error('local access must never ask Tailscale');
    },
  });

  function request(headers = {}, remoteAddress = '127.0.0.1') {
    return { headers: { host: 'localhost:3590', origin: 'http://localhost:3590', ...headers }, socket: { remoteAddress } };
  }

  test('allows a direct loopback request for the configured address', async () => {
    for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      const decision = await access.check(request({}, address));
      assert.equal(decision.ok, true, address);
      assert.deepEqual(decision.identity, { login: 'local', node: 'local' });
    }
  });

  test('denies another host name, which is what DNS rebinding would send', async () => {
    for (const host of ['evil.example:3590', '127.0.0.1:3590', 'localhost:8080', 'localhost']) {
      assert.equal((await access.check(request({ host }))).code, 'wrong-host', host);
    }
  });

  test('denies anything a proxy relayed', async () => {
    const relayed = [
      { 'x-forwarded-for': '203.0.113.7' },
      { 'x-forwarded-host': 'desk.example.com' },
      { 'x-forwarded-proto': 'https' },
      { 'x-real-ip': '203.0.113.7' },
      { forwarded: 'for=203.0.113.7' },
      { via: '1.1 proxy' },
      // Tailscale Serve in front of a local-access gateway is refused too.
      { 'tailscale-user-login': 'owner@example.com', 'x-forwarded-for': '100.64.0.10' },
    ];
    for (const headers of relayed) {
      assert.equal((await access.check(request(headers))).code, 'proxied', JSON.stringify(headers));
    }
  });

  test('fails closed when the peer is not loopback or not known', async () => {
    assert.equal((await access.check(request({}, '192.168.1.20'))).code, 'not-loopback');
    assert.equal((await access.check(request({}, null))).code, 'not-loopback');
    assert.equal((await access.check({ headers: { host: 'localhost:3590' } })).code, 'not-loopback');
  });

  test('the WebSocket still needs the exact page origin', () => {
    assert.equal(access.checkOrigin(request()), true);
    assert.equal(access.checkOrigin(request({ origin: 'https://evil.example' })), false);
    assert.equal(access.checkOrigin(request({ origin: 'http://127.0.0.1:3590' })), false);
    assert.equal(access.checkOrigin(request({ origin: undefined })), false);
  });
});

describe('local access: gateway server', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cmr-local-'));
  const publicDirectory = join(directory, 'public');
  const socketPath = join(directory, 'vnc.sock');
  let fakeVnc;
  let gateway;
  let origin;

  function configFor(port) {
    return validateConfig({
      access: 'local',
      listen: { host: '127.0.0.1', port },
      publicOrigin: `http://localhost:${port}`,
      vncSocket: socketPath,
      lockout: { maxFailures: 2, windowSeconds: 900, lockSeconds: 900, maxLockSeconds: 86400 },
    });
  }

  before(async () => {
    mkdirSync(publicDirectory, { recursive: true });
    writeFileSync(
      join(publicDirectory, 'index.html'),
      '<!doctype html><title>{{machine}} desktop</title><meta name="cmr-settings" content="">',
    );
    fakeVnc = new FakeRfbServer({ socketPath, password: 'testpass' });
    await fakeVnc.start();
    const probe = createGateway({ config: configFor(0), publicDirectory, version: 'test' });
    const { port } = await probe.listen();
    await probe.close();
    origin = `http://localhost:${port}`;
    gateway = createGateway({
      config: configFor(port),
      publicDirectory,
      version: 'test',
      log: () => {},
      whois: async () => {
        throw new Error('local access must never ask Tailscale');
      },
    });
    await gateway.listen();
  });

  after(async () => {
    await gateway.close();
    await fakeVnc.stop();
    rmSync(directory, { recursive: true, force: true });
  });

  test('serves the page and the status without any Tailscale header', async () => {
    const page = await fetch(`${origin}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /&quot;access&quot;:&quot;local&quot;/);
    const status = await fetch(`${origin}/api/status`);
    assert.equal(status.status, 200);
    assert.deepEqual((await status.json()).identity, { login: 'local', node: 'local' });
  });

  test('refuses the same port under another name', async () => {
    const port = new URL(origin).port;
    const response = await fetch(`http://127.0.0.1:${port}/api/status`);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error, 'wrong-host');
  });

  test('refuses a relayed request and says why on the page', async () => {
    const api = await fetch(`${origin}/api/status`, { headers: { 'x-forwarded-for': '203.0.113.7' } });
    assert.equal(api.status, 403);
    assert.equal((await api.json()).error, 'proxied');
    const page = await fetch(`${origin}/`, { headers: { 'x-forwarded-for': '203.0.113.7' } });
    assert.equal(page.status, 403);
    const text = await page.text();
    assert.match(text, /SSH tunnel/);
    assert.doesNotMatch(text, /allowedLogins/);
  });

  test('a WebSocket from another site is refused; the page origin reaches the desktop', async () => {
    const hostile = new WebSocket(origin.replace('http', 'ws') + '/ws', { origin: 'https://evil.example' });
    const error = await new Promise((resolve) => hostile.on('error', resolve));
    assert.match(error.message, /403/);
    assert.equal(fakeVnc.connections.size, 0);

    const webSocket = new WebSocket(origin.replace('http', 'ws') + '/ws', { origin });
    const banner = await new Promise((resolve) => webSocket.once('message', resolve));
    assert.equal(banner.toString('latin1'), 'RFB 003.008\n');
    const closed = new Promise((resolve) => webSocket.on('close', resolve));
    webSocket.close();
    await closed;
  });
});

describe('local access: installer configuration', () => {
  const home = mkdtempSync(join(tmpdir(), 'cmr-home-'));
  after(() => rmSync(home, { recursive: true, force: true }));

  test('write_config writes a private file that the gateway accepts, without calling tailscale', () => {
    // PATH has no tailscale: only the tools the function itself needs.
    const script = `
      set -euo pipefail
      tailscale() { echo "tailscale must not be called" >&2; exit 9; }
      . scripts/lib.sh
      write_config "Den PC" x11vnc "" choppyremote-vnc local
      config_access
    `;
    const output = execFileSync('bash', ['-c', script], { cwd: root, env: { ...process.env, HOME: home }, encoding: 'utf8' });
    assert.match(output, /no Tailscale/);
    assert.equal(output.trim().split('\n').at(-1), 'local');

    const path = join(home, '.config', 'choppyremote', 'config.json');
    assert.equal(statSync(path).mode & 0o077, 0, 'the configuration is readable by its owner only');
    const config = validateConfig(JSON.parse(readFileSync(path, 'utf8')));
    assert.equal(config.access, 'local');
    assert.equal(config.publicOrigin, 'http://localhost:3590');
    assert.equal(config.machine.name, 'Den PC');
  });

  test('an installation without the setting counts as Tailscale', () => {
    const output = execFileSync('bash', ['-c', '. scripts/lib.sh; config_access'], {
      cwd: root,
      env: { ...process.env, HOME: mkdtempSync(join(home, 'empty-')) },
      encoding: 'utf8',
    });
    assert.equal(output.trim(), 'tailscale');
  });
});
