// Starts the real gateway against the fake VNC server on localhost, for the
// dev preview and the browser tests. Uses the localhost-only test identity.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateConfig } from '../../gateway/config.mjs';
import { createGateway } from '../../gateway/server.mjs';
import { FakeRfbServer } from './fake-rfb.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Password of the fake server. It protects nothing: the fake only exists
// inside tests and the local preview.
export const TEST_PASSWORD = 'testpass';

// installation: extra configuration, such as another machine and engine.
// local: the gateway's local access (no Tailscale) instead of the test identity.
export async function startStack({ port = 0, resizable = false, width = 1280, height = 800, connectRate, log, installation = {}, local = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'cmr-stack-'));
  const fakeVnc = new FakeRfbServer({
    socketPath: join(directory, 'vnc.sock'),
    password: TEST_PASSWORD,
    resizable,
    width,
    height,
  });
  await fakeVnc.start();

  function configFor(listenPort) {
    return validateConfig({
      listen: { host: '127.0.0.1', port: listenPort },
      publicOrigin: `http://localhost:${listenPort}`,
      vncSocket: fakeVnc.socketPath,
      ...(local
        ? { access: 'local' }
        : {
            allowedLogins: ['dev@example.test'],
            allowedNodes: ['devbox'],
            devIdentity: { login: 'dev@example.test', node: 'devbox' },
          }),
      connectRate: connectRate ?? { max: 500, windowSeconds: 60 },
      ...installation,
    });
  }

  const options = { publicDirectory: join(root, 'dist', 'public'), version: 'test', log: log ?? (() => {}) };
  let listenPort = port;
  if (listenPort === 0) {
    // The origin must contain the real port, so find a free one first.
    const finder = createGateway({ config: configFor(0), ...options });
    listenPort = (await finder.listen()).port;
    await finder.close();
  }
  let gateway = createGateway({ config: configFor(listenPort), ...options });
  await gateway.listen();

  return {
    origin: `http://localhost:${listenPort}`,
    fakeVnc,
    get gateway() {
      return gateway;
    },
    async stopGateway() {
      await gateway.close();
    },
    async startGateway() {
      gateway = createGateway({ config: configFor(listenPort), ...options });
      await gateway.listen();
    },
    async stop() {
      await gateway.close();
      await fakeVnc.stop();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
