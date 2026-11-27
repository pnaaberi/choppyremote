// Broadcast relay checks: configuration safety, who may join, what a viewer
// may send, the owner's controls, Funnel on only while live, and the
// gateway's owner-only /broadcast bridge.

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import WebSocket from 'ws';

import { validateConfig } from '../../gateway/config.mjs';
import { createGateway } from '../../gateway/server.mjs';
import { ConfigError, validateStreamConfig } from '../../stream/config.mjs';
import { cleanName, cleanNotice, createStreamServer, VIEWER_CLOSE } from '../../stream/server.mjs';

const BASE = {
  listen: { host: '127.0.0.1', port: 3591 },
  publicOrigin: 'https://pc.example.ts.net:10000',
  ownerSocket: '/run/user/1000/choppyremote/broadcast.sock',
  funnel: { port: 10000 },
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('relay configuration', () => {
  test('accepts the production shape', () => {
    const config = validateStreamConfig(BASE);
    assert.equal(config.funnel.port, 10000);
    assert.equal(config.maxViewers, 5);
    assert.ok(config.iceServers.length > 0);
  });

  test('never binds a routable address', () => {
    for (const host of ['0.0.0.0', '::', '100.64.0.5']) {
      assert.throws(() => validateStreamConfig({ ...BASE, listen: { host, port: 3591 } }), ConfigError);
    }
  });

  test('Funnel only on its own ports, matching the public origin', () => {
    assert.throws(() => validateStreamConfig({ ...BASE, funnel: { port: 3590 } }), ConfigError);
    assert.throws(() => validateStreamConfig({ ...BASE, funnel: { port: 8443 } }), ConfigError);
    assert.throws(() => validateStreamConfig({ ...BASE, publicOrigin: 'http://localhost:10000' }), ConfigError);
  });

  test('refuses plain http on a real host, relative sockets and silly viewer limits', () => {
    assert.throws(() => validateStreamConfig({ ...BASE, publicOrigin: 'http://pc.example.ts.net:10000', funnel: undefined }), ConfigError);
    assert.throws(() => validateStreamConfig({ ...BASE, ownerSocket: 'broadcast.sock' }), ConfigError);
    assert.throws(() => validateStreamConfig({ ...BASE, maxViewers: 0 }), ConfigError);
    assert.throws(() => validateStreamConfig({ ...BASE, maxViewers: 100 }), ConfigError);
    assert.throws(() => validateStreamConfig({ ...BASE, iceServers: [{ urls: 'http://evil.example' }] }), ConfigError);
  });

  test('gateway broadcast socket must be absolute and not the VNC socket', () => {
    const gateway = {
      listen: { host: '127.0.0.1', port: 3590 },
      publicOrigin: 'https://pc.example.ts.net:3590',
      vncSocket: '/run/user/1000/choppyremote/vnc.sock',
      allowedLogins: ['owner@example.com'],
      allowedNodes: ['laptop'],
    };
    assert.equal(validateConfig(gateway).broadcast, null);
    assert.equal(validateConfig({ ...gateway, broadcast: { socket: BASE.ownerSocket } }).broadcast.socket, BASE.ownerSocket);
    assert.throws(() => validateConfig({ ...gateway, broadcast: { socket: 'relative.sock' } }));
    assert.throws(() => validateConfig({ ...gateway, broadcast: { socket: gateway.vncSocket } }));
  });

  test('the public side can be a unix socket, never the owner socket', () => {
    const config = validateStreamConfig({ ...BASE, listen: { socket: '/run/user/1000/choppyremote-broadcast/public.sock' } });
    assert.equal(config.listen.socket, '/run/user/1000/choppyremote-broadcast/public.sock');
    assert.equal(config.shareHostCandidates, false);
    assert.throws(() => validateStreamConfig({ ...BASE, listen: { socket: 'public.sock' } }), ConfigError);
    assert.throws(() => validateStreamConfig({ ...BASE, listen: { socket: BASE.ownerSocket } }), ConfigError);
  });

  test('viewer names are short plain text', () => {
    assert.equal(cleanName('  Ann\u0000‮  Smith\n', 'x'), 'Ann Smith');
    assert.equal(cleanName('a'.repeat(100), 'x').length, 40);
    assert.equal(cleanName('', 'Viewer 1'), 'Viewer 1');
    assert.equal(cleanName(42, 'Viewer 1'), 'Viewer 1');
  });
});

// A collector for one socket's JSON messages and close.
function watch(webSocket) {
  const messages = [];
  const waiters = [];
  const closed = new Promise((resolve) => {
    webSocket.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  webSocket.on('error', () => {});
  webSocket.on('message', (data) => {
    const message = JSON.parse(data.toString());
    messages.push(message);
    for (const waiter of [...waiters]) {
      if (waiter.match(message)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(message);
      }
    }
  });
  return {
    messages,
    closed,
    next(match, timeoutMs = 3000) {
      const found = messages.find(match);
      if (found) {
        messages.splice(messages.indexOf(found), 1);
        return Promise.resolve(found);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for a message')), timeoutMs);
        waiters.push({ match, resolve: (message) => (clearTimeout(timer), messages.splice(messages.indexOf(message), 1), resolve(message)) });
      });
    },
    open: new Promise((resolve) => webSocket.on('open', resolve)),
    send: (message) => webSocket.send(JSON.stringify(message)),
    socket: webSocket,
  };
}

describe('broadcast relay', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cmr-stream-'));
  const publicDirectory = join(directory, 'public');
  const ownerSocket = join(directory, 'broadcast.sock');
  const publicOrigin = 'https://pc.example.ts.net:10000';
  const commands = [];
  let relay;
  let port;
  let owner;

  function viewer(origin = publicOrigin) {
    return watch(new WebSocket(`ws://127.0.0.1:${port}/live`, { origin }));
  }

  async function connectOwner() {
    const client = watch(new WebSocket(`ws+unix://${ownerSocket}:/owner`));
    await client.open;
    await client.next((message) => message.type === 'state');
    return client;
  }

  function secretOf(state) {
    return new URL(state.link).hash.slice(1);
  }

  async function startLive() {
    owner.send({ type: 'start' });
    return owner.next((message) => message.type === 'state' && message.live);
  }

  async function joinedViewer(name = 'Ann') {
    owner.send({ type: 'admit', open: true });
    const state = await owner.next((message) => message.type === 'state');
    const client = viewer();
    await client.open;
    client.send({ type: 'join', token: secretOf(state), name });
    await client.next((message) => message.type === 'joined');
    const joined = await owner.next((message) => message.type === 'viewer-joined');
    return { client, id: joined.viewer };
  }

  before(async () => {
    mkdirSync(join(publicDirectory, 'assets'), { recursive: true });
    writeFileSync(join(publicDirectory, 'index.html'), '<!doctype html><title>Live screen</title>');
    writeFileSync(join(publicDirectory, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    relay = createStreamServer({
      config: validateStreamConfig({
        listen: { host: '127.0.0.1', port: 0 },
        publicOrigin,
        ownerSocket,
        funnel: { port: 10000 },
        maxViewers: 2,
        iceServers: [],
      }),
      publicDirectory,
      version: 'test',
      log: () => {},
      runCommand: async (command, args) => {
        commands.push(args.join(' '));
        return { ok: true, output: '' };
      },
    });
    ({ port } = await relay.listen());
  });

  beforeEach(async () => {
    owner?.socket.close();
    await sleep(30);
    owner = await connectOwner();
    commands.length = 0;
  });

  after(async () => {
    owner?.socket.close();
    await relay.close();
    rmSync(directory, { recursive: true, force: true });
  });

  test('the watch page is static and locked down; nothing else exists', async () => {
    const page = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(page.status, 200);
    const csp = page.headers.get('content-security-policy');
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(page.headers.get('permissions-policy'), /microphone=\(\)/);
    assert.equal((await fetch(`http://127.0.0.1:${port}/ws`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/status`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/`, { method: 'POST' })).status, 405);
  });

  test('a socket from another origin, or to another path, is refused before the upgrade', async () => {
    const wrong = viewer('https://evil.example');
    assert.equal((await wrong.closed).code, 1006);
    const other = watch(new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: publicOrigin }));
    assert.equal((await other.closed).code, 1006);
  });

  test('nobody joins while not live, or with a wrong link', async () => {
    owner.send({ type: 'admit', open: true });
    const secret = secretOf(await owner.next((message) => message.type === 'state'));
    const early = viewer();
    await early.open;
    early.send({ type: 'join', token: secret });
    assert.equal((await early.closed).code, VIEWER_CLOSE.notLive);

    await startLive();
    const wrong = viewer();
    await wrong.open;
    wrong.send({ type: 'join', token: 'A'.repeat(24) });
    assert.equal((await wrong.closed).code, VIEWER_CLOSE.badLink);
  });

  test('Funnel goes on when the broadcast starts and off when it stops', async () => {
    await startLive();
    await sleep(20);
    assert.deepEqual(commands, ['funnel --bg --yes --https=10000 http://127.0.0.1:0']);
    owner.send({ type: 'stop' });
    await owner.next((message) => message.type === 'state' && !message.live);
    await sleep(20);
    assert.equal(commands.at(-1), 'funnel --https=10000 off');
  });

  test('signalling passes between owner and viewer, tagged by viewer', async () => {
    await startLive();
    const { client, id } = await joinedViewer('  Bea  ');
    const state = await owner.next((message) => message.type === 'state' && message.viewers.length === 1);
    assert.equal(state.viewers[0].name, 'Bea');

    owner.send({ type: 'offer', viewer: id, sdp: 'v=0 offer' });
    assert.equal((await client.next((message) => message.type === 'offer')).sdp, 'v=0 offer');
    client.send({ type: 'answer', sdp: 'v=0 answer' });
    const answer = await owner.next((message) => message.type === 'answer');
    assert.deepEqual(answer, { type: 'answer', viewer: id, sdp: 'v=0 answer' });
    client.send({ type: 'ice', candidate: { candidate: 'candidate:1 1 udp 1 192.0.2.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 } });
    assert.equal((await owner.next((message) => message.type === 'ice')).viewer, id);
    client.socket.close();
    await client.closed;
  });

  test('a viewer that sends anything else is disconnected', async () => {
    await startLive();
    for (const bad of [{ type: 'kick', viewer: 'v1' }, { type: 'start' }, { type: 'answer', sdp: 'x'.repeat(70_000) }, { type: 'ice', candidate: { candidate: 'x', extra: 1 } }]) {
      const { client } = await joinedViewer();
      client.send(bad);
      assert.equal((await client.closed).code, bad.sdp ? 1009 : VIEWER_CLOSE.protocol, JSON.stringify(bad).slice(0, 40));
    }
    const binary = viewer();
    await binary.open;
    binary.socket.send(Buffer.from([1, 2, 3]));
    assert.equal((await binary.closed).code, VIEWER_CLOSE.protocol);
  });

  test('the owner removes a viewer, closes the door, and the limit holds', async () => {
    await startLive();
    const first = await joinedViewer('One');
    owner.send({ type: 'kick', viewer: first.id });
    assert.equal((await first.client.closed).code, VIEWER_CLOSE.removed);

    const a = await joinedViewer('A');
    const b = await joinedViewer('B');
    const state = await owner.next((message) => message.type === 'state' && message.viewers.length === 2);
    const third = viewer();
    await third.open;
    third.send({ type: 'join', token: secretOf(state) });
    assert.equal((await third.closed).code, VIEWER_CLOSE.full);

    owner.send({ type: 'kick', viewer: b.id });
    await b.client.closed;
    owner.send({ type: 'admit', open: false });
    const closedState = await owner.next((message) => message.type === 'state' && message.open === false);
    const late = viewer();
    await late.open;
    late.send({ type: 'join', token: secretOf(closedState) });
    assert.equal((await late.closed).code, VIEWER_CLOSE.closedToNew);
    assert.equal(a.client.socket.readyState, WebSocket.OPEN, 'people already watching stay');
  });

  test('pause and the message reach viewers, late joiners too, and end with the broadcast', async () => {
    await startLive();
    const first = await joinedViewer('First');
    owner.send({ type: 'pause', paused: true });
    const pausedStatus = await first.client.next((message) => message.type === 'status');
    assert.equal(pausedStatus.paused, true);
    assert.equal(pausedStatus.notice, '');
    owner.send({ type: 'notice', text: '  Back in\n5 minutes \u0000' + 'x'.repeat(300) });
    const status = await first.client.next((message) => message.type === 'status');
    assert.equal(status.paused, true);
    assert.ok(status.notice.startsWith('Back in 5 minutes'));
    assert.equal(status.notice.length, 200);

    owner.send({ type: 'admit', open: true });
    const state = await owner.next((message) => message.type === 'state' && message.paused);
    const late = viewer();
    await late.open;
    late.send({ type: 'join', token: secretOf(state) });
    const joined = await late.next((message) => message.type === 'joined');
    assert.equal(joined.paused, true, 'a late joiner learns the screen is paused');
    assert.equal(joined.notice, status.notice);

    owner.send({ type: 'stop' });
    const after = await owner.next((message) => message.type === 'state' && !message.live);
    assert.equal(after.paused, false);
    assert.equal(after.notice, '');
  });

  test('viewers cannot pause or post messages', async () => {
    await startLive();
    for (const bad of [{ type: 'pause', paused: true }, { type: 'notice', text: 'hi' }]) {
      const { client } = await joinedViewer();
      client.send(bad);
      assert.equal((await client.closed).code, VIEWER_CLOSE.protocol);
    }
    assert.equal(cleanNotice(42), '');
  });

  test('a new link removes everyone and the old link stops working', async () => {
    const before = await startLive();
    const { client } = await joinedViewer();
    owner.send({ type: 'new-link' });
    assert.equal((await client.closed).code, VIEWER_CLOSE.badLink);
    const after = await owner.next((message) => message.type === 'state' && message.link !== before.link);
    assert.notEqual(secretOf(after), secretOf(before));
    const old = viewer();
    await old.open;
    old.send({ type: 'join', token: secretOf(before) });
    assert.equal((await old.closed).code, VIEWER_CLOSE.badLink);
  });

  test('the broadcast ends when the owner page goes away', async () => {
    await startLive();
    const { client } = await joinedViewer();
    commands.length = 0;
    owner.socket.close();
    assert.equal((await client.closed).code, VIEWER_CLOSE.ended);
    await sleep(20);
    assert.equal(commands.at(-1), 'funnel --https=10000 off');
    owner = null;
  });

  test('a second owner page takes over and the first is told', async () => {
    await startLive();
    const { client } = await joinedViewer();
    const second = await connectOwner();
    assert.equal((await owner.closed).code, 4409);
    assert.equal((await client.closed).code, VIEWER_CLOSE.ended);
    owner = second;
  });
});

describe('gateway /broadcast bridge', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cmr-bridge-'));
  const publicDirectory = join(directory, 'public');
  const relayPublic = join(directory, 'relay-public');
  const ownerSocket = join(directory, 'broadcast.sock');
  let relay;
  let withBroadcast;
  let without;

  async function gatewayFor(extra) {
    const make = (port) =>
      createGateway({
        config: validateConfig({
          listen: { host: '127.0.0.1', port },
          publicOrigin: `http://127.0.0.1:${port}`,
          vncSocket: join(directory, 'vnc.sock'),
          allowedLogins: ['dev@example.test'],
          allowedNodes: ['devbox'],
          devIdentity: { login: 'dev@example.test', node: 'devbox' },
          ...extra,
        }),
        publicDirectory,
        version: 'test',
        log: () => {},
      });
    const probe = make(0);
    const { port } = await probe.listen();
    await probe.close();
    const gateway = make(port);
    await gateway.listen();
    return { gateway, origin: `http://127.0.0.1:${port}` };
  }

  before(async () => {
    for (const folder of [publicDirectory, relayPublic]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(publicDirectory, 'index.html'), '<!doctype html><meta name="cmr-settings" content="">');
    writeFileSync(join(relayPublic, 'index.html'), '<!doctype html>');
    relay = createStreamServer({
      config: validateStreamConfig({ listen: { host: '127.0.0.1', port: 0 }, publicOrigin: 'http://localhost:1', ownerSocket, iceServers: [] }),
      publicDirectory: relayPublic,
      version: 'test',
      log: () => {},
    });
    await relay.listen();
    withBroadcast = await gatewayFor({ broadcast: { socket: ownerSocket } });
    without = await gatewayFor({});
  });

  after(async () => {
    await withBroadcast.gateway.close();
    await without.gateway.close();
    await relay.close();
    rmSync(directory, { recursive: true, force: true });
  });

  test('the page learns whether Broadcast exists', async () => {
    const page = await (await fetch(`${withBroadcast.origin}/`)).text();
    assert.match(page, /&quot;broadcast&quot;:true/);
    const plain = await (await fetch(`${without.origin}/`)).text();
    assert.match(plain, /&quot;broadcast&quot;:false/);
  });

  test('the owner page reaches the relay through the gateway', async () => {
    const page = watch(new WebSocket(`${withBroadcast.origin.replace('http', 'ws')}/broadcast`, { origin: withBroadcast.origin }));
    const state = await page.next((message) => message.type === 'state');
    assert.equal(state.live, false);
    page.send({ type: 'start' });
    assert.equal((await page.next((message) => message.type === 'state' && message.live)).live, true);
    page.socket.close();
    await page.closed;
    await sleep(30);
    assert.equal(relay.hub.live, false, 'closing the owner page ends the broadcast');
  });

  test('another origin, or a gateway without Broadcast, gets no bridge', async () => {
    const wrong = watch(new WebSocket(`${withBroadcast.origin.replace('http', 'ws')}/broadcast`, { origin: 'https://evil.example' }));
    assert.equal((await wrong.closed).code, 1006);
    const none = watch(new WebSocket(`${without.origin.replace('http', 'ws')}/broadcast`, { origin: without.origin }));
    assert.equal((await none.closed).code, 1006);
  });

  test("another listed computer's page may use this Broadcast; an unlisted one may not", async () => {
    const peer = 'https://mini.example.ts.net:3590';
    const host = await gatewayFor({ broadcast: { socket: ownerSocket } });
    await host.gateway.close();
    const port = new URL(host.origin).port;
    const self = { name: 'ChoppyMini', origin: host.origin, node: 'pc' };
    const listed = createGateway({
      config: validateConfig({
        listen: { host: '127.0.0.1', port: Number(port) },
        publicOrigin: host.origin,
        vncSocket: join(directory, 'vnc.sock'),
        allowedLogins: ['dev@example.test'],
        allowedNodes: ['devbox'],
        devIdentity: { login: 'dev@example.test', node: 'devbox' },
        broadcast: { socket: ownerSocket },
        computers: [self, { name: 'Mini', origin: peer, node: 'mini' }],
      }),
      publicDirectory,
      version: 'test',
      log: () => {},
    });
    await listed.listen();
    try {
      const url = `${host.origin.replace('http', 'ws')}/broadcast`;
      const fromPeer = watch(new WebSocket(url, { origin: peer }));
      assert.equal((await fromPeer.next((message) => message.type === 'state')).type, 'state');
      fromPeer.socket.close();
      await fromPeer.closed;
      const stranger = watch(new WebSocket(url, { origin: 'https://other.example.ts.net:3590' }));
      assert.equal((await stranger.closed).code, 1006);
      const desktop = watch(new WebSocket(`${host.origin.replace('http', 'ws')}/ws`, { origin: peer }));
      assert.equal((await desktop.closed).code, 1006, 'the desktop socket still takes only its own page');
    } finally {
      await listed.close();
    }
  });

  test('a page learns which other computer runs Broadcast for it', () => {
    const raw = {
      listen: { host: '127.0.0.1', port: 3590 },
      publicOrigin: 'https://mini.example.ts.net:3590',
      vncSocket: '/run/user/1000/choppyremote/vnc.sock',
      allowedLogins: ['owner@example.com'],
      allowedNodes: ['laptop'],
      computers: [
        { name: 'ChoppyMini', origin: 'https://mini.example.ts.net:3590', node: 'mini' },
        { name: 'ChoppyPC', origin: 'https://pc.example.ts.net:3590', node: 'pc', broadcast: true },
      ],
    };
    assert.deepEqual(validateConfig(raw).computers.map((computer) => computer.broadcast), [false, true]);
    const wrong = structuredClone(raw);
    wrong.computers[1].broadcast = 'yes';
    assert.throws(() => validateConfig(wrong), /broadcast must be true or false/);
  });

  test('a stopped relay is reported with its own close code', async () => {
    const down = await gatewayFor({ broadcast: { socket: join(directory, 'missing.sock') } });
    const page = watch(new WebSocket(`${down.origin.replace('http', 'ws')}/broadcast`, { origin: down.origin }));
    assert.equal((await page.closed).code, 4503);
    await down.gateway.close();
  });
});

describe('relay on a unix socket', () => {
  test('Funnel is pointed at the socket, and wrong guesses lock nobody out', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cmr-stream-unix-'));
    mkdirSync(join(directory, 'public'));
    writeFileSync(join(directory, 'public', 'index.html'), '<!doctype html>');
    const publicSocket = join(directory, 'public.sock');
    const commands = [];
    const origin = 'https://pc.example.ts.net:10000';
    const relay = createStreamServer({
      config: validateStreamConfig({ listen: { socket: publicSocket }, publicOrigin: origin, ownerSocket: join(directory, 'owner.sock'), funnel: { port: 10000 } }),
      publicDirectory: join(directory, 'public'),
      version: 'test',
      log: () => {},
      runCommand: async (command, args) => (commands.push(args.join(' ')), { ok: true, output: '' }),
    });
    await relay.listen();
    try {
      const owner = watch(new WebSocket(`ws+unix://${join(directory, 'owner.sock')}:/owner`));
      await owner.next((message) => message.type === 'state');
      owner.send({ type: 'start' });
      const live = await owner.next((message) => message.type === 'state' && message.live);
      await sleep(20);
      assert.ok(commands.includes(`funnel --bg --yes --https=10000 unix:${publicSocket}`));

      // Wrong guesses are refused one by one and lock nobody else out.
      for (let i = 0; i < 40; i += 1) {
        const guess = watch(new WebSocket(`ws+unix://${publicSocket}:/live`, { origin }));
        await guess.open;
        guess.send({ type: 'join', token: `wrong-guess-${i}-xxxxxxxxxxxx` });
        assert.equal((await guess.closed).code, VIEWER_CLOSE.badLink);
      }
      const right = watch(new WebSocket(`ws+unix://${publicSocket}:/live`, { origin }));
      await right.open;
      right.send({ type: 'join', token: new URL(live.link).hash.slice(1) });
      assert.equal((await right.next((message) => message.type === 'joined')).type, 'joined');
      right.socket.close();
      owner.socket.close();
    } finally {
      await relay.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('Funnel switch', () => {
  test('"off" for a port with no route counts as off, and real failures are retried', async () => {
    const { createFunnel } = await import('../../stream/funnel.mjs');
    const answers = [
      { ok: false, output: 'error: failed to remove web serve: handler does not exist' },
      { ok: false, output: 'tailscaled is restarting' },
    ];
    const funnel = createFunnel({ funnel: { port: 10000 }, target: 'unix:/x', log: () => {}, runCommand: async () => answers.shift() });
    await funnel.off();
    assert.equal(funnel.status().state, 'off');
    await funnel.off();
    assert.equal(funnel.status().state, 'error', 'a real failure is shown to the owner');
    funnel.close();
  });
});

describe('cursors and ink', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cmr-ink-'));
  const origin = 'https://pc.example.ts.net:10000';
  const sockets = {
    owner: join(directory, 'owner.sock'),
    public: join(directory, 'public.sock'),
    overlay: join(directory, 'overlay.sock'),
  };
  let relay;
  let owner;

  function overlayClient() {
    const socket = net.connect(sockets.overlay);
    const lines = [];
    const waiters = [];
    let buffered = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffered += chunk;
      let index;
      while ((index = buffered.indexOf('\n')) >= 0) {
        const message = JSON.parse(buffered.slice(0, index));
        buffered = buffered.slice(index + 1);
        lines.push(message);
        for (const waiter of [...waiters]) if (waiter.match(message)) (waiters.splice(waiters.indexOf(waiter), 1), waiter.resolve(message));
      }
    });
    return {
      socket,
      next: (match) => {
        const found = lines.find(match);
        if (found) return Promise.resolve(found);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('overlay timed out')), 3000);
          waiters.push({ match, resolve: (message) => (clearTimeout(timer), resolve(message)) });
        });
      },
      say: (message) => socket.write(`${JSON.stringify(message)}\n`),
    };
  }

  async function joinViewer(name) {
    owner.send({ type: 'admit', open: true });
    const state = await owner.next((message) => message.type === 'state');
    const client = watch(new WebSocket(`ws+unix://${sockets.public}:/live`, { origin }));
    await client.open;
    client.send({ type: 'join', token: new URL(state.link).hash.slice(1), name });
    const joined = await client.next((message) => message.type === 'joined');
    return { client, joined };
  }

  before(async () => {
    mkdirSync(join(directory, 'public'));
    writeFileSync(join(directory, 'public', 'index.html'), '<!doctype html>');
    relay = createStreamServer({
      config: validateStreamConfig({ listen: { socket: sockets.public }, publicOrigin: origin, ownerSocket: sockets.owner, overlaySocket: sockets.overlay }),
      publicDirectory: join(directory, 'public'),
      version: 'test',
      log: () => {},
    });
    await relay.listen();
    owner = watch(new WebSocket(`ws+unix://${sockets.owner}:/owner`));
    await owner.next((message) => message.type === 'state');
    owner.send({ type: 'start' });
    await owner.next((message) => message.type === 'state' && message.live);
  });

  after(async () => {
    owner.socket.close();
    await relay.close();
    rmSync(directory, { recursive: true, force: true });
  });

  test('a cursor and ink reach the overlay and the other viewers, with name and colour', async () => {
    const overlay = overlayClient();
    owner.send({ type: 'surface', width: 1920, height: 1080, displaySurface: 'monitor' });
    assert.deepEqual((await overlay.next((m) => m.type === 'surface' && m.surface)).surface, { width: 1920, height: 1080, displaySurface: 'monitor' });

    const ann = await joinViewer('Ann');
    const bob = await joinViewer('Bob');
    assert.notEqual(ann.joined.colour, bob.joined.colour);
    assert.equal(ann.joined.interactive, true);

    ann.client.send({ type: 'pointer', x: 0.25, y: 0.5 });
    const seen = await bob.client.next((m) => m.type === 'pointer');
    assert.deepEqual({ name: seen.name, x: seen.x, y: seen.y, colour: seen.colour }, { name: 'Ann', x: 0.25, y: 0.5, colour: ann.joined.colour });
    assert.equal((await overlay.next((m) => m.type === 'pointer')).x, 0.25);

    ann.client.send({ type: 'ink', stroke: 1, points: [[0.1, 0.1], [0.2, 0.25]], end: true });
    const ink = await overlay.next((m) => m.type === 'ink');
    assert.deepEqual(ink.points, [[0.1, 0.1], [0.2, 0.25]]);
    assert.equal(ink.end, true);
    assert.equal((await bob.client.next((m) => m.type === 'ink')).stroke, 1);

    // The overlay found the screen: viewers are told the cursors are in the picture.
    overlay.say({ type: 'showing', on: true });
    assert.equal((await bob.client.next((m) => m.type === 'status' && m.overlay)).overlay, true);
    overlay.socket.destroy();
    assert.equal((await bob.client.next((m) => m.type === 'status' && m.overlay === false)).overlay, false);

    ann.client.socket.close();
    assert.equal((await bob.client.next((m) => m.type === 'gone')).viewer, ann.joined.viewer);
    bob.client.socket.close();
  });

  test('bad cursors or ink end the connection; a flood is dropped, not punished', async () => {
    for (const bad of [
      { type: 'pointer', x: 2, y: 0 },
      { type: 'pointer', x: 'a', y: 0 },
      { type: 'ink', stroke: 1, points: Array.from({ length: 65 }, () => [0, 0]) },
      { type: 'ink', stroke: -1, points: [[0, 0]] },
      { type: 'ink', stroke: 1, points: [[0, 0, 0]] },
    ]) {
      const { client } = await joinViewer('Bad');
      client.send(bad);
      assert.equal((await client.closed).code, VIEWER_CLOSE.protocol, JSON.stringify(bad).slice(0, 50));
    }
    const { client } = await joinViewer('Fast');
    const watcher = await joinViewer('Watcher');
    for (let i = 0; i < 400; i += 1) client.send({ type: 'pointer', x: 0.5, y: i / 400 });
    await sleep(300);
    const received = watcher.client.messages.filter((m) => m.type === 'pointer').length;
    assert.ok(received > 50 && received < 400, `some pointers dropped (${received})`);
    assert.equal(client.socket.readyState, WebSocket.OPEN, 'the fast viewer stays');
    client.socket.close();
    watcher.client.socket.close();
  });

  test('ink stays within limits: open strokes, points per stroke, message size', async () => {
    const { client } = await joinViewer('Busy');
    const watcher = await joinViewer('Watcher');
    const inkSeen = (stroke) => watcher.client.messages.filter((m) => m.type === 'ink' && m.stroke === stroke).length;
    // Five open strokes: the fifth is dropped.
    for (let stroke = 10; stroke < 15; stroke += 1) client.send({ type: 'ink', stroke, points: [[0.5, 0.5]] });
    await sleep(200);
    assert.equal(inkSeen(13), 1);
    assert.equal(inkSeen(14), 0, 'a fifth open stroke is dropped');
    // A stroke past 2,000 points stops being passed on.
    for (let i = 0; i < 40; i += 1) {
      client.send({ type: 'ink', stroke: 10, points: Array.from({ length: 64 }, () => [0.1, 0.1]) });
      await sleep(18);
    }
    await sleep(200);
    assert.ok(inkSeen(10) <= 33, `stroke 10 was cut off (${inkSeen(10)} pieces passed)`);
    // An oversized message ends the connection.
    client.socket.send(JSON.stringify({ type: 'pointer', x: 0.5, y: 0.5, pad: 'x'.repeat(5000) }));
    assert.equal((await client.closed).code, VIEWER_CLOSE.protocol);
    watcher.client.socket.close();
  });

  test('the owner can stop viewers pointing and drawing', async () => {
    const ann = await joinViewer('Ann');
    const bob = await joinViewer('Bob');
    owner.send({ type: 'interact', on: false });
    assert.equal((await bob.client.next((m) => m.type === 'status' && m.interactive === false)).interactive, false);
    ann.client.send({ type: 'pointer', x: 0.5, y: 0.5 });
    await sleep(150);
    assert.equal(bob.client.messages.filter((m) => m.type === 'pointer').length, 0);
    owner.send({ type: 'interact', on: true });
    await bob.client.next((m) => m.type === 'status' && m.interactive === true);
    ann.client.socket.close();
    bob.client.socket.close();
  });
});
