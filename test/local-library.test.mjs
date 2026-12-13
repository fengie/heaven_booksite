import { createServer } from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { startLocal, parseBook } from '../local-app/local.mjs';

test('local edition keeps writing across restarts and downloads only the published novel', async t => {
  const root = await mkdtemp(join(tmpdir(), 'booksite-local-'));
  let key = randomBytes(32).toString('hex');
  let site = await startLocal(root, key);
  const close = () => new Promise(resolve => site.server.close(resolve));
  t.after(async () => { await close(); await rm(root, { recursive: true, force: true }); });
  const get = (path, extra = {}) => fetch(site.origin + path, { redirect: 'manual',
    headers: { 'x-booksite-device': key, ...extra } });
  const post = (path, fields) => fetch(site.origin + path, { method: 'POST', redirect: 'manual',
    headers: { 'x-booksite-device': key, origin: site.origin },
    body: fields instanceof Blob ? fields : new URLSearchParams(fields) });
  assert.equal(site.server.address().address, '127.0.0.1');
  assert.equal((await fetch(site.origin + '/studio')).status, 403);
  assert.equal((await get('/local', { origin: 'https://example.invalid' })).status, 403);
  assert.equal((await fetch(site.origin + '/studio/local-owner', { method: 'POST', headers: { 'x-booksite-device': key } })).status, 403);
  assert.equal((await get('/studio/novels')).status, 200);
  assert.equal((await get('/local')).headers.get('referrer-policy'), 'same-origin');
  for (const asset of ['/site.js', '/site.css']) {
    const response = await get(asset);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  const resume = async expected => {
    const response = await get('/local/continue-writing');
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), expected);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  };
  assert.doesNotMatch(await (await get('/local')).text(), /Continue writing/);
  await resume('/studio/novels');
  const login = await post('/studio/local-owner', {});
  assert.equal(login.status, 303);
  assert.match(login.headers.get('set-cookie'), /HttpOnly/);
  assert.equal((await post('/studio/novels', { title: 'Local book', slug: 'book', synopsis: '' })).status, 303);
  const editor = '/studio/novels/book';
  const save = async (slug, number, body, intent = 'publish', revision = '') =>
    assert.equal((await post(editor, { slug, number, title: slug, body, revision, intent })).status, 303);
  await save('second', '2', 'Second chapter');
  await save('first', '1', 'Reader copy <script>bad()</script>');
  const revision = (await (await get(editor + '?chapter=first')).text()).match(/name="revision" value="([^"]+)"/)[1];
  await save('first', '1', 'Later private edit', 'draft', revision);
  await save('third', '3', 'Entirely private chapter', 'draft');
  await resume(editor + '?chapter=third');
  assert.equal((await post(editor, { slug: 'first', number: '1', title: 'first',
    body: 'Stale write', revision, intent: 'draft' })).status, 409);
  await resume(editor + '?chapter=third');
  const file = await get('/novels/book?download=booksite');
  assert.equal(file.status, 200);
  assert.match(file.headers.get('content-disposition'), /book\.booksite/);
  const data = await file.blob();
  assert.doesNotMatch(await data.text(), /private|revision|previousDraft|keyHash/);
  assert.deepEqual(JSON.parse(await data.text()).chapters.map(x => x.slug), ['first', 'second']);
  const add = async blob => {
    const r = await post('/local/import', blob);
    assert.equal(r.status, 200);
    return r.text();
  };
  const id = await add(data);
  assert.equal(await add(data), id);
  assert.equal((await readdir(join(root, 'Downloads'))).length, 1);
  const other = new Blob([(await data.text()).replace('Second chapter', 'Updated text')], { type: data.type });
  assert.notEqual(await add(other), id);
  const old = key;
  await close();
  key = randomBytes(32).toString('hex');
  site = await startLocal(root, key);
  assert.equal((await get('/studio', { 'x-booksite-device': old })).status, 403);
  assert.match(await (await get(editor + '?chapter=first')).text(), /Later private edit/);
  const current = (await (await get(editor + '?chapter=first')).text()).match(/name="revision" value="([^"]+)"/)[1];
  await save('first', '1', 'Private after restart', 'draft', current);
  const form = new FormData();
  form.set('body', 'Saved photo');
  form.set('alt', 'Book icon');
  const icon = await (await get('/app-icon-192.png')).blob();
  form.set('image', icon, 'icon.png');
  const upload = await fetch(site.origin + '/studio/profile/posts', { method: 'POST', redirect: 'manual',
    headers: { 'x-booksite-device': key, origin: site.origin }, body: form });
  assert.equal(upload.status, 303);
  const photo = (await (await get('/profile')).text()).match(/href="(\/profile\/posts\/[^"]+)"/)[1] + '/image.webp';
  const image = await get(photo);
  assert.equal(image.headers.get('content-type'), 'image/webp');
  const bytes = Buffer.from(await image.arrayBuffer());
  assert.ok(bytes.length > 0);

  // Restore only the two documented folders to a new home, with a fresh device key.
  await close();
  const scratch = await mkdtemp(join(tmpdir(), 'booksite-restore-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const restored = join(scratch, 'restored');
  if (process.env.BOOKSITE_TEST_RESTORE === '1') {
    // Build.ps1 stages this test beside the packaged backend. Fail if the probe is missing.
    const probe = fileURLToPath(new URL('./RestoreProbe.dll', import.meta.url));
    execFileSync('dotnet', [probe, root, scratch], { timeout: 30000 });
  } else {
    for (const name of ['Library', 'Downloads']) {
      await cp(join(root, name), join(restored, name), { recursive: true, force: false, errorOnExist: true });
    }
  }
  const previous = key;
  key = randomBytes(32).toString('hex');
  site = await startLocal(restored, key);
  assert.equal((await get('/studio', { 'x-booksite-device': previous })).status, 403);
  assert.equal((await get('/local/continue-writing', { 'x-booksite-device': previous })).status, 403);
  assert.equal((await post('/local/continue-writing', {})).status, 405);
  await resume(editor + '?chapter=first');
  assert.match(await (await get(editor + '?chapter=first')).text(), /Private after restart/);
  assert.deepEqual(Buffer.from(await (await get(photo)).arrayBuffer()), bytes);
  const publicChapter = await (await get('/novels/book/read/first')).text();
  assert.match(publicChapter, /Reader copy &lt;script&gt;/);
  assert.doesNotMatch(publicChapter, /Private after restart/);
  const shelf = await (await get('/local')).text();
  assert.ok(shelf.includes('href="/local/continue-writing">Continue writing</a>'));
  assert.doesNotMatch(shelf, /Private after restart|\?chapter=first/);
  assert.match(shelf, /href="\/novels\/book"><strong>Local book/);
  assert.match(shelf, new RegExp('href="/novels/~' + id + '"'));
  assert.match(shelf, /data-resume="book\/first book\/second /);
  assert.doesNotMatch(shelf, /book\/third|Later private edit|Entirely private chapter|Choose Download novel/);
  const path = '/novels/~' + id;
  assert.match(await (await get(path)).text(), /Offline copy/);
  const first = await (await get(path + '/read/first')).text();
  assert.match(first, /Reader copy &lt;script&gt;/);
  assert.ok(first.includes(path + '/read/second'));
  assert.match(await (await get(path + '/read/second')).text(), /Second chapter/);
  assert.equal((await get(path + '/read/third')).status, 404);
  if (process.env.BOOKSITE_TEST_INK) {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({ baseURL: site.origin, extraHTTPHeaders: { 'x-booksite-device': key } });
      for (const [width, chapter] of [[1280, '/novels/book/read/first'], [360, path + '/read/second']]) {
        const reader = await context.newPage();
        await reader.goto(chapter);
        await reader.close();
        const page = await context.newPage();
        page.setDefaultTimeout(5000);
        await page.setViewportSize({ width, height: 800 });
        await page.goto('/local');
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await page.getByRole('link', { name: 'Continue writing' }).click();
        assert.equal(page.url(), site.origin + editor + '?chapter=first');
        assert.equal((await page.locator('[data-chapter-editor] [name=body]').inputValue()).trim(), 'Private after restart');
        await page.goto('/local');
        await page.getByRole('link', { name: 'Continue reading' }).click();
        assert.equal(new URL(page.url()).pathname, chapter);
        await page.evaluate(() => localStorage.setItem('sdh-last-chapter', 'book/third'));
        await page.goto('/local');
        assert(await page.locator('[data-resume]').isHidden());
        assert.equal(await page.locator('[data-resume]').getAttribute('href'), null);
        await page.close();
      }
      // A downloaded edition and its original share chapter slugs, not progress.
      const tab = await context.newPage();
      tab.setDefaultTimeout(5000);
      const positions = new Map();
      for (const [book, width] of [['/novels/book', 1280], [path, 360]]) {
        await tab.setViewportSize({ width, height: 800 });
        await tab.goto(book + '/read/first');
        const anchor = await tab.locator('.prose p[data-passage]').first().getAttribute('id');
        await tab.goto(book + '/read/first#' + anchor);
        await tab.waitForFunction(id => localStorage.getItem('sdh-reading-position')?.includes('#' + id + '#'), anchor);
        positions.set(book, book + '/read/first#' + anchor);
      }
      for (const [book, expected] of positions) {
        await tab.goto(book);
        assert.equal(await tab.locator('[data-index-resume]').getAttribute('href'), expected);
      }
      await tab.goto('/local');
      assert.equal(await tab.locator('[data-resume]').getAttribute('href'), positions.get(path));
      // An older install only has the global pair. Upgrade it on the next switch.
      await tab.evaluate(() => {
        const chapter = localStorage.getItem('sdh-last-chapter');
        const position = localStorage.getItem('sdh-reading-position');
        localStorage.clear();
        localStorage.setItem('sdh-last-chapter', chapter);
        localStorage.setItem('sdh-reading-position', position);
      });
      await tab.goto('/novels/book/read/second');
      await tab.goto(path);
      assert.equal(await tab.locator('[data-index-resume]').getAttribute('href'), positions.get(path));
      await tab.locator('[data-index-resume]').click();
      assert.equal(tab.url(), site.origin + positions.get(path));
      await tab.goto('/novels/book');
      assert.equal(await tab.locator('[data-index-resume]').getAttribute('href'), '/novels/book/read/second');
      await tab.close();
    } finally { await browser.close(); }
  }
  const otherEditor = '/studio/novels/another';
  assert.equal((await post('/studio/novels', { title: 'Second novel', slug: 'another', synopsis: '' })).status, 303);
  const chapter = { slug: 'first', number: '1', title: 'Second novel opening', body: 'Separate draft' };
  assert.equal((await post(otherEditor, { ...chapter, revision: '', intent: 'draft' })).status, 303);
  await resume(otherEditor + '?chapter=first');
  const secondRevision = (await (await get(otherEditor + '?chapter=first')).text()).match(/name="revision" value="([^"]+)"/)[1];
  assert.equal((await post(otherEditor, { ...chapter, revision: secondRevision, intent: 'publish' })).status, 303);
  await resume(editor + '?chapter=first');
});

