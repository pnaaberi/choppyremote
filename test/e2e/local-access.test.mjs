// Browser test of local access: the gateway without Tailscale, as a browser
// reaches it on the computer itself or through an SSH tunnel.
//
//   npm run build && npm run test:e2e

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { chromium, firefox } from 'playwright-core';

import { startStack, TEST_PASSWORD } from '../support/stack.mjs';

const LAUNCHERS = {
  chromium: () => chromium.launch({ executablePath: process.env.CMR_CHROMIUM ?? '/usr/bin/chromium' }),
  firefox: () => firefox.launch(),
};
const selected = (process.env.CMR_BROWSERS ?? 'chromium,firefox').split(',').filter((name) => LAUNCHERS[name]);

for (const browserName of selected) {
  describe(`local access in ${browserName}`, () => {
    let browser;
    let stack;

    before(async () => {
      browser = await LAUNCHERS[browserName]();
      stack = await startStack({ local: true });
    });

    after(async () => {
      await browser?.close();
      await stack?.stop();
    });

    test('connects with only the desktop password and says how it is reached', async () => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      const errors = [];
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
      });
      page.on('pageerror', (error) => errors.push(String(error)));

      await page.goto(stack.origin);
      await page.waitForSelector('#app[data-state="auth"]', { timeout: 6000 });
      await page.fill('#password-input', TEST_PASSWORD);
      await page.keyboard.press('Enter');
      await page.waitForSelector('#app[data-state="connected"]', { timeout: 6000 });
      assert.equal(stack.fakeVnc.activeSessions, 1, 'the session reached the desktop server');

      await page.click('#btn-settings');
      const details = await page.textContent('#details');
      assert.match(details, /SSH tunnel, no Tailscale/);
      assert.doesNotMatch(details, /Signed in as/);
      assert.deepEqual(errors, []);
      await context.close();
    });

    test('the same port under another name shows the refusal, not the desktop', async () => {
      const context = await browser.newContext();
      const page = await context.newPage();
      const response = await page.goto(stack.origin.replace('localhost', '127.0.0.1'));
      assert.equal(response.status(), 403);
      assert.match(await page.textContent('body'), /does not use Tailscale/);
      await context.close();
    });
  });
}
