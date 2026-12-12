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

test('real browser multi-file import creates private chapters and reference documents', { timeout: 45000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-bulk-browser-'));
  const ownerToken = randomBytes(24).toString('base64url');
  const listener = createServer();
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      if (listener.listening) await new Promise(resolve => listener.close(resolve));
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  await once(listener.listen(0, '127.0.0.1'), 'listening');
  const origin = 'http://127.0.0.1:' + listener.address().port;
  const site = createBooksite({ directory, origin, ownerToken, allowLoopbackPreview: true });
  listener.on('request', site.listeners('request')[0]);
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
    { name: 'ideas.txt', mimeType: 'text/plain', buffer: Buffer.from('Unclassified reference.\n' + 'Note.\n'.repeat(40) + 'A second reference.') },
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
  await page.getByRole('button', { name: 'Create private edition and retain sources' }).click();
  await page.waitForURL(origin + '/studio/novels/browser-import');
  await page.getByRole('link', { name: 'Imported documents and references' }).click();
  await page.getByRole('heading', { name: 'Imported sources' }).waitFor();
  assert.match(await page.locator('main').textContent(), /Unclassified reference/);
  const search = page.getByRole('searchbox', { name: 'Find in imported sources' });
  const documents = page.locator('[data-source-list] > li:visible');
  const next = page.getByRole('button', { name: 'Next passage' });
  const originalURL = page.url();
  const traffic = [];
  page.on('request', request => traffic.push(request.url()));
  for (const width of [1200, 360]) {
    await page.setViewportSize({ width, height: 900 });
    await search.fill('ideas.txt');
    assert.equal(await documents.count(), 1);
    assert.match(await documents.innerText(), /ideas\.txt/);
    await search.fill('reference.');
    await search.press('Enter');
    const reference = documents.locator('textarea:focus');
    const start = await reference.evaluate(field => field.selectionStart);
    await next.click();
    assert.ok(await reference.evaluate(field => field.selectionStart) > start);
    await page.waitForFunction(() => document.activeElement.scrollTop > 0);
    await search.fill('not present [.*]');
    assert.equal(await documents.count(), 0);
    assert.equal(await next.isDisabled(), true);
    await search.fill('PRIVATE');
    assert.equal(await documents.count(), 2);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    await search.press('Enter');
    const selected = () => page.evaluate(() => {
      const field = document.activeElement;
      return [field.value.slice(field.selectionStart, field.selectionEnd), field.value];
    });
    const [word, first] = await selected();
    assert.equal(word, 'Private');
    await next.click();
    assert.notEqual((await selected())[1], first);
    await next.click();
    assert.equal((await selected())[1], first);
    await search.fill('');
    assert.equal(await documents.count(), 3);
    assert.equal(await next.isDisabled(), true);
  }
  assert.equal(page.url(), originalURL);
  assert.deepEqual(traffic, []);
  const anon = await browser.newContext({ baseURL: origin });
  const publicPage = await anon.newPage();
  assert.equal((await anon.request.get(originalURL)).status(), 401);
  assert.equal((await publicPage.goto('/novels/browser-import')).status(), 404);
});
