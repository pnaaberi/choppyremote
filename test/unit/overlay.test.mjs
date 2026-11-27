// The on-screen overlay (overlay/choppyremote-overlay.py), run offscreen:
// it draws cursors and ink, and it covers a screen only when the shared
// picture is that whole screen. Skipped where PyQt6 is not installed.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'overlay', 'choppyremote-overlay.py');
const env = { ...process.env, QT_QPA_PLATFORM: 'offscreen' };
let hasQt = true;
try {
  execFileSync('python3', ['-c', 'import PyQt6.QtWidgets'], { stdio: 'ignore' });
} catch {
  hasQt = false;
}

describe('on-screen overlay', { skip: !hasQt && 'PyQt6 is not installed' }, () => {
  test('draws a cursor with its name and a stroke', () => {
    const directory = mkdtempSync(join(tmpdir(), 'cmr-overlay-'));
    try {
      const out = join(directory, 'overlay.png');
      const result = JSON.parse(execFileSync('python3', ['-I', script, '--render-test', out], { env, encoding: 'utf8' }));
      assert.deepEqual([result.cursors, result.strokes], [1, 1]);
      assert.ok(readFileSync(out).length > 1000, 'a picture was drawn');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('covers the shared screen only when the picture is that whole screen', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cmr-overlay-'));
    const socketPath = join(directory, 'overlay.sock');
    const replies = [];
    let waiting = null;
    const server = net.createServer((socket) => {
      let buffered = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        buffered += chunk;
        let index;
        while ((index = buffered.indexOf('\n')) >= 0) {
          replies.push(JSON.parse(buffered.slice(0, index)));
          buffered = buffered.slice(index + 1);
          waiting?.();
        }
      });
      server.client = socket;
    });
    await new Promise((resolve) => server.listen(socketPath, resolve));
    const child = spawn('python3', ['-I', script, '--socket', socketPath], { env, stdio: 'ignore' });
    const next = () =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no reply from the overlay')), 8000);
        waiting = () => {
          clearTimeout(timer);
          waiting = null;
          resolve(replies.shift());
        };
        if (replies.length > 0) waiting();
      });
    try {
      while (!server.client) await new Promise((resolve) => setTimeout(resolve, 50));
      const say = (message) => server.client.write(`${JSON.stringify(message)}\n`);
      // Qt's offscreen platform has one 800×800 screen.
      say({ type: 'surface', surface: { width: 800, height: 800, displaySurface: 'monitor' } });
      assert.deepEqual(await next(), { type: 'showing', on: true });
      say({ type: 'surface', surface: { width: 1280, height: 720, displaySurface: 'window' } });
      assert.deepEqual(await next(), { type: 'showing', on: false });
      say({ type: 'surface', surface: { width: 800, height: 800, displaySurface: 'window' } });
      assert.deepEqual(await next(), { type: 'showing', on: false }, 'a window is not covered even at screen size');
    } finally {
      child.kill();
      server.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
