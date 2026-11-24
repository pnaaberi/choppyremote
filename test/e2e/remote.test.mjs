// Browser tests: the real frontend and gateway against the fake VNC server.
//
// The fake server records every pointer and key event it receives, so these
// tests assert what actually reached "the desktop", not what the page drew.
//
//   npm run build && npm run test:e2e
//   CMR_BROWSERS=firefox npm run test:e2e      one browser only
//   CMR_SHOTS=1 npm run test:e2e               also write screenshots to test-results/

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, firefox } from 'playwright-core';

import { startStack, TEST_PASSWORD } from '../support/stack.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHOTS = process.env.CMR_SHOTS === '1';
const LAUNCHERS = {
  chromium: () => chromium.launch({ executablePath: process.env.CMR_CHROMIUM ?? '/usr/bin/chromium' }),
  firefox: () => firefox.launch(),
};
const selected = (process.env.CMR_BROWSERS ?? 'chromium,firefox').split(',').filter((name) => LAUNCHERS[name]);

// Short timeouts so failure paths finish quickly.
const FAST = { statusMs: 1500, handshakeMs: 3000, retryDelaysMs: [250, 250, 250], firstCheckDelaysMs: [150, 150, 150] };

const KEYSYM = { ctrl: 0xffe3, alt: 0xffe9, shift: 0xffe1, del: 0xffff };

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(check, message, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out: ${message}`);
    await sleep(40);
  }
}

// A second installation: ChoppyPC, whose desktop server is krfb.
const CHOPPYPC = {
  machine: {
    name: 'ChoppyPC',
    sshHost: 'choppypc-1',
    gatewayUnit: 'choppyremote-gateway',
    vncUnit: 'app-org.kde.krfb@choppyremote',
  },
  engine: 'krfb',
  launcher: false,
};

for (const browserName of selected) {
  describe(`ChoppyRemote in ${browserName}`, () => {
    let browser;
    let stack;
    let resizableStack;
    let krfbStack;
    let lockoutStack;
    const openContexts = [];

    before(async () => {
      browser = await LAUNCHERS[browserName]();
      stack = await startStack();
      resizableStack = await startStack({ resizable: true });
      krfbStack = await startStack({ installation: CHOPPYPC });
      lockoutStack = await startStack({
        installation: { lockout: { maxFailures: 2, windowSeconds: 60, lockSeconds: 120, maxLockSeconds: 240 } },
      });
    });

    after(async () => {
      await browser?.close();
      await stack?.stop();
      await resizableStack?.stop();
      await krfbStack?.stop();
      await lockoutStack?.stop();
    });

    beforeEach(async () => {
      for (const context of openContexts.splice(0)) await context.close();
      await until(() => stack.fakeVnc.connections.size === 0, 'old connections closed');
      stack.fakeVnc.reset();
      stack.fakeVnc.width = 1280;
      stack.fakeVnc.height = 800;
      stack.fakeVnc.stallAuthentication = false;
      if (!stack.fakeVnc.server) await stack.fakeVnc.start();
      resizableStack.fakeVnc.reset();
      resizableStack.fakeVnc.refuseResize = false;
      resizableStack.fakeVnc.width = 1280;
      resizableStack.fakeVnc.height = 800;
      krfbStack.fakeVnc.reset();
    });

    // Opens the app. Returns the page and the console errors it produced.
    async function open({ target = stack, viewport = { width: 1280, height: 800 }, scale = 1, context, initScript, hasTouch = false } = {}) {
      const ownContext = context ?? (await browser.newContext({ viewport, deviceScaleFactor: scale, hasTouch }));
      if (!context) {
        openContexts.push(ownContext);
        await ownContext.addInitScript((timings) => {
          window.__CMR_TEST__ = { timings };
        }, FAST);
        if (initScript) await ownContext.addInitScript(initScript);
      }
      const page = await ownContext.newPage();
      const errors = [];
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
      });
      page.on('pageerror', (error) => errors.push(String(error)));
      await page.goto(target.origin);
      return { page, errors, context: ownContext };
    }

    async function state(page) {
      return page.getAttribute('#app', 'data-state');
    }

    async function waitForState(page, expected, timeoutMs = 6000) {
      await page.waitForSelector(`#app[data-state="${expected}"]`, { timeout: timeoutMs });
    }

    async function signIn(page, password = TEST_PASSWORD) {
      await waitForState(page, 'auth');
      await page.fill('#password-input', password);
      await page.keyboard.press('Enter');
    }

    async function connect(options) {
      const opened = await open(options);
      await signIn(opened.page);
      await waitForState(opened.page, 'connected');
      // The first frame sets the canvas size.
      await until(async () => (await canvasBox(opened.page)).remoteWidth > 0, 'first frame');
      return opened;
    }

    // Where the remote screen is on the page, and its real pixel size.
    function canvasBox(page) {
      return page.evaluate(() => {
        const canvas = document.querySelector('#screen canvas');
        const box = canvas.getBoundingClientRect();
        return { x: box.x, y: box.y, width: box.width, height: box.height, remoteWidth: canvas.width, remoteHeight: canvas.height };
      });
    }

    async function settledCanvasBox(page) {
      let previous = '';
      return until(async () => {
        const box = await canvasBox(page);
        const key = JSON.stringify(box);
        const stable = key === previous;
        previous = key;
        return stable ? box : null;
      }, 'layout settled');
    }

    // Clicks the centre of one remote pixel and returns what the server saw.
    async function clickRemotePixel(page, target, remoteX, remoteY) {
      const box = await settledCanvasBox(page);
      const scaleX = box.width / box.remoteWidth;
      const scaleY = box.height / box.remoteHeight;
      const before = target.fakeVnc.pointerEvents.length;
      // A real mouse is always on a whole page pixel, so click the whole
      // pixel nearest to the remote pixel's centre that lies on the canvas.
      const wholePixel = (start, size, position) =>
        Math.min(Math.max(Math.round(start + position - 0.5), Math.ceil(start)), Math.ceil(start + size) - 1);
      await page.mouse.click(
        wholePixel(box.x, box.width, (remoteX + 0.5) * scaleX),
        wholePixel(box.y, box.height, (remoteY + 0.5) * scaleY),
      );
      const press = await until(
        () => target.fakeVnc.pointerEvents.slice(before).find((event) => event.mask === 1),
        `press at ${remoteX},${remoteY} reached the server`,
      );
      return press;
    }

    async function assertCorners(page, target, label) {
      const { remoteWidth, remoteHeight } = await settledCanvasBox(page);
      const points = [
        [0, 0],
        [remoteWidth - 1, 0],
        [0, remoteHeight - 1],
        [remoteWidth - 1, remoteHeight - 1],
        [Math.floor(remoteWidth / 2), Math.floor(remoteHeight / 2)],
      ];
      for (const [x, y] of points) {
        const press = await clickRemotePixel(page, target, x, y);
        assertWithinOnePagePixel(press, x, y, await canvasBox(page), label);
      }
    }

    // Browsers report the mouse in whole page pixels. When the desktop is
    // scaled down, one page pixel covers more than one remote pixel, so about
    // one page pixel is the finest accuracy any viewer can have.
    function assertWithinOnePagePixel(press, x, y, box, label) {
      const scale = box.width / box.remoteWidth;
      const tolerance = scale >= 1 ? 1 : Math.ceil(1.5 / scale);
      assert.ok(
        Math.abs(press.x - x) <= tolerance && Math.abs(press.y - y) <= tolerance,
        `${label}: clicked remote pixel ${x},${y} but the server saw ${press.x},${press.y} (tolerance ${tolerance})`,
      );
    }

    async function shot(page, name) {
      if (!SHOTS) return;
      const directory = join(root, 'test-results', browserName);
      mkdirSync(directory, { recursive: true });
      await page.screenshot({ path: join(directory, `${name}.png`) });
    }

    function pressedKeys(target = stack) {
      return target.fakeVnc.keyEvents.map((event) => `${event.down ? '+' : '-'}${event.keysym.toString(16)}`);
    }

    // ----- connection and authentication -----

    test('asks for the password, connects, and reports the real resolution', async () => {
      const { page, errors } = await open();
      await waitForState(page, 'auth');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'password-input');
      assert.equal(stack.fakeVnc.connections.size, 0, 'no desktop connection is opened before the password is entered');
      await shot(page, 'auth');

      await signIn(page);
      await waitForState(page, 'connected');
      await until(async () => (await page.textContent('#status-meta')).startsWith('1280×800'), 'resolution read-out');
      assert.equal(await page.textContent('#status-text'), 'Connected');
      assert.equal(await page.textContent('#btn-connect'), 'Disconnect');
      assert.equal(stack.fakeVnc.activeSessions, 1);
      assert.deepEqual(errors, []);
      await shot(page, 'connected-fit');
    });

    test('repeated wrong passwords lock the device out, and the page says so', async () => {
      const { page } = await open({ target: lockoutStack });
      await signIn(page, 'wrong-pw');
      await page.waitForSelector('#password-error:not([hidden])');
      await signIn(page, 'wrong-p2');
      // The second wrong password locks this device; the form gives way at once.
      await waitForState(page, 'failed');
      assert.equal(await page.textContent('#panel-title'), 'Too many wrong passwords');
      assert.match(await page.textContent('#panel-body'), /locked out for about 2 minutes/);
      assert.equal(await page.textContent('#status-text'), 'Locked');
      await shot(page, 'locked-out');

      // Retry, even with the right password, does not reach the desktop server.
      const attempts = lockoutStack.fakeVnc.authAttempts;
      await page.click('#panel-actions button');
      await waitForState(page, 'failed');
      assert.equal(await page.textContent('#panel-title'), 'Too many wrong passwords');
      assert.equal(lockoutStack.fakeVnc.authAttempts, attempts);
    });

    test('a wrong password is reported once and never retried automatically', async () => {
      const { page } = await open();
      await signIn(page, 'wrong-pw');
      await page.waitForSelector('#password-error:not([hidden])');
      assert.match(await page.textContent('#password-error'), /not accepted/);
      assert.equal(await state(page), 'auth');
      await sleep(1200);
      assert.equal(stack.fakeVnc.authAttempts, 1, 'exactly one attempt reached the server');
      await shot(page, 'auth-rejected');

      await signIn(page);
      await waitForState(page, 'connected');
    });

    test('disconnect and reconnect leave no extra sessions behind', async () => {
      const { page } = await connect();
      for (let round = 0; round < 4; round += 1) {
        await page.click('#btn-connect');
        await waitForState(page, 'idle');
        await until(() => stack.fakeVnc.connections.size === 0, 'server connection closed');
        await page.click('#btn-connect');
        await signIn(page); // the password is dropped on disconnect
        await waitForState(page, 'connected');
        assert.equal(stack.fakeVnc.activeSessions, 1);
      }
      assert.equal(stack.fakeVnc.sessionsStarted, 5);
      assert.equal(await page.evaluate(() => document.querySelectorAll('#screen canvas').length), 1, 'one canvas');
    });

    // ----- pointer accuracy -----

    test('pointer lands on the right remote pixel in Fit mode at several window sizes', async () => {
      const { page } = await connect();
      for (const viewport of [
        { width: 1280, height: 800 },
        { width: 1920, height: 1080 },
        { width: 900, height: 700 },
        { width: 640, height: 480 },
        { width: 1500, height: 520 },
      ]) {
        await page.setViewportSize(viewport);
        const box = await settledCanvasBox(page);
        const ratio = box.width / box.height;
        assert.ok(Math.abs(ratio - 1280 / 800) < 0.01, `aspect ratio kept at ${viewport.width}x${viewport.height}`);
        await assertCorners(page, stack, `fit ${viewport.width}x${viewport.height}`);
      }
      await shot(page, 'fit-wide-short');
    });

    for (const scale of [1.25, 1.5, 2]) {
      test(`pointer stays accurate at display scale ${scale}`, async () => {
        const { page } = await connect({ viewport: { width: 1100, height: 720 }, scale });
        await assertCorners(page, stack, `scale ${scale} fit`);
        await page.click('#btn-actual');
        await assertCornersWithScrolling(page, stack, `scale ${scale} 1:1`);
      });
    }

    // In 1:1 mode the desktop is larger than the window; scroll each corner
    // into view the way a user would, then click it.
    async function assertCornersWithScrolling(page, target, label) {
      const { remoteWidth, remoteHeight } = await settledCanvasBox(page);
      const corners = [
        [0, 0, 0, 0],
        [remoteWidth - 1, remoteHeight - 1, 1e6, 1e6],
        [remoteWidth - 1, 0, 1e6, 0],
        [0, remoteHeight - 1, 0, 1e6],
      ];
      for (const [x, y, scrollLeft, scrollTop] of corners) {
        await page.evaluate(
          ([left, top]) => document.querySelector('#screen > div').scrollTo(left, top),
          [scrollLeft, scrollTop],
        );
        const press = await clickRemotePixel(page, target, x, y);
        assertWithinOnePagePixel(press, x, y, await canvasBox(page), label);
      }
    }

    test('2× zooms Fit twice over and pans under the pointer, which stays accurate', async () => {
      const { page } = await connect({ viewport: { width: 1280, height: 800 } });
      const fit = await settledCanvasBox(page);
      await page.click('#btn-zoom');
      assert.equal(await page.getAttribute('#btn-zoom', 'aria-pressed'), 'true');
      const zoomed = await settledCanvasBox(page);
      assert.ok(Math.abs(zoomed.width / fit.width - 2) < 0.01, `twice the Fit width (${zoomed.width} vs ${fit.width})`);
      const percent = (text) => Number(/(\d+)%/.exec(text)[1]);
      const fitPercent = Math.round((fit.width / fit.remoteWidth) * 100);
      assert.ok(Math.abs(percent(await page.textContent('#status-meta')) - 2 * fitPercent) <= 1);

      // Toward each corner of the window, that corner of the desktop is in
      // full view with an empty margin around it, and a click on the corner
      // pixel lands on it.
      const frame = await page.evaluate(() => {
        const box = document.querySelector('#screen-frame').getBoundingClientRect();
        return { x: box.x, y: box.y, width: box.width, height: box.height };
      });
      const margin = await page.evaluate(
        () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--size-zoom-margin')) * parseFloat(getComputedStyle(document.documentElement).fontSize),
      );
      for (const [across, down, x, y] of [
        [0.03, 0.03, 0, 0],
        [0.97, 0.03, 1279, 0],
        [0.03, 0.97, 0, 799],
        [0.97, 0.97, 1279, 799],
      ]) {
        await page.mouse.move(frame.x + across * frame.width, frame.y + down * frame.height, { steps: 4 });
        const box = await canvasBox(page);
        const gap = {
          left: box.x - frame.x,
          top: box.y - frame.y,
          right: frame.x + frame.width - (box.x + box.width),
          bottom: frame.y + frame.height - (box.y + box.height),
        };
        const near = { left: across < 0.5 ? gap.left : gap.right, top: down < 0.5 ? gap.top : gap.bottom };
        assert.ok(Math.abs(near.left - margin) <= 1 && Math.abs(near.top - margin) <= 1, `corner ${x},${y} shown with margin: ${JSON.stringify(gap)}`);

        // The corner pixel is inside the edge zone, so pointing at it does not pan.
        const before = stack.fakeVnc.pointerEvents.length;
        const scale = box.width / box.remoteWidth;
        await page.mouse.click(box.x + (x + 0.5) * scale, box.y + (y + 0.5) * scale);
        const press = await until(
          () => stack.fakeVnc.pointerEvents.slice(before).find((event) => event.mask === 1),
          'press reached the server',
        );
        assert.ok(Math.abs(press.x - x) <= 1 && Math.abs(press.y - y) <= 1, `corner ${x},${y}: got ${press.x},${press.y}`);
      }

      // The middle of the window shows the middle of the desktop.
      await page.mouse.move(frame.x + frame.width / 2, frame.y + frame.height / 2, { steps: 4 });
      const before = stack.fakeVnc.pointerEvents.length;
      await page.mouse.down();
      await page.mouse.up();
      const middle = await until(() => stack.fakeVnc.pointerEvents.slice(before).find((event) => event.mask === 1), 'middle press');
      assert.ok(Math.abs(middle.x - 640) <= 3 && Math.abs(middle.y - 400) <= 3, `middle: got ${middle.x},${middle.y}`);
      await page.mouse.move(frame.x + frame.width * 0.98, frame.y + frame.height * 0.98, { steps: 4 });
      await shot(page, 'zoom-2x');

      await page.click('#btn-fit');
      const back = await settledCanvasBox(page);
      assert.ok(Math.abs(back.width - fit.width) < 1, 'Fit returns to its size');
      assert.deepEqual(await page.evaluate(() => [document.querySelector('#screen-frame').scrollLeft, document.querySelector('#screen-frame').scrollTop]), [0, 0]);
    });

    test('1:1 pans under the pointer, mouse and touch alike', async () => {
      const { page } = await connect({ viewport: { width: 900, height: 600 } });
      await page.click('#btn-actual');
      await settledCanvasBox(page);
      const scroll = () =>
        page.evaluate(() => {
          const element = document.querySelector('#screen > div');
          return {
            left: element.scrollLeft,
            top: element.scrollTop,
            maxLeft: element.scrollWidth - element.clientWidth,
            maxTop: element.scrollHeight - element.clientHeight,
          };
        });
      const frame = await page.evaluate(() => {
        const box = document.querySelector('#screen-frame').getBoundingClientRect();
        return { x: box.x, y: box.y, width: box.width, height: box.height };
      });

      // Mouse toward the bottom right shows the desktop's bottom right, and back.
      const margin = await page.evaluate(
        () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--size-zoom-margin')) * parseFloat(getComputedStyle(document.documentElement).fontSize),
      );
      // Each corner of the desktop in full view, with the same empty margin as zoom.
      await page.mouse.move(frame.x + frame.width * 0.97, frame.y + frame.height * 0.97, { steps: 5 });
      let now = await scroll();
      assert.ok(now.maxLeft > 0 && now.maxTop > 0, 'the desktop is larger than the window');
      let box = await canvasBox(page);
      const gapRight = frame.x + frame.width - (box.x + box.width);
      const gapBottom = frame.y + frame.height - (box.y + box.height);
      assert.ok(Math.abs(gapRight - margin) <= 1 && Math.abs(gapBottom - margin) <= 1, `bottom right with margin: ${gapRight}, ${gapBottom}`);
      await page.mouse.move(frame.x + frame.width * 0.03, frame.y + frame.height * 0.03, { steps: 5 });
      box = await canvasBox(page);
      assert.ok(Math.abs(box.x - frame.x - margin) <= 1 && Math.abs(box.y - frame.y - margin) <= 1, `top left with margin: ${box.x - frame.x}, ${box.y - frame.y}`);

      // A touchpad stroke to the right pans with the remote pointer.
      const gesture = (type, x, y) =>
        page.evaluate(
          ([eventType, detail]) =>
            document.querySelector('#screen canvas').dispatchEvent(new CustomEvent(eventType, { detail })),
          [type, { type: 'drag', clientX: x, clientY: y, magnitudeX: 0, magnitudeY: 0 }],
        );
      await gesture('gesturestart', 300, 300);
      for (let step = 1; step <= 8; step += 1) await gesture('gesturemove', 300 + step * 60, 300);
      await gesture('gestureend', 780, 300);
      await until(async () => (await scroll()).left > 0, 'touch panned right');
      await page.click('#btn-fit');
    });

    test('1:1 shows actual size with scrolling, and Fit returns', async () => {
      const { page } = await connect({ viewport: { width: 900, height: 600 } });
      await page.click('#btn-actual');
      const box = await settledCanvasBox(page);
      assert.equal(Math.round(box.width), 1280);
      assert.equal(Math.round(box.height), 800);
      const scroller = await page.evaluate(() => {
        const element = document.querySelector('#screen > div');
        return { canScrollX: element.scrollWidth > element.clientWidth, canScrollY: element.scrollHeight > element.clientHeight };
      });
      assert.deepEqual(scroller, { canScrollX: true, canScrollY: true });
      assert.match(await page.textContent('#status-meta'), /100%/);
      await assertCornersWithScrolling(page, stack, '1:1');
      await shot(page, 'actual-size');

      await page.click('#btn-fit');
      const fitted = await settledCanvasBox(page);
      assert.ok(fitted.width <= 900 && fitted.height <= 600);
      await page.reload();
      await waitForState(page, 'auth');
      assert.equal(await page.getAttribute('#btn-fit', 'aria-pressed'), 'true', 'the mode preference is remembered');
    });

    test('touch works like a touchpad: strokes move the pointer relatively, taps click where it is', async () => {
      const { page } = await connect();
      // noVNC turns touches into these gesture events on its canvas.
      const gesture = (type, kind, x, y, extra = {}) =>
        page.evaluate(
          ([eventType, detail]) =>
            document.querySelector('#screen canvas').dispatchEvent(new CustomEvent(eventType, { detail })),
          [type, { type: kind, clientX: x, clientY: y, magnitudeX: 0, magnitudeY: 0, ...extra }],
        );
      const events = () => stack.fakeVnc.pointerEvents;
      const last = () => events().at(-1);
      const box = await settledCanvasBox(page);

      // First stroke: from the middle, 60 page pixels to the right.
      await gesture('gesturestart', 'drag', 400, 400);
      for (let step = 1; step <= 6; step += 1) await gesture('gesturemove', 'drag', 400 + step * 10, 400);
      await gesture('gestureend', 'drag', 460, 400);
      const middle = { x: Math.round(box.remoteWidth / 2), y: Math.round(box.remoteHeight / 2) };
      // noVNC sends at most one move per 17 ms; the last one follows shortly.
      await until(() => events().length > 0 && last().x > middle.x + 40, 'pointer moved right');
      await sleep(60);
      const afterFirst = { ...last() };
      assert.ok(afterFirst.x > middle.x + 40, `moved right from the middle: ${JSON.stringify(afterFirst)}`);
      assert.ok(Math.abs(afterFirst.y - middle.y) <= 2, 'and not down');
      assert.ok(events().every((event) => event.mask === 0), 'moving holds no button');

      // Second stroke starts far away and does not move: no jump.
      const count = events().length;
      await gesture('gesturestart', 'drag', 100, 650);
      await gesture('gesturemove', 'drag', 100, 650);
      await gesture('gestureend', 'drag', 100, 650);
      await sleep(100);
      assert.deepEqual({ x: last().x, y: last().y }, { x: afterFirst.x, y: afterFirst.y }, 'the pointer stayed put');
      assert.ok(events().length - count <= 1);

      // It then moves down from where it is, not from the finger.
      await gesture('gesturestart', 'drag', 100, 650);
      for (let step = 1; step <= 4; step += 1) await gesture('gesturemove', 'drag', 100, 650 + step * 10);
      await gesture('gestureend', 'drag', 100, 690);
      await until(() => last().y > afterFirst.y + 30, 'moved down');
      assert.ok(Math.abs(last().x - afterFirst.x) <= 2, 'only down');
      const here = { x: last().x, y: last().y };

      // Taps click at the pointer, wherever the finger is.
      const pressAfter = async (start, mask) =>
        until(() => events().slice(start).find((event) => event.mask === mask), `button ${mask}`);
      let start = events().length;
      await gesture('gesturestart', 'onetap', 30, 30);
      let press = await pressAfter(start, 1);
      assert.deepEqual({ x: press.x, y: press.y }, here, 'tap clicks at the pointer');
      start = events().length;
      await gesture('gesturestart', 'twotap', 30, 30);
      press = await pressAfter(start, 4);
      assert.deepEqual({ x: press.x, y: press.y }, here, 'two-finger tap right-clicks at the pointer');

      // Press and hold, then move: a drag with the left button held.
      start = events().length;
      await gesture('gesturestart', 'longpress', 700, 300);
      for (let step = 1; step <= 3; step += 1) await gesture('gesturemove', 'longpress', 700 + step * 10, 300);
      await gesture('gestureend', 'longpress', 730, 300);
      await until(() => events().slice(start).some((event) => event.mask === 0 && event.x > here.x), 'drag released');
      const dragged = events().slice(start);
      // A late move from the step before may still arrive first (noVNC sends
      // at most one move per 17 ms); the press must come before any held move.
      const pressedAt = dragged.findIndex((event) => event.mask === 1);
      assert.ok(pressedAt >= 0, 'pressed');
      assert.ok(dragged.slice(0, pressedAt).every((event) => event.mask === 0), 'nothing held before the press');
      assert.ok(dragged.slice(pressedAt).some((event) => event.mask === 1 && event.x > here.x), 'moved while held');

      // Tap, then touch again and move: a drag with the button held, and no
      // click from the tap. The button goes down as the finger starts moving.
      start = events().length;
      await gesture('gesturestart', 'onetap', 600, 400);
      await gesture('gestureend', 'onetap', 600, 400);
      await gesture('gesturestart', 'drag', 600, 450);
      for (let step = 1; step <= 3; step += 1) await gesture('gesturemove', 'drag', 600 + step * 10, 450);
      await gesture('gestureend', 'drag', 630, 450);
      await until(() => events().slice(start).some((event) => event.mask === 0), 'tap-and-drag released');
      await sleep(300); // past the tap wait: no late click may follow
      const tapDrag = events().slice(start);
      const firstPress = tapDrag.findIndex((event) => event.mask === 1);
      assert.ok(firstPress >= 0, 'pressed');
      assert.ok(tapDrag.slice(firstPress + 1).some((event) => event.mask === 1 && event.x > tapDrag[firstPress].x), 'moved while held');
      assert.equal(tapDrag.filter((event, index) => event.mask === 1 && (index === 0 || tapDrag[index - 1].mask === 0)).length, 1, 'exactly one press: the tap did not click');

      // Two taps in a row: a double-click.
      start = events().length;
      await gesture('gesturestart', 'onetap', 600, 400);
      await gesture('gesturestart', 'onetap', 600, 400);
      await until(() => events().slice(start).filter((event) => event.mask === 1).length === 2, 'double click');

      // Two fingers scroll at the pointer.
      start = events().length;
      await gesture('gesturestart', 'twodrag', 500, 500);
      await gesture('gesturemove', 'twodrag', 500, 500, { magnitudeY: 120 });
      const wheel = await pressAfter(start, 8);
      assert.ok(Math.abs(wheel.x - last().x) <= 1);
      await gesture('gestureend', 'twodrag', 500, 500, { magnitudeY: 120 });

      // Off: the pointer goes where the finger touches, as in noVNC.
      await page.click('#btn-settings');
      await page.uncheck('#opt-touchpad');
      await page.keyboard.press('Escape');
      const target = { x: box.x + 200 * (box.width / box.remoteWidth), y: box.y + 150 * (box.height / box.remoteHeight) };
      start = events().length;
      await gesture('gesturestart', 'onetap', target.x, target.y);
      press = await pressAfter(start, 1);
      assert.ok(Math.abs(press.x - 200) <= 2 && Math.abs(press.y - 150) <= 2, `direct tap at the finger: ${JSON.stringify(press)}`);
      await page.click('#btn-settings');
      await page.check('#opt-touchpad');
      await page.keyboard.press('Escape');
    });

    test('real touch strokes in Chromium move the pointer without jumping', async (t) => {
      if (browserName !== 'chromium') {
        t.skip('touch input is driven through the Chrome DevTools Protocol');
        return;
      }
      const { page } = await connect({ hasTouch: true });
      const cdp = await page.context().newCDPSession(page);
      const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });
      async function stroke(fromX, fromY, toX, toY) {
        await touch('touchStart', [{ x: fromX, y: fromY }]);
        for (let step = 1; step <= 10; step += 1) {
          await touch('touchMove', [{ x: fromX + ((toX - fromX) * step) / 10, y: fromY + ((toY - fromY) * step) / 10 }]);
          await sleep(16);
        }
        await touch('touchEnd', []);
        await sleep(80);
      }
      const last = () => stack.fakeVnc.pointerEvents.at(-1);

      const box = await settledCanvasBox(page);
      const middleY = box.remoteHeight / 2;
      await stroke(300, 400, 300, 500); // down
      await until(() => last(), 'first stroke moved the pointer');
      await sleep(60);
      const afterFirst = { ...last() };
      // The whole stroke counts, including the 50 page pixels noVNC needs
      // before it calls it a drag.
      assert.ok(afterFirst.y - middleY >= 90 / (box.width / box.remoteWidth), `full stroke: ${afterFirst.y - middleY}`);
      await stroke(1000, 150, 1000, 250); // starts far to the right, also down
      await until(() => last().y > afterFirst.y + 30, 'second stroke moved further down');
      assert.ok(Math.abs(last().x - afterFirst.x) <= 2, `no jump sideways: ${afterFirst.x} -> ${last().x}`);
      assert.ok(stack.fakeVnc.pointerEvents.every((event) => event.mask === 0), 'no button was held');

      // Zoomed, a finger coming down far from the pointer does not move the view.
      await page.click('#btn-zoom');
      await settledCanvasBox(page);
      await stroke(600, 300, 700, 300);
      const scrollNow = () => page.evaluate(() => [document.querySelector('#screen-frame').scrollLeft, document.querySelector('#screen-frame').scrollTop]);
      const before = await scrollNow();
      await touch('touchStart', [{ x: 30, y: 700 }]);
      await touch('touchMove', [{ x: 34, y: 703 }]); // the first few pixels of a new stroke
      await sleep(50);
      assert.deepEqual(await scrollNow(), before, 'no jump when the finger lands and starts moving');
      await touch('touchEnd', []);
      await page.click('#btn-fit');
      await settledCanvasBox(page);

      // Two fingers spreading apart zoom the view.
      const fitWidth = (await canvasBox(page)).width;
      await touch('touchStart', [{ x: 600, y: 400, id: 1 }, { x: 680, y: 400, id: 2 }]);
      for (let step = 1; step <= 12; step += 1) {
        await touch('touchMove', [{ x: 600 - step * 10, y: 400, id: 1 }, { x: 680 + step * 10, y: 400, id: 2 }]);
        await sleep(16);
      }
      await touch('touchEnd', []);
      await until(async () => (await canvasBox(page)).width > fitWidth * 1.5, 'pinch zoomed in');
      assert.equal(await page.getAttribute('#app', 'data-display-mode'), 'zoom');
    });

    test('zoomed, a new touch does not move the view; the remote pointer does, and a mouse still does', async () => {
      const { page } = await connect();
      await page.click('#btn-zoom');
      await settledCanvasBox(page);
      const scroll = () =>
        page.evaluate(() => {
          const frame = document.querySelector('#screen-frame');
          return { left: frame.scrollLeft, top: frame.scrollTop };
        });
      const gesture = (type, kind, x, y) =>
        page.evaluate(
          ([eventType, detail]) =>
            document.querySelector('#screen canvas').dispatchEvent(new CustomEvent(eventType, { detail })),
          [type, { type: kind, clientX: x, clientY: y, magnitudeX: 0, magnitudeY: 0 }],
        );
      const pointerAt = (pointerType, x, y) =>
        page.evaluate(
          ([type, clientX, clientY]) =>
            document.querySelector('#screen canvas').dispatchEvent(
              new PointerEvent('pointermove', { pointerType: type, clientX, clientY, bubbles: true }),
            ),
          [pointerType, x, y],
        );

      // A stroke to the right moves the remote pointer, and the view follows it.
      await gesture('gesturestart', 'drag', 300, 400);
      for (let step = 1; step <= 6; step += 1) await gesture('gesturemove', 'drag', 300 + step * 40, 400);
      await gesture('gestureend', 'drag', 540, 400);
      await sleep(60);
      const afterStroke = await scroll();

      // A finger landing in the far top left, as the next stroke begins: no jump.
      await pointerAt('touch', 20, 60);
      assert.deepEqual(await scroll(), afterStroke, 'a touch is not the pointer');

      // A mouse still pans to where it points.
      await pointerAt('mouse', 20, 60);
      const afterMouse = await scroll();
      assert.ok(afterMouse.left < afterStroke.left, `the mouse panned left: ${afterStroke.left} -> ${afterMouse.left}`);
      await page.click('#btn-fit');
    });

    test("a phone's own keyboard types on the remote computer", async () => {
      // Desktop browsers do not get the button.
      const desktop = await open({ target: krfbStack });
      await desktop.page.waitForSelector('#app[data-state="auth"]');
      assert.equal(await desktop.page.isHidden('#btn-touch-keyboard'), true);

      const { page, errors } = await connect({
        target: krfbStack,
        initScript: () => Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 }),
      });
      assert.equal(await page.isVisible('#btn-touch-keyboard'), true);
      await page.click('#btn-touch-keyboard');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'touch-keyboard-input');
      assert.equal(await page.getAttribute('#btn-touch-keyboard', 'aria-pressed'), 'true');
      assert.equal(await page.getAttribute('#touch-keyboard-input', 'autocorrect'), 'off');

      krfbStack.fakeVnc.reset();
      await page.keyboard.insertText('Hä€');
      await until(() => pressedKeys(krfbStack).length === 6, 'typed');
      assert.deepEqual(pressedKeys(krfbStack), ['+48', '-48', '+e4', '-e4', '+20ac', '-20ac']);
      krfbStack.fakeVnc.reset();
      await page.keyboard.press('Backspace');
      await page.keyboard.press('Enter');
      await until(() => pressedKeys(krfbStack).length === 4, 'backspace and enter');
      assert.deepEqual(pressedKeys(krfbStack), ['+ff08', '-ff08', '+ff0d', '-ff0d']);
      assert.equal(await page.inputValue('#touch-keyboard-input'), '  ', 'the box keeps no text');

      // A second tap puts the keyboard away.
      await page.click('#btn-touch-keyboard');
      assert.notEqual(await page.evaluate(() => document.activeElement.id), 'touch-keyboard-input');
      assert.deepEqual(errors, []);
    });

    test("Safari's own pinch events are stopped over the desktop", async () => {
      const { page, errors } = await connect();
      await page.click('#btn-zoom');
      await settledCanvasBox(page);
      const before = { scroll: await page.evaluate(() => document.querySelector('#screen-frame').scrollLeft), events: stack.fakeVnc.pointerEvents.length };
      // WebKit's GestureEvent: same names as noVNC's, a number as detail.
      const prevented = await page.evaluate(() =>
        ['gesturestart', 'gesturechange', 'gestureend'].map((type) => {
          const event = new UIEvent(type, { bubbles: true, cancelable: true, detail: 0 });
          document.querySelector('#screen canvas').dispatchEvent(event);
          return event.defaultPrevented;
        }),
      );
      assert.deepEqual(prevented, [true, true, true], 'Safari does not zoom the page');
      await sleep(100);
      assert.equal(stack.fakeVnc.pointerEvents.length, before.events, 'nothing reached the desktop');
      assert.equal(await page.evaluate(() => document.querySelector('#screen-frame').scrollLeft), before.scroll);
      assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('#screen-frame')).touchAction), 'none');
      assert.deepEqual(errors, []);
      await page.click('#btn-fit');
    });

    test('pinch zooms the view from Fit up to 4× and back, keeping the pointer in view', async () => {
      const { page } = await connect();
      const fit = await settledCanvasBox(page);
      const pinch = (type, distance) =>
        page.evaluate(
          ([eventType, magnitude]) =>
            document.querySelector('#screen canvas').dispatchEvent(
              new CustomEvent(eventType, { detail: { type: 'pinch', clientX: 640, clientY: 400, magnitudeX: magnitude, magnitudeY: 0 } }),
            ),
          [type, distance],
        );
      const widthNow = async () => (await canvasBox(page)).width;
      await pinch('gesturestart', 100);
      await pinch('gesturemove', 150);
      await until(async () => Math.abs((await widthNow()) / fit.width - 1.5) < 0.02, '1.5× after spreading by half');
      assert.equal(await page.getAttribute('#app', 'data-display-mode'), 'zoom');
      await pinch('gesturemove', 600);
      await until(async () => Math.abs((await widthNow()) / fit.width - 4) < 0.02, 'capped at 4×');
      await pinch('gesturemove', 90);
      await until(async () => Math.abs((await widthNow()) - fit.width) < 1, 'back to Fit');
      assert.equal(await page.getAttribute('#btn-fit', 'aria-pressed'), 'true');
      await pinch('gestureend', 90);

      // A pinch leaves any factor; it is remembered, and the 2× button
      // shows pressed only at 2×.
      await pinch('gesturestart', 100);
      await pinch('gesturemove', 300);
      await pinch('gestureend', 300);
      await until(async () => Math.abs((await widthNow()) / fit.width - 3) < 0.02, '3×');
      assert.equal(await page.getAttribute('#btn-zoom', 'aria-pressed'), 'false');
      assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('choppyremote.prefs.v1')).zoomFactor), 3);
      await page.click('#btn-zoom');
      await until(async () => Math.abs((await widthNow()) / fit.width - 2) < 0.02, '2× button');
      assert.equal(await page.getAttribute('#btn-zoom', 'aria-pressed'), 'true');
      assert.equal(stack.fakeVnc.keyEvents.length, 0, 'pinching sends nothing to the desktop');
      await page.click('#btn-fit');
    });

    test('cursor menu: host, local or both, applied live and remembered', async () => {
      // A 0.8 preference ("desktop cursor" on), stored under the project's
      // old name, carries over as the host cursor.
      const { page } = await connect({
        initScript: () => {
          if (!localStorage.getItem('choppyremote.prefs.v1') && !localStorage.getItem('choppymini-remote.prefs.v1')) {
            localStorage.setItem('choppymini-remote.prefs.v1', JSON.stringify({ desktopCursor: true }));
          }
        },
      });
      const CURSOR = -239;
      const VMWARE_CURSOR = 0x574d5664;
      const requested = () => [...stack.fakeVnc.connections][0]?.encodings ?? [];
      const asksForShapes = () => requested().includes(CURSOR) && requested().includes(VMWARE_CURSOR);
      await until(() => requested().length > 0, 'encodings sent');
      assert.equal(asksForShapes(), false, 'host cursor from the old setting');
      assert.equal(await page.isChecked('input[name="cursor-mode"][value="host"]'), true);

      const choose = async (mode) => {
        await page.click('#btn-cursor');
        await page.waitForSelector('#pop-cursor:not([hidden])');
        await page.check(`input[name="cursor-mode"][value="${mode}"]`);
        await page.waitForSelector('#pop-cursor', { state: 'hidden' });
      };
      await choose('local');
      await until(asksForShapes, 'local: shapes requested, so a copy is drawn here');
      const canvasCursor = () => page.evaluate(() => getComputedStyle(document.querySelector('#screen canvas')).cursor);
      await choose('both');
      await until(() => !asksForShapes() && requested().length > 5, 'both: the host draws its cursor');
      await until(async () => (await canvasCursor()).startsWith('url('), 'both: a dot where you point');
      await choose('host');
      await sleep(100);
      assert.equal(asksForShapes(), false);
      assert.equal(await canvasCursor(), 'none', 'host: nothing drawn here');
      assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('choppyremote.prefs.v1')).cursorMode), 'host');
      assert.equal(await page.evaluate(() => localStorage.getItem('choppymini-remote.prefs.v1')), null, 'old key removed once saved');

      await page.reload();
      await signIn(page);
      await waitForState(page, 'connected');
      await until(() => requested().length > 0, 'encodings after reconnecting');
      assert.equal(asksForShapes(), false, 'remembered');
      await choose('local');
      await until(asksForShapes, 'back to local');
    });

    test('drag, right-click and wheel reach the server', async () => {
      const { page } = await connect();
      const box = await settledCanvasBox(page);
      const at = (x, y) => [box.x + (x / box.remoteWidth) * box.width, box.y + (y / box.remoteHeight) * box.height];

      await page.mouse.move(...at(200, 200));
      await page.mouse.down();
      await page.mouse.move(...at(400, 300), { steps: 5 });
      await page.mouse.up();
      await until(() => stack.fakeVnc.pointerEvents.some((event) => event.mask === 0 && Math.abs(event.x - 400) <= 2), 'drag released');
      const dragged = stack.fakeVnc.pointerEvents.filter((event) => event.mask === 1);
      assert.ok(dragged.length >= 2, 'button stayed down while moving');
      assert.ok(Math.abs(dragged[0].x - 200) <= 2 && Math.abs(dragged.at(-1).x - 400) <= 2);

      await page.mouse.click(...at(600, 400), { button: 'right' });
      await until(() => stack.fakeVnc.pointerEvents.some((event) => event.mask === 4), 'right button');

      await page.mouse.wheel(0, 240);
      await until(() => stack.fakeVnc.pointerEvents.some((event) => event.mask === 16), 'wheel down');
    });

    test('a server-side resolution change is followed and stays accurate', async () => {
      const { page } = await connect();
      stack.fakeVnc.resize(1920, 1080);
      await until(async () => (await page.textContent('#status-meta')).startsWith('1920×1080'), 'new resolution shown');
      await assertCorners(page, stack, 'after remote resolution change');
      stack.fakeVnc.resize(1280, 800);
      await until(async () => (await page.textContent('#status-meta')).startsWith('1280×800'), 'resolution restored');
    });

    // ----- remote resize -----

    test('Resize remote desktop: unsupported server is explained and falls back to Fit', async () => {
      const { page } = await connect();
      await page.click('#btn-settings');
      await page.check('input[name="display-mode"][value="remote"]');
      await page.waitForSelector('#notice:not([hidden])');
      assert.match(await page.textContent('#notice-text'), /does not change resolution on request.*Fit to window/);
      assert.equal(await page.isChecked('input[name="display-mode"][value="fit"]'), true);
      assert.equal(stack.fakeVnc.resizeRequests.length, 0, 'no request was sent to a server that cannot honour it');
      assert.match(await page.textContent('#status-meta'), /^1280×800/);
      await shot(page, 'remote-resize-unsupported');
    });

    test('Resize remote desktop: a server that announces support but refuses is explained too', async () => {
      const target = resizableStack;
      target.fakeVnc.refuseResize = true;
      try {
        const { page } = await connect({ target, viewport: { width: 1000, height: 700 } });
        await page.click('#btn-settings');
        await page.check('input[name="display-mode"][value="remote"]');
        await page.waitForSelector('#notice:not([hidden])', { timeout: 6000 });
        assert.match(await page.textContent('#notice-text'), /refused the resolution change.*Fit to window/);
        assert.equal(await page.isChecked('input[name="display-mode"][value="fit"]'), true);
        assert.match(await page.textContent('#status-meta'), /^1280×800/, 'the resolution did not change');
        const requests = target.fakeVnc.resizeRequests.length;
        assert.ok(requests >= 1 && requests <= 2, `asked once, not repeatedly (saw ${requests})`);
        await sleep(800);
        assert.equal(target.fakeVnc.resizeRequests.length, requests, 'no further requests after falling back');
      } finally {
        target.fakeVnc.refuseResize = false;
      }
    });

    test('Resize remote desktop: supported server changes resolution, verified, without request loops', async () => {
      const target = resizableStack;
      const { page } = await connect({ target, viewport: { width: 1000, height: 700 } });
      await page.click('#btn-settings');
      await page.check('input[name="display-mode"][value="remote"]');
      await page.keyboard.press('Escape');

      const viewer = await page.evaluate(() => {
        const box = document.querySelector('#screen').getBoundingClientRect();
        return { width: Math.floor(box.width), height: Math.floor(box.height) };
      });
      await until(() => target.fakeVnc.width === viewer.width && target.fakeVnc.height === viewer.height, 'server resized');
      await until(async () => (await page.textContent('#status-meta')).startsWith(`${viewer.width}×${viewer.height}`), 'read-out shows the new size');
      assert.match(await page.textContent('#status-meta'), /100%/);
      await assertCorners(page, target, 'remote-resized');

      // Ordinary window resizing: a burst of sizes, then quiet.
      for (const width of [1100, 1180, 1240, 1300, 1210]) {
        await page.setViewportSize({ width, height: 760 });
        await sleep(30);
      }
      await until(() => target.fakeVnc.width === 1210, 'final size reached');
      const settledCount = target.fakeVnc.resizeRequests.length;
      assert.ok(settledCount <= 8, `resize requests are rate limited (saw ${settledCount})`);
      await sleep(1200);
      assert.equal(target.fakeVnc.resizeRequests.length, settledCount, 'no further requests once the size matches');
      assert.equal(target.fakeVnc.sessionsStarted, 1, 'resizing never reconnects');
      await assertCorners(page, target, 'after window resizes');
    });

    // ----- keyboard -----

    test('keys reach the server, including Finnish characters', async () => {
      const { page, errors } = await connect();
      await page.click('#screen canvas');
      assert.equal(await page.getAttribute('#app', 'data-keyboard'), 'captured');

      await page.keyboard.press('a');
      await page.keyboard.press('Shift+A');
      await page.keyboard.press('Control+c');
      // What a Finnish layout produces: the character as event.key on the
      // physical key that carries it.
      for (const [key, code] of [['ä', 'Quote'], ['ö', 'Semicolon'], ['å', 'BracketLeft'], ['Ä', 'Quote'], ['€', 'KeyE'], ['@', 'Digit2']]) {
        await page.evaluate(
          ([eventKey, eventCode]) => {
            const canvas = document.querySelector('#screen canvas');
            for (const type of ['keydown', 'keyup']) {
              canvas.dispatchEvent(new KeyboardEvent(type, { key: eventKey, code: eventCode, bubbles: true, cancelable: true }));
            }
          },
          [key, code],
        );
      }
      await until(() => stack.fakeVnc.keyEvents.some((event) => event.keysym === 0x40), 'last key arrived');
      const downs = stack.fakeVnc.keyEvents.filter((event) => event.down).map((event) => event.keysym);
      for (const keysym of [0x61, 0x41, KEYSYM.ctrl, 0x63, 0xe4, 0xf6, 0xe5, 0xc4, 0x20ac, 0x40]) {
        assert.ok(downs.includes(keysym), `keysym 0x${keysym.toString(16)} was sent`);
      }
      const stillDown = new Set();
      for (const event of stack.fakeVnc.keyEvents) {
        if (event.down) stillDown.add(event.keysym);
        else stillDown.delete(event.keysym);
      }
      assert.equal(stillDown.size, 0, 'every pressed key was released');
      assert.deepEqual(errors, []);
    });

    test('a symbol that arrives without its modifier gets the Finnish one; a held modifier is left alone', async () => {
      const { page } = await connect();
      await page.click('#screen canvas');
      const dispatch = (type, key, code) =>
        page.evaluate(
          ([eventType, eventKey, eventCode]) =>
            document
              .querySelector('#screen canvas')
              .dispatchEvent(new KeyboardEvent(eventType, { key: eventKey, code: eventCode, bubbles: true, cancelable: true })),
          [type, key, code],
        );

      // "~" composed with a dead key: it arrives after AltGr was released.
      await dispatch('keydown', '~', 'Space');
      await dispatch('keyup', '~', 'Space');
      await until(() => pressedKeys().length === 4, 'tilde sent');
      assert.deepEqual(pressedKeys(), ['+fe03', '+7e', '-fe03', '-7e']);

      // AltGr+7 typed normally: the modifier is already down, nothing is added.
      stack.fakeVnc.reset();
      await dispatch('keydown', 'AltGraph', 'AltRight');
      await dispatch('keydown', '{', 'Digit7');
      await dispatch('keyup', '{', 'Digit7');
      await dispatch('keyup', 'AltGraph', 'AltRight');
      await until(() => pressedKeys().length === 4, 'brace sent');
      assert.deepEqual(pressedKeys(), ['+fe03', '+7b', '-7b', '-fe03']);

      // A shortcut is not rewritten: Ctrl+/ stays Ctrl+/.
      stack.fakeVnc.reset();
      await page.keyboard.down('Control');
      await dispatch('keydown', '/', 'Digit7');
      await dispatch('keyup', '/', 'Digit7');
      await page.keyboard.up('Control');
      await until(() => pressedKeys().length === 4, 'shortcut sent');
      assert.deepEqual(pressedKeys(), ['+ffe3', '+2f', '-2f', '-ffe3']);
    });

    test('a krfb installation is named after its machine and adds no layout modifiers', async () => {
      const { page, errors } = await connect({
        target: krfbStack,
        initScript: () => {
          window.open = () => null;
        },
      });
      assert.equal(await page.title(), 'ChoppyRemote');
      assert.equal(await page.textContent('.brand-name'), 'ChoppyPC');
      assert.match(await page.textContent('#keys-note'), /Sent to ChoppyPC/);

      // krfb hands key symbols to KWin, which finds the keys in the active
      // layout. A symbol without its modifier is sent as it is.
      await page.click('#screen canvas');
      await page.evaluate(() => {
        const canvas = document.querySelector('#screen canvas');
        for (const type of ['keydown', 'keyup']) {
          canvas.dispatchEvent(new KeyboardEvent(type, { key: '~', code: 'Space', bubbles: true, cancelable: true }));
        }
      });
      await until(() => pressedKeys(krfbStack).length === 2, 'tilde sent');
      assert.deepEqual(pressedKeys(krfbStack), ['+7e', '-7e']);

      // krfb carries UTF-8 clipboard text, so no Latin-1 warning.
      await page.click('#btn-clipboard');
      await page.fill('#clip-out', 'price 5 €');
      await page.click('#clip-send');
      await until(() => krfbStack.fakeVnc.clipboardTexts.length === 1, 'clipboard text sent');
      assert.equal(await page.textContent('#clip-out-status'), 'Sent. Paste on ChoppyPC with Ctrl+V.');
      await page.keyboard.press('Escape');

      // No launcher on this installation: a blocked pop-up is explained instead.
      await page.evaluate(recordLauncherLinks);
      await page.click('#btn-window');
      await page.waitForSelector('#notice:not([hidden])');
      assert.match(await page.textContent('#notice-text'), /blocked the pop-up window\. Allow pop-ups/);
      assert.deepEqual(await page.evaluate(() => window.__launcherLinks), []);
      assert.deepEqual(errors, []);
    });

    test('a krfb installation names its own services when the desktop server is down', async () => {
      await krfbStack.fakeVnc.stop();
      await sleep(2100); // the gateway caches its VNC probe briefly
      try {
        const { page } = await open({ target: krfbStack });
        await waitForState(page, 'failed');
        assert.match(await page.textContent('#panel-body'), /Desktop Sharing \(krfb\)/);
        assert.equal(
          await page.textContent('#panel-body code'),
          'ssh choppypc-1 systemctl --user status app-org.kde.krfb@choppyremote',
        );
      } finally {
        await krfbStack.fakeVnc.start();
      }
    });

    test('Ctrl+Alt+Shift releases the keyboard and no key stays down', async () => {
      const { page } = await connect();
      await page.click('#screen canvas');
      await page.keyboard.down('Control');
      await page.keyboard.down('Alt');
      await page.keyboard.down('Shift');
      await page.keyboard.up('Shift');
      await page.keyboard.up('Alt');
      await page.keyboard.up('Control');
      await until(async () => (await page.evaluate(() => document.activeElement.id)) === 'btn-fit', 'focus moved to the toolbar');
      assert.equal(await page.getAttribute('#app', 'data-keyboard'), null);
      assert.match(await page.textContent('#focus-hint'), /Click the desktop/);

      await until(() => stack.fakeVnc.keyEvents.filter((event) => !event.down).length >= 3, 'modifiers released');
      const before = stack.fakeVnc.keyEvents.length;
      await page.keyboard.press('x');
      await sleep(200);
      assert.equal(stack.fakeVnc.keyEvents.length, before, 'typing no longer goes to the desktop');
    });

    test('held keys are released when focus moves to the toolbar', async () => {
      const { page } = await connect();
      await page.click('#screen canvas');
      await page.keyboard.down('Shift');
      await until(() => pressedKeys().includes(`+${KEYSYM.shift.toString(16)}`), 'shift went down');
      await page.focus('#btn-fit');
      await until(() => pressedKeys().includes(`-${KEYSYM.shift.toString(16)}`), 'shift released on focus loss');
      await page.keyboard.up('Shift');
    });

    test('special keys and held modifiers', async () => {
      const { page } = await connect();
      await page.click('#btn-keys');
      await shot(page, 'special-keys');
      await page.click('#pop-keys button:has-text("Ctrl+Alt+Del")');
      await until(() => pressedKeys().length === 6, 'combination sent');
      assert.deepEqual(pressedKeys(), ['+ffe3', '+ffe9', '+ffff', '-ffff', '-ffe9', '-ffe3']);

      stack.fakeVnc.reset();
      await page.click('#key-latches button:has-text("Alt")');
      await until(() => pressedKeys().length === 1, 'modifier held');
      assert.deepEqual(pressedKeys(), ['+ffe9']);
      assert.equal(await page.getAttribute('#key-latches button:has-text("Alt")', 'aria-pressed'), 'true');
      // Leaving the window lets go of it.
      await page.evaluate(() => window.dispatchEvent(new Event('blur')));
      await until(() => pressedKeys().length === 2, 'modifier released');
      assert.deepEqual(pressedKeys(), ['+ffe9', '-ffe9']);
    });

    // ----- local controls stay local -----

    test('toolbar and popover interaction sends nothing to the desktop', async () => {
      const { page } = await connect();
      await page.mouse.move(5, 5);
      await sleep(100);
      stack.fakeVnc.reset();

      await page.click('#btn-actual');
      await page.click('#btn-fit');
      await page.click('#btn-settings');
      await page.keyboard.press('Tab');
      await page.keyboard.press('Escape');
      await page.click('#btn-clipboard');
      await page.fill('#clip-out', 'typed into a local field');
      // Dismiss by clicking over the desktop: the scrim takes that click.
      const box = await canvasBox(page);
      await page.mouse.click(box.x + box.width / 4, box.y + box.height * 0.8);
      await page.waitForSelector('#pop-clipboard', { state: 'hidden' });
      await sleep(200);

      assert.deepEqual(stack.fakeVnc.keyEvents, [], 'no key events');
      assert.deepEqual(stack.fakeVnc.pointerEvents.filter((event) => event.mask !== 0), [], 'no button presses');
      assert.deepEqual(stack.fakeVnc.clipboardTexts, [], 'no clipboard text');
    });

    test('view-only sends no input', async () => {
      const { page } = await connect();
      await page.click('#btn-settings');
      await page.check('#opt-view-only');
      await page.keyboard.press('Escape');
      assert.equal(await page.isVisible('#badge-view-only'), true);
      await shot(page, 'view-only');
      stack.fakeVnc.reset();

      const box = await canvasBox(page);
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await page.keyboard.press('a');
      await sleep(300);
      assert.deepEqual(stack.fakeVnc.pointerEvents, []);
      assert.deepEqual(stack.fakeVnc.keyEvents, []);

      await page.click('#btn-keys');
      assert.equal(await page.isDisabled('#pop-keys button:has-text("Ctrl+Alt+Del")'), true);
    });

    // ----- clipboard -----

    test('clipboard text moves only on explicit actions', async () => {
      const { page } = await connect();

      // Remote copy arrives, but only into the page.
      stack.fakeVnc.sendCutText('copied on the mini: äö');
      await page.waitForSelector('#clipboard-mark:not([hidden])');
      await page.click('#btn-clipboard');
      assert.equal(await page.inputValue('#clip-in'), 'copied on the mini: äö');
      assert.equal(await page.isVisible('#clipboard-mark'), false);

      await page.fill('#clip-out', 'from pc: åäö');
      await page.click('#clip-send');
      await until(() => stack.fakeVnc.clipboardTexts.length === 1, 'clipboard text sent');
      assert.equal(stack.fakeVnc.clipboardTexts[0], 'from pc: åäö');
      assert.match(await page.textContent('#clip-out-status'), /^Sent\./);

      await page.fill('#clip-out', 'price 5 €');
      await page.click('#clip-send');
      await until(() => stack.fakeVnc.clipboardTexts.length === 2, 'second text sent');
      assert.match(await page.textContent('#clip-out-status'), /1 character outside/);

      stack.fakeVnc.reset();
      await page.fill('#clip-out', 'Aä€\n');
      await page.click('#clip-type');
      await until(() => stack.fakeVnc.keyEvents.length === 10, 'typed as keystrokes');
      // The euro sign needs AltGr on a Finnish keyboard, so AltGr is held around it.
      assert.deepEqual(pressedKeys(), ['+41', '-41', '+e4', '-e4', '+fe03', '+20ac', '-fe03', '-20ac', '+ff0d', '-ff0d']);
      await shot(page, 'clipboard');
    });

    // ----- failures and recovery -----

    test('a dropped connection reconnects on its own with one session', async () => {
      const { page } = await connect();
      stack.fakeVnc.dropConnections();
      await waitForState(page, 'reconnecting');
      assert.equal(await page.textContent('#panel-title'), 'Connection lost');
      await waitForState(page, 'connected');
      await sleep(300);
      assert.equal(stack.fakeVnc.activeSessions, 1);
      assert.equal(stack.fakeVnc.sessionsStarted, 2);
      await assertCorners(page, stack, 'after reconnect');
    });

    test('reconnection is bounded, names the failing layer, and Retry recovers', async () => {
      const { page } = await connect();
      await stack.fakeVnc.stop();
      await waitForState(page, 'reconnecting');
      await shot(page, 'reconnecting');
      await waitForState(page, 'failed', 12000);
      assert.equal(await page.textContent('#panel-title'), 'Connection lost');
      const body = await page.textContent('#panel-body');
      assert.match(body, /failed 3 times in a row/);
      assert.match(body, /desktop service or session on ChoppyMini/);
      assert.match(body, /systemctl --user status choppyremote-vnc/);
      await shot(page, 'failed-service');

      await sleep(800);
      assert.equal(await state(page), 'failed', 'it does not keep retrying');

      await stack.fakeVnc.start();
      await sleep(2100); // the gateway caches its VNC probe briefly
      await page.click('#panel-actions button:has-text("Retry")');
      await waitForState(page, 'connected');
    });

    test('Cancel stops reconnecting', async () => {
      const { page } = await connect();
      await stack.fakeVnc.stop();
      await waitForState(page, 'reconnecting');
      await page.click('#panel-actions button:has-text("Cancel")');
      await waitForState(page, 'idle');
      await stack.fakeVnc.start();
      await sleep(1200);
      assert.equal(await state(page), 'idle');
      assert.equal(stack.fakeVnc.connections.size, 0, 'no connection after cancel');
    });

    test('unreachable host, stopped gateway and denied access are told apart', async () => {
      const { page } = await open();
      await waitForState(page, 'auth');
      await page.click('#btn-connect'); // cancel
      await waitForState(page, 'idle');
      await shot(page, 'disconnected');

      await page.route('**/api/status', (route) => route.abort('connectionrefused'));
      await page.click('#btn-connect');
      await waitForState(page, 'failed');
      assert.equal(await page.textContent('#panel-title'), "Can't reach ChoppyMini");
      assert.equal(await page.textContent('#status-text'), 'Unreachable');
      assert.match(await page.textContent('#panel-body'), /Likely layer: the network/);
      await shot(page, 'failed-unreachable');
      await page.unroute('**/api/status');

      await page.route('**/api/status', (route) => route.fulfill({ status: 502, body: 'Bad Gateway' }));
      await page.click('#panel-actions button:has-text("Retry")');
      await page.waitForSelector('#panel-title:has-text("The remote gateway is not running")');
      assert.match(await page.textContent('#panel-body'), /HTTP 502.*network is fine/);
      await page.unroute('**/api/status');

      await page.route('**/api/status', (route) =>
        route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'device-not-allowed', message: 'The device "phone" is not on the allowlist.' }),
        }),
      );
      await page.click('#panel-actions button:has-text("Retry")');
      await page.waitForSelector('#panel-title:has-text("This device is not authorized")');
      assert.match(await page.textContent('#panel-body'), /"phone" is not on the allowlist/);
      await shot(page, 'failed-forbidden');
      await page.unroute('**/api/status');

      await page.click('#panel-actions button:has-text("Retry")');
      await waitForState(page, 'auth');
    });

    test('a brief blip on the first check is retried quietly and then connects', async () => {
      const { page } = await open();
      await waitForState(page, 'auth');
      await page.click('#btn-connect'); // cancel
      await waitForState(page, 'idle');

      let calls = 0;
      await page.route('**/api/status', (route) => {
        calls += 1;
        // Two refused attempts, as while Tailscale reconnects after sleep.
        if (calls <= 2) route.abort('connectionrefused');
        else route.continue();
      });
      await page.click('#btn-connect');
      await page.waitForSelector('#panel-body:has-text("Trying again, attempt 2 of 4")');
      await shot(page, 'first-check-retrying');
      await waitForState(page, 'auth');
      assert.equal(calls, 3);
      await page.unroute('**/api/status');
    });

    test('the first check gives up after a bounded number of tries; definite answers show at once', async () => {
      const { page } = await open();
      await waitForState(page, 'auth');
      await page.click('#btn-connect');
      await waitForState(page, 'idle');

      let calls = 0;
      await page.route('**/api/status', (route) => {
        calls += 1;
        route.abort('connectionrefused');
      });
      const started = Date.now();
      await page.click('#btn-connect');
      await waitForState(page, 'failed');
      assert.equal(calls, 4, 'one check and three retries');
      assert.ok(Date.now() - started >= 450, 'the pauses were taken');
      assert.equal(await page.textContent('#panel-title'), "Can't reach ChoppyMini");
      await page.unroute('**/api/status');

      calls = 0;
      await page.route('**/api/status', (route) => {
        calls += 1;
        route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'device-not-allowed', message: 'x' }) });
      });
      await page.click('#panel-actions button:has-text("Retry")');
      await page.waitForSelector('#panel-title:has-text("This device is not authorized")');
      assert.equal(calls, 1, 'a refusal is not retried');
      await page.unroute('**/api/status');
    });

    test('Cancel stops the first-check retries', async () => {
      const { page } = await open();
      await waitForState(page, 'auth');
      await page.click('#btn-connect');
      await waitForState(page, 'idle');

      let calls = 0;
      await page.route('**/api/status', (route) => {
        calls += 1;
        route.abort('connectionrefused');
      });
      await page.click('#btn-connect');
      await page.waitForSelector('#panel-body:has-text("Trying again")');
      await page.click('#panel-actions button:has-text("Cancel")');
      await waitForState(page, 'idle');
      const after = calls;
      await sleep(700);
      assert.equal(calls, after, 'no further checks after Cancel');
      assert.equal(await state(page), 'idle');
      await page.unroute('**/api/status');
    });

    test('a desktop that never answers times out instead of spinning', async () => {
      const { page } = await open();
      // The server accepts the connection, then stops answering mid-handshake.
      stack.fakeVnc.stallAuthentication = true;
      try {
        await signIn(page);
        await waitForState(page, 'connecting');
        await shot(page, 'connecting');
        await waitForState(page, 'failed', 8000);
        assert.equal(await page.textContent('#panel-title'), 'The desktop did not answer in time');
        assert.equal(await page.textContent('#status-text'), 'Timed out');
      } finally {
        stack.fakeVnc.stallAuthentication = false;
      }
    });

    // ----- windows -----

    test('a second window takes over; the first lets go', async () => {
      const first = await connect();
      const second = await open({ context: first.context });
      await signIn(second.page);
      await waitForState(second.page, 'connected');
      await waitForState(first.page, 'idle');
      assert.match(await first.page.textContent('#notice-text'), /open in another ChoppyRemote window/);
      await until(() => stack.fakeVnc.activeSessions === 1, 'one session remains');
    });

    test('Open in separate window hands the session over without retyping', async () => {
      const { page, context } = await connect();
      const [popup] = await Promise.all([context.waitForEvent('page'), page.click('#btn-window')]);
      await popup.waitForSelector('#app[data-state="connected"]', { timeout: 8000 });
      assert.equal(await popup.isVisible('#btn-window'), false, 'the separate window does not offer another one');
      await waitForState(page, 'idle');
      await until(() => stack.fakeVnc.activeSessions === 1, 'one session remains');
      assert.equal(stack.fakeVnc.authAttempts, 2, 'the popup authenticated once, with the handed-over password');
    });

    // Records clicks on choppyremote: links instead of following them;
    // the test browsers have no handler for that scheme.
    const recordLauncherLinks = () => {
      window.__launcherLinks = [];
      document.addEventListener(
        'click',
        (event) => {
          const link = event.target.closest?.('a[href^="choppyremote:"]');
          if (!link) return;
          event.preventDefault();
          window.__launcherLinks.push(link.getAttribute('href'));
        },
        true,
      );
    };

    test('a blocked pop-up goes to the launcher and keeps this window working', async () => {
      const { page } = await connect({
        initScript: () => {
          window.open = () => null;
        },
      });
      await page.evaluate(recordLauncherLinks);
      await page.click('#btn-window');
      await page.waitForSelector('#notice:not([hidden])');
      assert.match(await page.textContent('#notice-text'), /blocked the pop-up window.*through the launcher/);
      assert.deepEqual(await page.evaluate(() => window.__launcherLinks), ['choppyremote:open']);
      assert.equal(await page.getAttribute('#notice-text a', 'target'), '_blank');
      assert.equal(await state(page), 'connected', 'the current window keeps working');
      await shot(page, 'popup-blocked');
    });

    test('a pop-up that the browser turns into a tab is closed and the launcher is used', async () => {
      const { page } = await connect({
        initScript: () => {
          // What a browser set to "open new windows in tabs" gives back: a
          // window object with exactly this window's outer size.
          window.open = () => {
            window.__fakeTab = {
              closed: false,
              get outerWidth() {
                return window.outerWidth;
              },
              get outerHeight() {
                return window.outerHeight;
              },
              close() {
                this.closed = true;
              },
              postMessage(message) {
                window.__leaked = message;
              },
            };
            return window.__fakeTab;
          };
        },
      });
      await page.evaluate(recordLauncherLinks);
      await page.click('#btn-window');
      await page.waitForSelector('#notice:not([hidden])', { timeout: 3000 });
      assert.match(await page.textContent('#notice-text'), /opens new windows as tabs.*through the launcher/);
      assert.equal(await page.evaluate(() => window.__fakeTab.closed), true, 'the stray tab is closed');
      assert.equal(await page.evaluate(() => window.__leaked ?? null), null, 'the password is not handed to a tab');
      assert.deepEqual(await page.evaluate(() => window.__launcherLinks), ['choppyremote:open']);
      assert.equal(await state(page), 'connected');
      assert.equal(await page.evaluate(() => document.querySelectorAll('a[href^="choppyremote:"]').length), 0, 'the link element is removed');
    });

    test('an app window from the launcher does not offer another separate window', async () => {
      const context = await browser.newContext({ viewport: { width: 1100, height: 700 } });
      openContexts.push(context);
      const page = await context.newPage();
      await page.goto(`${stack.origin}/#app`);
      await waitForState(page, 'auth');
      assert.equal(await page.isVisible('#btn-window'), false);
      assert.equal(new URL(page.url()).hash, '', 'the marker is removed from the address');
      await page.reload();
      await waitForState(page, 'auth');
      assert.equal(await page.isVisible('#btn-window'), false, 'still an app window after a reload');
    });

    // ----- layout -----

    test('the toolbar never overflows and names every control', async () => {
      const { page } = await connect();
      for (const viewport of [
        { width: 1600, height: 900 },
        { width: 1024, height: 700 },
        { width: 760, height: 560 },
        { width: 520, height: 480 },
        { width: 360, height: 520 },
      ]) {
        await page.setViewportSize(viewport);
        await settledCanvasBox(page);
        const layout = await page.evaluate(() => {
          const toolbar = document.querySelector('#toolbar');
          const clipped = [...toolbar.querySelectorAll('button')].filter((button) => {
            const box = button.getBoundingClientRect();
            return box.width > 0 && (box.left < 0 || box.right > window.innerWidth + 0.5);
          });
          return {
            pageOverflow: document.documentElement.scrollWidth > window.innerWidth,
            clipped: clipped.map((button) => button.id),
          };
        });
        assert.deepEqual(layout, { pageOverflow: false, clipped: [] }, `${viewport.width}px wide`);
        await shot(page, `toolbar-${viewport.width}`);
      }
      const unnamed = await page.evaluate(() =>
        [...document.querySelectorAll('button')]
          .filter((button) => !(button.textContent.trim() || button.getAttribute('aria-label')))
          .map((button) => button.outerHTML),
      );
      assert.deepEqual(unnamed, []);
    });

    test('settings show what is actually connected', async () => {
      const { page } = await connect();
      await page.click('#btn-settings');
      const details = await page.textContent('#details');
      assert.match(details, /dev@example\.test/);
      assert.match(details, /devbox/);
      assert.match(details, /1280 × 800/);
      assert.match(details, /fake-desktop/);
      await shot(page, 'settings');
    });
  });
}
