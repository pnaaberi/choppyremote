// The x11vnc unit file (deploy/choppyremote-vnc.service). x11vnc exits with
// status 2 on SIGTERM, so without SuccessExitStatus=2 every normal stop leaves
// the unit "failed". The network limits must stay as they are.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const unit = readFileSync(new URL('../../deploy/choppyremote-vnc.service', import.meta.url), 'utf8');

function serviceSettings(text) {
  const settings = new Map();
  let section = '';
  for (const raw of text.replace(/\\\n/g, ' ').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) { section = line; continue; }
    if (section !== '[Service]') continue;
    const at = line.indexOf('=');
    const key = line.slice(0, at);
    settings.set(key, [...(settings.get(key) ?? []), line.slice(at + 1).trim()]);
  }
  return settings;
}

const service = serviceSettings(unit);

test('a stop by SIGTERM (x11vnc status 2) counts as clean, and only that status', () => {
  const values = (service.get('SuccessExitStatus') ?? []).flatMap((v) => v.split(/\s+/));
  assert.deepEqual(values, ['2']);
});

test('x11vnc keeps no TCP listener and no internet sockets', () => {
  const exec = service.get('ExecStart')?.[0] ?? '';
  assert.match(exec, /-rfbport 0 -rfbportv6 0/);
  assert.doesNotMatch(exec, /-localhost/);
  assert.deepEqual(service.get('RestrictAddressFamilies'), ['AF_UNIX']);
});
