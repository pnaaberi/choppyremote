// Browser tests for the computer chooser: two installations that list each
// other, one that refuses this device, and one that is offline.
//
//   npm run build && npm run test:e2e

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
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

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

for (const browserName of selected) {
  describe(`Computer chooser in ${browserName}`, () => {
    let browser;
    let mini;
    let pc;
    let refusing;
    const stacks = [];

    before(async () => {
      browser = await LAUNCHERS[browserName]();
      const [miniPort, pcPort, refusingPort, offlinePort] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
      const origin = (port) => `http://localhost:${port}`;
      const computers = [
        { name: 'ChoppyPC', origin: origin(pcPort), node: 'pc-test' },
        { name: 'ChoppyMini', origin: origin(miniPort), node: 'mini-test' },
        { name: 'Refusing', origin: origin(refusingPort), node: 'refusing-test' },
        { name: 'Sleeping', origin: origin(offlinePort), node: 'sleeping-test' },
      ];
      mini = await startStack({ port: miniPort, installation: { computers } });
      pc = await startStack({
        port: pcPort,
        installation: { computers, machine: { name: 'ChoppyPC' }, engine: 'krfb', launcher: false },
      });
      // The test device (devbox) is not on this one's allowlist.
      refusing = await startStack({
        port: refusingPort,
        installation: { computers, machine: { name: 'Refusing' }, allowedNodes: ['someone-else'] },
      });
      stacks.push(mini, pc, refusing);
    });

    after(async () => {
      await browser?.close();
      for (const stack of stacks) await stack.stop();
    });

    async function shot(page, name) {
      if (!SHOTS) return;
      const directory = join(root, 'test-results', browserName);
      mkdirSync(directory, { recursive: true });
      await page.screenshot({ path: join(directory, `${name}.png`) });
    }

    async function notes(page, selector) {
      return page.$$eval(`${selector} .computer`, (rows) =>
        Object.fromEntries(rows.map((row) => [row.querySelector('.computer-name').textContent, row.querySelector('.computer-note').textContent])),
      );
    }

    test('opening a page offers the computers first, then opens the chosen one', async () => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      const errors = [];
      // The refusing and the offline computer are expected to fail to load.
      page.on('console', (message) => {
        const expected = /^Failed to load resource|CORS request did not succeed/.test(message.text());
        if (message.type() === 'error' && !expected) errors.push(message.text());
      });
      page.on('pageerror', (error) => errors.push(String(error)));
      try {
        await page.goto(mini.origin);
        await page.waitForSelector('#app[data-state="idle"]');
        assert.equal(await page.textContent('#panel-title'), 'Choose a computer');
        await page.waitForFunction(() => document.querySelectorAll('#panel-body .computer-note').length === 4 &&
          ![...document.querySelectorAll('#panel-body .computer-note')].some((note) => note.textContent === 'Checking…'));
        assert.deepEqual(await notes(page, '#panel-body'), {
          ChoppyPC: 'Ready',
          ChoppyMini: 'Ready',
          Refusing: 'Not allowed from this device',
          Sleeping: 'Offline or asleep',
        });
        assert.equal(mini.fakeVnc.connections.size, 0, 'nothing connects before a choice');
        assert.equal(await page.isDisabled('#btn-computers'), false);
        assert.equal(await page.isVisible('.brand-chevron'), true);
        await shot(page, 'chooser');

        // Another computer: its page opens and goes straight to its password.
        await page.click('#panel-body .computer:has-text("ChoppyPC") a');
        await page.waitForURL(`${pc.origin}/`);
        await page.waitForSelector('#app[data-state="auth"]');
        assert.equal(await page.title(), 'ChoppyRemote');
        assert.equal((await page.textContent('#btn-computers')).trim(), 'ChoppyPC');
        await page.fill('#password-input', TEST_PASSWORD);
        await page.keyboard.press('Enter');
        await page.waitForSelector('#app[data-state="connected"]');
        assert.equal(pc.fakeVnc.connections.size, 1);

        // The same list in the toolbar menu, with this computer marked.
        await page.click('#btn-computers');
        await page.waitForSelector('#pop-computers:not([hidden])');
        await page.waitForFunction(() => !document.querySelector('#computer-list-menu').textContent.includes('Checking…'));
        const menu = await notes(page, '#computer-list-menu');
        assert.equal(menu.ChoppyPC, 'Connected');
        assert.equal(menu.ChoppyMini, 'Ready');
        assert.equal(
          await page.getAttribute('#computer-list-menu .computer:has-text("ChoppyMini") a', 'href'),
          `${mini.origin}/#connect`,
        );
        await shot(page, 'chooser-menu');

        // Switching from the menu leaves this desktop and opens the other.
        await page.click('#computer-list-menu .computer:has-text("ChoppyMini") a');
        await page.waitForURL(`${mini.origin}/`);
        await page.waitForSelector('#app[data-state="auth"]');
        assert.equal(await page.title(), 'ChoppyRemote');
        assert.equal((await page.textContent('#btn-computers')).trim(), 'ChoppyMini');
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });

    test('on a phone-sized screen the computer menu stays in the toolbar', async () => {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
      try {
        const page = await context.newPage();
        await page.goto(pc.origin);
        await page.waitForSelector('#app[data-state="idle"]');
        assert.equal(await page.isVisible('#btn-computers'), true);
        assert.equal((await page.textContent('#btn-computers')).trim(), 'ChoppyPC');
        const overflow = await page.evaluate(() => document.querySelector('#toolbar').scrollWidth > document.querySelector('#toolbar').clientWidth);
        assert.equal(overflow, false);
        await page.click('#btn-computers');
        await page.waitForSelector('#pop-computers:not([hidden])');
        await shot(page, 'chooser-phone');
      } finally {
        await context.close();
      }
    });

    test('a computer without peers connects on open as before', async () => {
      const single = await startStack();
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await page.goto(single.origin);
        await page.waitForSelector('#app[data-state="auth"]');
        assert.equal(await page.isDisabled('#btn-computers'), true);
        assert.equal(await page.isHidden('.brand-chevron'), true);
      } finally {
        await context.close();
        await single.stop();
      }
    });
  });
}
