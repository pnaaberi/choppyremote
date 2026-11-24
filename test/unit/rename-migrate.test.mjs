// scripts/rename-migrate.sh in a throwaway home folder, with a stand-in
// systemctl that only records what it was asked. Checks that the move to
// the new names keeps every file (passwords included, unread) and that
// --undo puts back exactly what was there.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'rename-migrate.sh');
let home;

function put(path, content = '') {
  mkdirSync(dirname(join(home, path)), { recursive: true });
  writeFileSync(join(home, path), content);
}
const read = (path) => readFileSync(join(home, path), 'utf8');
const exists = (path) => existsSync(join(home, path)) || isLink(path);
function isLink(path) {
  try {
    return lstatSync(join(home, path)).isSymbolicLink();
  } catch {
    return false;
  }
}

function setUp() {
  home = mkdtempSync(join(tmpdir(), 'rename-migrate-'));
  const bin = join(home, 'fake-bin');
  mkdirSync(bin);
  for (const name of ['systemctl', 'pgrep']) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "$HOME/calls.log"\n[ "${name}" = pgrep ] && exit 1\nexit 0\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: '', XDG_DATA_HOME: '' };
}

function run(env, ...args) {
  return execFileSync('bash', [script, ...args], { env, encoding: 'utf8' });
}

afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('rename migration', () => {
  test('ChoppyMini: moves units, folders and config names, and undoes it', () => {
    const env = setUp();
    put('services/web/choppymini-remote/releases/0.9.2+abc/gateway.mjs', 'old');
    symlinkSync('releases/0.9.2+abc', join(home, 'services/web/choppymini-remote/current'));
    put('services/web/choppymini-remote/previous-release', '0.9.1+def\n');
    const config = {
      vncSocket: '/run/user/1000/choppymini-remote/vnc.sock',
      allowedNodes: ['choppypc-1'],
      machine: { gatewayUnit: 'choppymini-remote-gateway', vncUnit: 'choppymini-remote-vnc' },
    };
    put('.config/choppymini-remote/config.json', JSON.stringify(config));
    put('.local/share/choppymini-remote/vnc.passwd', 'secret-bytes');
    put('.config/systemd/user/choppymini-remote-gateway.service', 'old gateway unit');
    put('.config/systemd/user/choppymini-remote-vnc.service', 'old vnc unit');

    run(env, 'choppymini');
    assert.equal(read('.local/share/choppyremote/vnc.passwd'), 'secret-bytes');
    assert.equal(readlinkSync(join(home, 'services/web/choppyremote/current')), 'releases/0.9.2+abc');
    const moved = JSON.parse(read('.config/choppyremote/config.json'));
    assert.equal(moved.vncSocket, '/run/user/1000/choppyremote/vnc.sock');
    assert.deepEqual(moved.machine, { gatewayUnit: 'choppyremote-gateway', vncUnit: 'choppyremote-vnc' });
    assert.deepEqual(moved.allowedNodes, ['choppypc-1']);
    // ChoppyMini's rule for moved services: the old path stays as a symlink.
    assert.equal(readlinkSync(join(home, 'services/web/choppymini-remote')), 'choppyremote');
    for (const old of ['.config/choppymini-remote', '.local/share/choppymini-remote',
      '.config/systemd/user/choppymini-remote-gateway.service', '.config/systemd/user/choppymini-remote-vnc.service']) {
      assert.equal(exists(old), false, `${old} is gone`);
    }
    assert.match(read('calls.log'), /disable --now --quiet choppymini-remote-gateway.service/);

    // Running it again finds nothing to do.
    assert.equal(run(env, 'choppymini'), '');

    // The installer then puts the new release and units in place.
    put('services/web/choppyremote/releases/0.10.0+new/gateway.mjs', 'new');
    symlinkSync('releases/0.10.0+new', join(home, 'services/web/choppyremote/current.tmp'));
    execFileSync('mv', ['-T', join(home, 'services/web/choppyremote/current.tmp'), join(home, 'services/web/choppyremote/current')]);
    put('.config/systemd/user/choppyremote-gateway.service', 'new gateway unit');

    run(env, 'choppymini', '--undo');
    assert.equal(read('.local/share/choppymini-remote/vnc.passwd'), 'secret-bytes');
    assert.deepEqual(JSON.parse(read('.config/choppymini-remote/config.json')), config);
    assert.equal(readlinkSync(join(home, 'services/web/choppymini-remote/current')), 'releases/0.9.2+abc');
    assert.equal(read('services/web/choppymini-remote/previous-release'), '0.9.1+def\n');
    assert.equal(read('.config/systemd/user/choppymini-remote-gateway.service'), 'old gateway unit');
    assert.equal(exists('.config/systemd/user/choppyremote-gateway.service'), false);
    assert.equal(exists('services/web/choppyremote'), false);
    assert.equal(isLink('services/web/choppymini-remote'), false, 'a real folder again');
    assert.match(read('calls.log'), /enable --now choppymini-remote-gateway.service choppymini-remote-vnc.service/);
  });

  test('ChoppyPC: keeps the old krfb build aside and shares the config folder with the launcher', () => {
    const env = setUp();
    put('services/web/choppypc-remote/run-krfb.sh', 'run');
    put('.config/choppypc-remote/config.json', JSON.stringify({
      vncSocket: '/run/user/1000/choppypc-remote/vnc.sock',
      machine: { name: 'ChoppyPC', gatewayUnit: 'choppypc-remote-gateway', vncUnit: 'app-org.kde.krfb@choppypc-remote' },
    }));
    put('.local/share/choppypc-remote/krfb/config/krfbrc', 'obscured');
    put('.local/share/choppypc-remote/krfb-app/bin/krfb', 'binary');
    put('.local/share/choppypc-remote/krfb-src/CMakeLists.txt', 'src');
    put('.config/systemd/user/choppypc-remote-gateway.service', 'gw');
    put('.config/systemd/user/app-org.kde.krfb@choppypc-remote.service', 'krfb');
    put('.config/choppyremote/url', 'https://example.invalid:3590\n'); // the launcher moved first
    put('.local/share/choppyremote/krfb-app/bin/krfb', 'new build'); // built before the move

    run(env, 'choppypc');
    assert.equal(read('.local/share/choppyremote/krfb/config/krfbrc'), 'obscured');
    assert.equal(read('.local/share/choppyremote/krfb-app/bin/krfb'), 'new build');
    assert.equal(read('.local/share/choppyremote-rename/choppypc/krfb-app/bin/krfb'), 'binary');
    assert.equal(read('.config/choppyremote/url'), 'https://example.invalid:3590\n');
    const machine = JSON.parse(read('.config/choppyremote/config.json')).machine;
    assert.equal(machine.vncUnit, 'app-org.kde.krfb@choppyremote');
    assert.equal(machine.gatewayUnit, 'choppyremote-gateway');
    assert.equal(exists('.local/share/choppypc-remote'), false);

    run(env, 'choppypc', '--undo');
    assert.equal(read('.local/share/choppypc-remote/krfb-app/bin/krfb'), 'binary');
    assert.equal(read('.local/share/choppypc-remote/krfb/config/krfbrc'), 'obscured');
    assert.equal(JSON.parse(read('.config/choppypc-remote/config.json')).machine.vncUnit, 'app-org.kde.krfb@choppypc-remote');
    assert.equal(read('.config/systemd/user/app-org.kde.krfb@choppypc-remote.service'), 'krfb');
    assert.equal(read('.config/choppyremote/url'), 'https://example.invalid:3590\n', 'the launcher is left alone');
  });

  test('launcher: moves the address and the Firefox profile, sets aside the old entry', () => {
    const env = setUp();
    put('.config/choppymini-remote/url', 'https://example.invalid:3590\n');
    put('.local/share/choppymini-remote/firefox-profile/prefs.js', 'profile');
    put('.local/share/choppymini-remote/firefox-app/choppymini-remote', 'copy');
    put('.local/bin/choppymini-remote', 'launcher');
    put('.local/share/applications/choppymini-remote.desktop', 'entry');

    run(env, 'launcher');
    assert.equal(read('.config/choppyremote/url'), 'https://example.invalid:3590\n');
    assert.equal(read('.local/share/choppyremote/firefox-profile/prefs.js'), 'profile');
    assert.equal(exists('.local/bin/choppymini-remote'), false);
    assert.equal(exists('.local/share/applications/choppymini-remote.desktop'), false);
    assert.equal(exists('.local/share/choppymini-remote'), false);

    run(env, 'launcher', '--undo');
    assert.equal(read('.local/bin/choppymini-remote'), 'launcher');
    assert.equal(read('.local/share/choppymini-remote/firefox-profile/prefs.js'), 'profile');
    assert.equal(read('.config/choppymini-remote/url'), 'https://example.invalid:3590\n');
  });

  test('refuses to move over something already at the new name', () => {
    const env = setUp();
    put('.config/choppymini-remote/url', 'old\n');
    put('.config/choppyremote/url', 'new\n');
    assert.throws(() => execFileSync('bash', [script, 'launcher'], { env, stdio: 'pipe' }), /both .* exist/);
    assert.equal(read('.config/choppymini-remote/url'), 'old\n');
  });
});
