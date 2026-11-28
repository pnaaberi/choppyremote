// Broadcast end to end: the owner's ChoppyRemote page shares a screen and
// the microphone, a viewer opens the watch link and receives both over
// WebRTC. Firefox (what the ChoppyPC launcher uses) is the owner. The screen
// picker cannot be driven headless, so getDisplayMedia returns a canvas
// drawing a changing "chart"; everything after it is the real code. The
// microphone is Firefox's fake device.
//
// Headless Chromium in some sandboxes gathers no ICE candidates at all;
// CMR_BROADCAST_CHROMIUM=1 adds a Chromium viewer where it can.
//
//   npm run build && node --test test/e2e/broadcast.test.mjs

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, firefox } from 'playwright-core';

import { validateStreamConfig } from '../../stream/config.mjs';
import { createStreamServer } from '../../stream/server.mjs';
import { startStack } from '../support/stack.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHOTS = process.env.CMR_SHOTS === '1';
const FIREFOX_PREFS = {
  'media.navigator.streams.fake': true,
  'media.navigator.permission.disabled': true,
  // Plain host candidates, so two browsers on one machine find each other.
  'media.peerconnection.ice.obfuscate_host_addresses': false,
};

// Stands in for the screen picker: a 1280×720 canvas that redraws often.
function fakeScreenCapture() {
  navigator.mediaDevices.getDisplayMedia = async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const context = canvas.getContext('2d');
    let frame = 0;
    setInterval(() => {
      context.fillStyle = '#10141c';
      context.fillRect(0, 0, 1280, 720);
      context.strokeStyle = '#5cc08c';
      context.lineWidth = 4;
      context.beginPath();
      for (let x = 0; x <= 1280; x += 40) context.lineTo(x, 360 + Math.sin((x + frame * 8) / 90) * 180);
      context.stroke();
      context.fillStyle = '#eceef1';
      context.font = '40px sans-serif';
      context.fillText(`TEST CHART ${frame++}`, 60, 80);
    }, 50);
    return canvas.captureStream(30);
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(check, message, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out: ${message}`);
    await sleep(100);
  }
}

async function startRelay(ownerSocket) {
  const make = (port, publicOrigin) =>
    createStreamServer({
      config: validateStreamConfig({ listen: { host: '127.0.0.1', port }, publicOrigin, ownerSocket, iceServers: [], shareHostCandidates: true }),
      publicDirectory: join(root, 'dist', 'stream-public'),
      version: 'test',
      log: () => {},
    });
  const probe = make(0, 'http://localhost:1');
  const { port } = await probe.listen();
  await probe.close();
  const relay = make(port, `http://localhost:${port}`);
  await relay.listen();
  return { relay, origin: `http://localhost:${port}` };
}

describe('Broadcast', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cmr-bc-'));
  const ownerSocket = join(directory, 'broadcast.sock');
  let owner;
  let viewers;
  let stack;
  let relay;

  before(async () => {
    relay = await startRelay(ownerSocket);
    stack = await startStack({ installation: { broadcast: { socket: ownerSocket } } });
    owner = await firefox.launch({ firefoxUserPrefs: FIREFOX_PREFS });
    viewers = { firefox: await firefox.launch({ firefoxUserPrefs: FIREFOX_PREFS }) };
    if (process.env.CMR_BROADCAST_CHROMIUM === '1') {
      viewers.chromium = await chromium.launch({
        executablePath: process.env.CMR_CHROMIUM ?? '/usr/bin/chromium',
        args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
      });
    }
    if (SHOTS) mkdirSync(join(root, 'test-results'), { recursive: true });
  });

  after(async () => {
    await owner?.close();
    for (const browser of Object.values(viewers ?? {})) await browser.close();
    await stack?.stop();
    await relay?.relay.close();
    rmSync(directory, { recursive: true, force: true });
  });

  test('the owner starts a broadcast and viewers see and hear it', async () => {
    const context = await owner.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(fakeScreenCapture);
    const page = await context.newPage();
    await page.goto(`${stack.origin}/`);

    await page.locator('#btn-broadcast').click();
    await page.locator('#bc-mic').check();
    await page.locator('#bc-start').click();
    await until(async () => (await page.locator('#bc-state').getAttribute('data-tone')) === 'ok', 'owner page shows live');
    assert.equal(await page.locator('#broadcast-mark').isVisible(), true, 'the toolbar shows a live mark');
    await until(() => page.locator('#bc-level').isVisible(), 'the microphone is on, with its level meter');
    // The owner sees what viewers see, and nothing looks like a wrong pick.
    await until(() => page.locator('#bc-preview').evaluate((video) => video.videoWidth > 0), 'the preview shows the shared screen');
    assert.equal(await page.locator('#bc-warning').isVisible(), false);
    assert.equal(await page.locator('#bc-pick-hint').isVisible(), false, 'the picker hint is gone once live');
    assert.match(await page.locator('#bc-state-text').textContent(), /microphone on/);
    const link = await page.locator('#bc-link').inputValue();
    assert.match(link, /^http:\/\/localhost:\d+\/#[A-Za-z0-9_-]{24}$/);
    if (SHOTS) await page.screenshot({ path: join(root, 'test-results', 'broadcast-owner.png') });

    const viewerPages = [];
    for (const [name, browser] of Object.entries(viewers)) {
      const viewerContext = await browser.newContext({ viewport: { width: 1024, height: 640 } });
      const watch = await viewerContext.newPage();
      viewerPages.push(watch);
      await watch.goto(link);
      await watch.locator('#name').fill(`Friend in ${name}`);
      await watch.locator('#watch').click();
      await until(async () => (await watch.locator('#stage').getAttribute('data-state')) === 'watching', `${name} viewer is watching`, 20_000);

      const media = await until(
        () =>
          watch.evaluate(() => {
            const video = document.getElementById('video');
            const stream = video.srcObject;
            if (!stream || video.videoWidth === 0) return null;
            return {
              width: video.videoWidth,
              audioTracks: stream.getAudioTracks().length,
              videoTracks: stream.getVideoTracks().length,
              muted: video.muted,
            };
          }),
        `${name} viewer has frames`,
      );
      assert.ok(media.width > 0);
      assert.equal(media.videoTracks, 1);
      assert.equal(media.audioTracks, 1, 'the microphone arrives');
      assert.equal(media.muted, false, 'Watch with sound unmutes');
      await until(() => page.locator('#bc-viewers [data-tone="ok"]').filter({ hasText: `Friend in ${name}` }).count(), `owner sees ${name} watching`);
      // VP9 first (far less bandwidth for a still chart), full resolution,
      // and the owner sees what each viewer gets.
      const note = await until(async () => {
        const text = await page.locator('#bc-viewers li').filter({ hasText: `Friend in ${name}` }).locator('.computer-note').textContent();
        return /Mbit\/s/.test(text) ? text : null;
      }, `owner sees what ${name} gets`);
      assert.match(note, /^Watching · VP9 · 1280×720 · (<0\.1|\d+\.\d) Mbit\/s$/);
      if (SHOTS) await watch.screenshot({ path: join(root, 'test-results', `broadcast-viewer-${name}.png`) });
    }

    // Pause: every viewer gets the paused screen; the message shows there,
    // then as a banner after resuming.
    await page.locator('#bc-pause').click();
    await page.locator('#bc-notice').fill('Back in 5 minutes');
    await page.locator('#bc-notice-send').click();
    for (const watch of viewerPages) {
      await until(() => watch.locator('#paused').isVisible(), 'viewer sees the paused screen');
      assert.match(await watch.locator('#paused').innerText(), /The broadcaster has paused the screen sharing[\s\S]*Back in 5 minutes/);
      if (SHOTS) await watch.screenshot({ path: join(root, 'test-results', 'broadcast-viewer-paused.png') });
    }
    assert.match(await page.locator('#bc-state-text').textContent(), /^Paused/);
    // No pixels while paused: the viewer's decoded frame count stops growing.
    // Firefox counts painted frames of a live stream only in mozPaintedFrames.
    const frames = () => viewerPages[0].locator('#video').evaluate((video) => video.mozPaintedFrames ?? video.getVideoPlaybackQuality().totalVideoFrames);
    await sleep(1000);
    const pausedAt = await frames();
    await sleep(1500);
    assert.ok((await frames()) - pausedAt <= 1, 'frames stopped while paused');

    // Someone joining during the pause sees the paused screen, not "waiting".
    const lateContext = await viewers.firefox.newContext({ viewport: { width: 800, height: 500 } });
    const late = await lateContext.newPage();
    await late.goto(link);
    await late.locator('#watch').click();
    await until(() => late.locator('#paused').isVisible(), 'a late joiner sees the paused screen');
    await lateContext.close();
    await until(async () => (await page.locator('#bc-viewers li').count()) === viewerPages.length, 'the late joiner left');
    await page.locator('#bc-pause').click();
    for (const watch of viewerPages) {
      await until(async () => !(await watch.locator('#paused').isVisible()), 'viewer sees the picture again');
      const painted = () => watch.locator('#video').evaluate((video) => video.mozPaintedFrames ?? video.getVideoPlaybackQuality().totalVideoFrames);
      const resumedAt = await painted();
      await until(
        async () => (await painted()) > resumedAt + 3,
        'frames flow again after resuming',
      );
      assert.equal(await watch.locator('#banner').innerText(), 'Back in 5 minutes');
    }
    await page.locator('#bc-notice-clear').click();
    for (const watch of viewerPages) await until(async () => !(await watch.locator('#banner').isVisible()), 'the message is cleared');

    // Removing a viewer and stopping both reach the watch pages.
    const watching = await page.locator('#bc-viewers li').count();
    assert.equal(watching, Object.keys(viewers).length);
    const removed = viewerPages.shift();
    await page.locator('#bc-viewers li').first().getByRole('button', { name: 'Remove' }).click();
    await until(async () => (await page.locator('#bc-viewers li').count()) === watching - 1, 'the removed viewer is gone');
    await until(async () => /removed/i.test(await removed.locator('#card-title').textContent()), 'the removed viewer is told');

    await page.locator('#bc-stop').click();
    await until(async () => (await page.locator('#bc-state').getAttribute('data-tone')) === 'idle', 'owner page shows off');
    assert.equal(relay.relay.hub.live, false);
    for (const watch of viewerPages) {
      await until(async () => /ended/i.test(await watch.locator('#card-title').textContent()), 'viewers are told it ended');
    }
    // Nothing captured stays open: the screen and the microphone are released.
    assert.equal(await page.locator('#bc-level').isVisible(), false);
    await context.close();
  });

  test('"Broadcast this computer" opens Broadcast and connects to no desktop', async () => {
    const context = await owner.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(fakeScreenCapture);
    const page = await context.newPage();
    const before = stack.fakeVnc.sessionsStarted;
    await page.goto(`${stack.origin}/#app-broadcast`);
    await until(() => page.locator('#pop-broadcast').isVisible(), 'the Broadcast panel is open');
    // No computer list here, so the page cannot know which device this is.
    assert.equal(await page.locator('#bc-title').textContent(), 'Broadcast');
    assert.match(await page.locator('#bc-intro').textContent(), /not remote control/);
    await page.locator('#bc-start').click();
    await until(async () => (await page.locator('#bc-state').getAttribute('data-tone')) === 'ok', 'live');
    await sleep(500);
    assert.equal(stack.fakeVnc.sessionsStarted, before, 'no desktop session was opened');
    assert.equal(await page.locator('#app').getAttribute('data-state'), 'idle');

    if (SHOTS) await page.screenshot({ path: join(root, 'test-results', 'broadcast-only.png') });
    await page.locator('#bc-stop').click();

    // A reload stays a broadcast window, even with "Connect when this page opens" on.
    await page.evaluate(() => localStorage.setItem('choppyremote.prefs.v1', JSON.stringify({ connectOnOpen: true })));
    await page.reload();
    await until(() => page.locator('#pop-broadcast').isVisible(), 'the Broadcast panel is open again');
    await sleep(800);
    assert.equal(stack.fakeVnc.sessionsStarted, before, 'still no desktop session after a reload');
    assert.equal(await page.locator('#app').getAttribute('data-state'), 'idle', 'no connection attempt either');
    await context.close();
  });

  test('sharing the ChoppyRemote window itself is called out', async () => {
    const context = await owner.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(fakeScreenCapture);
    await context.addInitScript(() => {
      const pick = navigator.mediaDevices.getDisplayMedia;
      navigator.mediaDevices.getDisplayMedia = async (...args) => {
        const stream = await pick(...args);
        Object.defineProperty(stream.getVideoTracks()[0], 'label', { value: 'ChoppyRemote — Mozilla Firefox' });
        return stream;
      };
    });
    const page = await context.newPage();
    await page.goto(`${stack.origin}/#app-broadcast`);
    await until(() => page.locator('#pop-broadcast').isVisible(), 'the Broadcast panel is open');
    assert.match(await page.locator('#bc-pick-hint').textContent(), /whole screen/);
    await page.locator('#bc-start').click();
    await until(() => page.locator('#bc-warning').isVisible(), 'a warning about the pick');
    assert.match(await page.locator('#bc-warning').textContent(), /ChoppyRemote window/);
    if (SHOTS) await page.screenshot({ path: join(root, 'test-results', 'broadcast-wrong-pick.png') });
    await page.locator('#bc-stop').click();
    await context.close();
  });

  test('the page guides through the picker and explains a refusal', async () => {
    const context = await owner.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(() => {
      // First a picker that never answers, then one that refuses.
      let calls = 0;
      navigator.mediaDevices.getDisplayMedia = () => {
        calls += 1;
        return calls === 1 ? new Promise(() => {}) : Promise.reject(new DOMException('denied', 'NotAllowedError'));
      };
    });
    const page = await context.newPage();
    await page.goto(`${stack.origin}/#app-broadcast`);
    await until(() => page.locator('#pop-broadcast').isVisible(), 'the Broadcast panel is open');
    await page.locator('#bc-start').click();
    await until(() => page.locator('#bc-guide').isVisible(), 'the guide shows while the picker is open');
    assert.match(await page.locator('#bc-state-text').textContent(), /choose a screen/);
    if (SHOTS) await page.screenshot({ path: join(root, 'test-results', 'broadcast-guide.png') });
    await page.locator('#bc-guide-cancel').click();
    assert.equal(await page.locator('#bc-guide').isVisible(), false);
    await page.locator('#bc-start').click();
    await until(() => page.locator('#notice').isVisible(), 'a refusal is explained');
    assert.match(await page.locator('#notice-text').textContent(), /refused/);
    await context.close();
  });

  test('viewers point and draw with fading ink; the owner can turn it off', async () => {
    const context = await owner.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(fakeScreenCapture);
    const page = await context.newPage();
    await page.goto(`${stack.origin}/#app-broadcast`);
    await until(() => page.locator('#pop-broadcast').isVisible(), 'the Broadcast panel is open');
    await page.locator('#bc-start').click();
    await until(async () => (await page.locator('#bc-state').getAttribute('data-tone')) === 'ok', 'live');
    const link = await page.locator('#bc-link').inputValue();

    const open = async (name) => {
      const viewerContext = await viewers.firefox.newContext({ viewport: { width: 960, height: 600 } });
      const watch = await viewerContext.newPage();
      await watch.goto(link);
      await watch.locator('#name').fill(name);
      await watch.locator('#watch').click();
      await until(async () => (await watch.locator('#stage').getAttribute('data-state')) === 'watching', `${name} watching`, 20_000);
      await until(() => watch.locator('#video').evaluate((video) => video.videoWidth > 0), `${name} has frames`);
      return { watch, viewerContext };
    };
    const ann = await open('Ann');
    const bob = await open('Bob');
    assert.equal(await ann.watch.locator('#tool').isVisible(), true, 'the pen tool floats on the picture');

    // Ann points: Bob sees her cursor with her name.
    await ann.watch.mouse.move(480, 300);
    await ann.watch.mouse.move(500, 310);
    await until(() => bob.watch.locator('.cursor .cursor-name', { hasText: 'Ann' }).isVisible(), 'Bob sees Ann\'s cursor');

    // Ann draws: Bob's ink layer gets coloured pixels, which fade away.
    await ann.watch.locator('#pen').click();
    await ann.watch.mouse.move(300, 200);
    await ann.watch.mouse.down();
    for (let i = 0; i <= 20; i += 1) await ann.watch.mouse.move(300 + i * 15, 200 + i * 5);
    await ann.watch.mouse.up();
    const inked = () =>
      bob.watch.locator('#ink').evaluate((canvas) => {
        const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
        let count = 0;
        for (let i = 3; i < data.length; i += 4) if (data[i] > 100) count += 1;
        return count;
      });
    await until(async () => (await inked()) > 200, 'Bob sees Ann\'s ink');
    if (SHOTS) await bob.watch.screenshot({ path: join(root, 'test-results', 'broadcast-ink.png') });
    await until(async () => (await inked()) === 0, 'the ink disappears', 8000);

    // The owner turns it off: the tool goes, cursors go.
    await page.locator('#bc-interact').uncheck();
    await until(async () => !(await ann.watch.locator('#tool').isVisible()), 'the pen tool is gone');
    assert.equal(await bob.watch.locator('.cursor').count(), 0);

    await page.locator('#bc-stop').click();
    for (const viewer of [ann, bob]) await viewer.viewerContext.close();
    await context.close();
  });

  test('a link without its secret explains itself', async () => {
    const context = await viewers.firefox.newContext();
    const watch = await context.newPage();
    await watch.goto(`${relay.origin}/`);
    assert.match(await watch.locator('#card-title').textContent(), /incomplete/);
    await context.close();
  });
});
