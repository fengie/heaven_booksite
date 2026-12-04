import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { createBooksite } from '../server.mjs';

test('the owner can upload, preview, publish and withdraw a chapter from a real browser', { timeout: 45000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-browser-'));
  const ownerToken = randomBytes(24).toString('base64url');
  const listener = createServer();
  let browser;
  t.after(async () => {
    try {
      await browser?.close();
    } finally {
      if (listener.listening) await new Promise(resolve => listener.close(resolve));
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  await once(listener.listen(0, '127.0.0.1'), 'listening');
  const origin = 'http://127.0.0.1:' + listener.address().port;
  const site = createBooksite({ directory, origin, ownerToken, allowLoopbackPreview: true });
  listener.on('request', site.listeners('request')[0]);
  browser = await chromium.launch();
  const page = await browser.newPage({
    baseURL: origin,
    httpCredentials: { username: 'owner', password: ownerToken, origin },
    viewport: { width: 1200, height: 900 }
  });
  page.setDefaultTimeout(5000);
  page.setDefaultNavigationTimeout(8000);

  const studio = '/studio?chapter=sample';
  const preview = studio + '&view=preview';
  const chapter = '/read/sample';
  const prose = 'Synthetic text for the Booksite browser check.';
  const submit = async (button, status) => {
    const [response] = await Promise.all([
      page.waitForResponse(response => response.url() === origin + '/studio' && response.request().method() === 'POST'),
      page.getByRole('button', { name: button, exact: true }).click()
    ]);
    assert.equal(response.status(), 303, button + ' should redirect after a successful form submission');
    await page.waitForURL(url => url.pathname === '/studio' && url.searchParams.get('status') === status);
  };

  await page.goto('/studio');
  await page.getByLabel('Chapter number').fill('1');
  await page.getByLabel('Chapter URL slug').fill('sample');
  await page.getByLabel('Title').fill('Synthetic Chapter');
  await page.getByLabel('Load manuscript file').setInputFiles({
    name: 'chapter.txt', mimeType: 'text/plain', buffer: Buffer.from(prose + '\n\n***\n\nEnd of sample.')
  });
  await page.getByRole('status').filter({ hasText: 'File loaded' }).waitFor();
  await submit('Save draft', 'draft');
  assert.equal((await fetch(origin + preview)).status, 401);
  assert.equal((await fetch(origin + chapter)).status, 404);

  await page.getByRole('link', { name: 'Preview saved draft' }).click();
  await page.waitForURL(preview);
  await page.getByText(prose, { exact: true }).waitFor();
  assert.equal(await page.locator('.prose hr').count(), 1);
  assert.equal(await page.evaluate(() => localStorage.getItem('sdh-last-chapter')), null);
  await page.setViewportSize({ width: 390, height: 840 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await page.getByRole('link', { name: 'Return to editor' }).click();
  await page.waitForURL(studio);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await submit('Publish chapter', 'publish');
  await page.goto(chapter);
  await page.getByText(prose, { exact: true }).waitFor();
  await page.goto(studio);
  await page.getByText('Take the chapter offline', { exact: true }).click();
  await submit('Unpublish chapter', 'unpublish');
  assert.equal((await fetch(origin + chapter)).status, 404);
  assert.match(await page.getByLabel('Chapter text').inputValue(), /^Synthetic text/);
});
