import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createBooksite } from '../server.mjs';

test('real browser multi-file import recovers the same private edition after restart', { timeout: 45000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-bulk-browser-'));
  const ownerToken = randomBytes(24).toString('base64url');
  const listener = createServer();
  async function stop() {
    if (listener.listening) await new Promise((resolve, reject) =>
      listener.close(error => error ? reject(error) : resolve()));
  }
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      await stop();
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  await once(listener.listen(0, '127.0.0.1'), 'listening');
  const origin = 'http://127.0.0.1:' + listener.address().port;
  function attachFreshSite() {
    const site = createBooksite({ directory, origin, ownerToken, allowLoopbackPreview: true });
    listener.removeAllListeners('request');
    listener.on('request', site.listeners('request')[0]);
  }
  attachFreshSite();
  browser = await chromium.launch();
  const context = await browser.newContext({ baseURL: origin,
    httpCredentials: { username: 'owner', password: ownerToken, origin },
    viewport: { width: 1200, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await page.goto('/studio/novels');
  await page.getByRole('link', { name: 'Import documents or Google Drive' }).click();
  await page.getByLabel('Documents', { exact: true }).setInputFiles([
    { name: 'chapter-two.md', mimeType: 'text/markdown', buffer: Buffer.from('# Chapter 2\n\nPrivate second text.') },
    { name: 'chapter-one.txt', mimeType: 'text/plain', buffer: Buffer.from('# Chapter 1\n\nPrivate first text.') },
    { name: 'ideas.txt', mimeType: 'text/plain', buffer: Buffer.from('Unclassified reference.') },
  ]);
  const [staged] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST' &&
      new URL(response.url()).searchParams.get('action') === 'stage-local'),
    page.getByRole('button', { name: 'Review uploaded files' }).click(),
  ]);
  assert.equal(staged.status(), 200, 'same-origin multipart browser upload must be accepted');
  assert.equal((await staged.request().allHeaders()).origin, origin);
  await page.getByRole('heading', { name: 'Review imported documents' }).waitFor();
  await page.getByLabel('New novel or edition slug').fill('browser-import');
  await page.getByLabel('Title', { exact: true }).fill('Private browser import');
  assert.equal(await page.getByLabel('Include as chapter text').count(), 3);
  for (const width of [1200, 360]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  }
  await page.getByRole('button', { name: 'Preview private import' }).click();
  await page.getByRole('heading', { name: 'Proposed chapters (2)' }).waitFor();
  const confirm = page.getByRole('button', { name: 'Create private edition and retain sources' });
  // Commit the exact open form without navigating, as if its redirect was lost.
  const submission = await confirm.evaluate(button => ({
    url: new URL(button.form.getAttribute('action'), document.baseURI).href,
    body: new URLSearchParams(new FormData(button.form, button)).toString(),
  }));
  const committed = await context.request.post(submission.url, {
    data: submission.body,
    headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
    maxRedirects: 0, timeout: 7000,
  });
  assert.equal(committed.status(), 303);
  assert.equal(committed.headers().location, '/studio/novels/browser-import');
  await committed.dispose();
  await stop();
  attachFreshSite();
  await once(listener.listen(Number(new URL(origin).port), '127.0.0.1'), 'listening');
  await confirm.click();
  await page.waitForURL(origin + '/studio/novels/browser-import');
  await page.getByRole('link', { name: 'Imported documents and references' }).click();
  await page.getByRole('heading', { name: 'Imported sources' }).waitFor();
  assert.match(await page.locator('main').textContent(), /Unclassified reference/);
  const anon = await browser.newContext({ baseURL: origin });
  const publicPage = await anon.newPage();
  assert.equal((await publicPage.goto('/novels/browser-import')).status(), 404);
});
