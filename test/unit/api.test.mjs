// The page's status check (web/src/api.js) against gateways of this and
// older releases. Releases before 0.10.0 reported the old project name,
// and the other computer in the chooser may still run one.

import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';

import { fetchStatus } from '../../web/src/api.js';

describe('status check', () => {
  let server;
  let origin;
  let reply;

  before(async () => {
    server = http.createServer((request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(reply));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => new Promise((resolve) => server.close(resolve)));

  test('accepts a gateway of this release', async () => {
    reply = { service: 'choppyremote', vnc: { reachable: true } };
    assert.equal((await fetchStatus(2000, origin)).kind, 'ok');
  });

  test('accepts a gateway that still reports the old project name', async () => {
    reply = { service: 'choppymini-remote', vnc: { reachable: true } };
    assert.equal((await fetchStatus(2000, origin)).kind, 'ok');
  });

  test('treats any other service as unexpected', async () => {
    reply = { service: 'something-else', vnc: { reachable: true } };
    assert.equal((await fetchStatus(2000, origin)).kind, 'unexpected');
  });
});