test('offline files reject invalid paths, duplicate identities and executable fields', () => {
  const chapter = { slug: 'one', title: 'Chapter', number: 1, body: 'Text', script: '<script>' };
  const parse = chapters => parseBook(Buffer.from(JSON.stringify({ format: 'heaven-booksite/1',
    title: 'Book', author: 'Writer', chapters })));
  assert.throws(() => parse([{ ...chapter, slug: '../other' }]));
  assert.throws(() => parse([chapter, chapter]));
  assert.throws(() => parse([{ ...chapter, body: 2 }]));
  assert.throws(() => parseBook(Buffer.alloc(8388609)));
  assert.equal(parse([chapter]).chapters[0].script, undefined);
});

test('native self-test uses a separate loopback listener and device key', { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'booksite-port-'));
  // Occupy the ordinary port when no desktop app is already listening.
  const listener = createServer();
  try {
    await once(listener.listen(41873, '127.0.0.1'), 'listening');
    t.after(() => listener.close());
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
  }
  const child = spawn(process.execPath, [fileURLToPath(new URL('../local-app/local.mjs', import.meta.url)), root, '--self-test'],
    { windowsHide: true, timeout: 12000, stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.stdin.end();
    await exited;
    await rm(root, { recursive: true, force: true });
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const key = (await lines.next()).value;
  assert.ok(/^[a-f0-9]{64}$/.test(key), 'expected a private test key');
  const port = Number((await lines.next()).value);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535 && port !== 41873);
  const url = 'http://127.0.0.1:' + port + '/studio';
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await fetch(url, { headers: { 'x-booksite-device': key } })).status, 200);
  child.stdin.end();
  assert.equal((await exited)[0], 0);
});
