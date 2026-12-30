import { createServer } from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { startLocal, parseBook } from '../local-app/local.mjs';

// The Windows package stages this suite under runtime/test alongside its own encoder.
const packagedRestore = process.env.BOOKSITE_TEST_RESTORE === '1';
const ffmpeg = packagedRestore ? fileURLToPath(new URL('../ffmpeg.exe', import.meta.url))
  : process.env.BOOKSITE_TEST_FFMPEG;

async function publishShort(origin, key, get) {
  const input = execFileSync(ffmpeg, ['-nostdin', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=180x320:rate=15',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    // Only the synthetic input needs an encoder. Keep H.264 coverage on the web
    // suite and use native MPEG-4 on the shared LGPL Windows distribution.
    '-t', '1', '-c:v', packagedRestore ? 'mpeg4' : 'libx264', '-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov',
    '-f', 'mp4', 'pipe:1'], { windowsHide: true, timeout: 15000 });
  const form = new FormData();
  form.set('body', 'Recovery clip');
  form.set('alt', 'Moving test pattern with a tone');
  form.set('image', '');
  form.set('video', new Blob([input], { type: 'video/mp4' }), 'motion.mp4');
  const response = await fetch(origin + '/studio/profile/posts', { method: 'POST', redirect: 'manual',
    headers: { 'x-booksite-device': key, origin }, body: form });
  assert.equal(response.status, 303);
  const feed = await (await get('/profile?view=shorts')).text();
  const path = feed.match(/href="(\/profile\/posts\/[a-f0-9-]+)"/)[1];
  const read = async (name, type) => {
    const asset = await get(path + '/' + name);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get('content-type'), type);
    const bytes = Buffer.from(await asset.arrayBuffer());
    assert.ok(bytes.length > 0);
    return bytes;
  };
  const video = await read('clip.webm', 'video/webm');
  const poster = await read('image.webp', 'image/webp');
  return async () => {
    assert.match(await (await get('/profile?view=shorts')).text(), /Recovery clip/);
    assert.match(await (await get(path)).text(), /<video controls/);
    assert.deepEqual(await read('image.webp', 'image/webp'), poster);
    const restored = await read('clip.webm', 'video/webm');
    assert.deepEqual(restored, video);
    // Require moving frames and non-silent audio, even if both copies match.
    const decode = args => execFileSync(ffmpeg, ['-nostdin', '-v', 'error', '-xerror', '-i', 'pipe:0',
      ...args, 'pipe:1'], { input: restored, windowsHide: true, timeout: 15000 });
    const frames = decode(['-map', '0:v:0', '-vf', 'scale=16:16', '-pix_fmt', 'gray', '-f', 'rawvideo']);
    assert.ok(frames.length >= 12 * 256);
    assert.ok(!frames.subarray(0, 256).equals(frames.subarray(-256)));
    const audio = decode(['-map', '0:a:0', '-ac', '1', '-ar', '8000', '-f', 's16le']);
    assert.ok(audio.length >= 14000 && audio.some(byte => byte !== 0));
  };
}

test('Downloads outage keeps writing available and recovers the original shelf on retry', async t => {
  const root = await mkdtemp(join(tmpdir(), 'booksite-shelf-'));
  const key = randomBytes(32).toString('hex');
  const shelf = join(root, 'Downloads');
  const moved = join(root, 'private-location');
  let site = await startLocal(root, key);
  const close = () => new Promise(resolve => site.server.close(resolve));
  t.after(async () => {
    await close();
    await rm(root, { recursive: true, force: true });
  });
  const get = (path, init = {}) => fetch(site.origin + path, { ...init,
    headers: { 'x-booksite-device': key, origin: site.origin, 'content-type': 'application/octet-stream' } });
  const body = JSON.stringify({ format: 'heaven-booksite/1', title: 'Shelf test', author: 'Owner',
    chapters: [{ slug: 'one', number: 1, title: 'First', body: 'Offline text' }] });
  const id = await (await get('/local/import', { method: 'POST', body })).text();
  assert.match(id, /^[a-f0-9]{64}$/);
  const partial = async () => {
    const response = await get('/local');
    assert.equal(response.status, 503);
    const page = await response.text();
    assert.match(page, /role="alert".*ERROR.*Downloads unavailable/);
    assert.match(page, /href="\/local">Try again/);
    assert.match(page, /href="\/studio\/novels">Write/);
    assert.ok(!page.includes(root) && !page.includes(id));
    assert.equal((await get('/studio/novels')).status, 200);
  };
  await rename(shelf, moved);
  await partial();
  await close();
  await writeFile(shelf, 'preserve me');
  site = await startLocal(root, key);
  await partial();
  assert.equal(await readFile(shelf, 'utf8'), 'preserve me');
  await rename(shelf, join(root, 'preserved'));
  await rename(moved, shelf);
  const recovered = await get('/local');
  assert.equal(recovered.status, 200);
  assert.ok((await recovered.text()).includes('/novels/~' + id));
  assert.equal(await readFile(join(shelf, id + '.booksite'), 'utf8'), body);
});

test('offline bookmark can use an intact repair while the original is busy', {
  skip: process.platform !== 'win32', timeout: 15000
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'booksite-lock-'));
  const key = randomBytes(32).toString('hex');
  const site = await startLocal(root, key);
  t.after(async () => {
    await new Promise(resolve => site.server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const request = (path, init = {}) => fetch(site.origin + path, {
    ...init, headers: { 'x-booksite-device': key, origin: site.origin, 'content-type': 'application/octet-stream' }
  });
  const body = JSON.stringify({format:'heaven-booksite/1',title:'Example',author:'Owner',
    chapters:[{slug:'one',number:1,title:'First',body:'Offline text'}]});
  const id = await (await request('/local/import', {method:'POST',body})).text();
  assert.match(id, /^[a-f0-9]{64}$/);
  const path = '/novels/~' + id + '/read/one';
  const original = join(root, 'Downloads', id + '.booksite');
  const repair = join(root, 'Downloads', id + '.repair-1.booksite');
  const data = await readFile(original);
  await writeFile(repair, data);
  const lock = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$h=[IO.File]::Open($env:BOOKSITE_LOCK,'Open','Read','None');try{[Console]::WriteLine('ready');[Console]::ReadLine()|Out-Null}finally{$h.Dispose()}"],
    {windowsHide:true, env:{...process.env,BOOKSITE_LOCK:original}});
  const done = once(lock, 'exit');
  try {
    const lines = createInterface({input:lock.stdout});
    assert.equal((await lines[Symbol.asyncIterator]().next()).value, 'ready');
    await assert.rejects(readFile(original), error => ['EBUSY','EPERM','EACCES'].includes(error.code));
    const opened = await request(path);
    assert.equal(opened.status, 200);
    assert.match(await opened.text(), /Offline text/);
    assert.match(await (await request('/local')).text(), /Verified repair/);
    await writeFile(repair, 'invalid');
    const failed = await request(path);
    assert.equal(failed.status, 503);
    const html = await failed.text();
    assert.match(html, /role="alert"/);
    assert.match(html, /href="\/local"/);
    assert.doesNotMatch(html, /Offline text|booksite-lock-/);
    assert.match(await (await request('/local')).text(), /Copy unavailable/);
    assert.equal((await request('/local/import', {method:'POST',body})).status, 500);
    assert.equal((await readdir(join(root, 'Downloads'))).length, 2);
  } finally {
    lock.stdin.end('\n');
    await done;
  }
  assert.deepEqual(await readFile(original), data);
  assert.match(await (await request(path)).text(), /Offline text/);
});

test('recent drafts reopen the right novel after restart without exposing draft metadata on the shelf', async t => {
  const root = await mkdtemp(join(tmpdir(), 'booksite-recent-drafts-'));
  let key = randomBytes(32).toString('hex');
  let site = await startLocal(root, key);
  const close = () => new Promise(resolve => site.server.close(resolve));
  t.after(async () => {
    if (site.server.listening) await close();
    await rm(root, { recursive: true, force: true });
  });
  const request = (path, fields) => fetch(site.origin + path, {
    redirect: 'manual', headers: { 'x-booksite-device': key, origin: site.origin },
    ...(fields ? { method: 'POST', body: new URLSearchParams(fields) } : {})
  });
  const route = '/local/drafts';
  assert.equal((await fetch(site.origin + route)).status, 403);
  assert.equal((await request(route, {})).status, 405);
  assert.doesNotMatch(await (await request('/local')).text(), /href="\/local\/drafts"/);
  for (const slug of ['east', 'west']) {
    assert.equal((await request('/studio/novels', { slug, title: 'Edition ' + slug, synopsis: '' })).status, 303);
    assert.equal((await request('/studio/novels/' + slug, {
      slug: 'first', number: '1', title: slug === 'east' ? 'Secret <b>title</b>' : '',
      body: 'Private sentence ' + slug, revision: '', intent: 'draft'
    })).status, 303);
  }
  await close();
  key = randomBytes(32).toString('hex');
  site = await startLocal(root, key);
  const shelf = await (await request('/local')).text();
  assert.match(shelf, /href="\/local\/drafts">Recent drafts/);
  assert.doesNotMatch(shelf, /Secret|Private sentence|Edition east|Edition west|chapter=first/);
  const response = await request(route);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const list = await response.text();
  assert.doesNotMatch(list, /Private sentence|<b>title|Â/);
  assert.match(list, /Secret &lt;b&gt;title&lt;\/b&gt;/);
  assert.match(list, /Untitled/);
  const paths = [...list.matchAll(/href="(\/studio\/novels\/[a-z]+\?chapter=first)"/g)].map(m => m[1]);
  assert.deepEqual(paths, ['/studio/novels/west?chapter=first', '/studio/novels/east?chapter=first']);
  assert.equal((await request('/local/continue-writing')).headers.get('location'), paths[0]);
  for (const [i, slug] of ['west', 'east'].entries()) {
    assert.ok(list.includes('Edition ' + slug));
    assert.ok((await (await request(paths[i])).text()).includes('Private sentence ' + slug));
  }
  assert.match(list, /data-shelf-search="drafts" hidden/);
  const openShelf = async (browser, width, colorScheme) => {
    const page = await browser.newPage({ baseURL: site.origin, colorScheme, viewport: { width, height: 720 } });
    await page.route('**/*', route => {
      const req = route.request();
      return new URL(req.url()).origin === site.origin
        ? route.continue({ headers: { ...req.headers(), 'x-booksite-device': key } }) : route.abort();
    });
    page.setDefaultTimeout(5000);
    await page.goto('/local');
    return page;
  };
  if (process.env.BOOKSITE_TEST_INK) {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    try {
      for (const title of ['North', 'South']) {
        const body = JSON.stringify({ format: 'heaven-booksite/1', title, author: title + ' Author',
          chapters: [{ slug: 'one', number: 1, title: 'First', body: 'Not searchable' }] });
        const saved = await fetch(site.origin + '/local/import', { method: 'POST', body,
          headers: { 'x-booksite-device': key, origin: site.origin, 'content-type': 'application/octet-stream' } });
        assert.equal(saved.status, 200);
      }
      await writeFile(join(root, 'Downloads', '0'.repeat(64) + '.booksite'), 'damaged');
      for (const [width, colorScheme, slug] of [[320, 'dark', 'east'], [1280, 'light', 'west']]) {
        const page = await openShelf(browser, width, colorScheme);
        const search = page.getByRole('searchbox');
        await page.keyboard.press('Control+f');
        assert.ok(await search.evaluate(input => input === document.activeElement));
        await search.fill('not searchable');
        assert.ok(await page.getByText('No matching books.').isVisible());
        assert.ok(await page.getByText(/Damaged copy/).isVisible());
        await search.press('Enter');
        assert.equal(page.url(), site.origin + '/local');
        await search.fill('ＳＯＵＴＨ   author');
        assert.equal(await page.locator('.novel-shelf a:visible').count(), 1);
        await search.press('Escape');
        assert.equal(await page.locator('.novel-shelf a:visible').count(), 2);
        await search.fill('North');
        await search.press('Enter');
        await page.waitForURL('**/novels/~*');
        await page.goto('/local');
        await page.getByRole('link', { name: 'Recent drafts' }).click();
        await search.fill('Edition ' + slug);
        await page.keyboard.press('Control+f');
        assert.ok(await search.evaluate(input => input.selectionEnd - input.selectionStart === input.value.length));
        assert.equal(await page.locator('.novel-shelf a:visible').count(), 1);
        assert.ok(!page.url().includes(slug));
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.getByRole('link', { name: new RegExp('Edition ' + slug) }).click();
        assert.equal(await page.getByLabel('Chapter text').inputValue(), 'Private sentence ' + slug);
        await page.close();
      }
    } finally { await browser.close(); }
  }

  const resume = async () => (await request('/local/continue-writing')).headers.get('location');
  const revisionOf = async path => (await (await request(path)).text()).match(/name="revision" value="([^"]+)"/)[1];
  const [west, east] = paths;
  const revision = await revisionOf(east);
  const fork = await request(east + '&alternative=fork', { name: 'Option', revision, from: 'saved' });
  assert.equal(fork.status, 303);
  const id = new URL(fork.headers.get('location'), site.origin).searchParams.get('right');
  const comparison = east + '&view=alternatives&left=draft&right=' + id;
  const rightRevision = async () => (await (await request(comparison)).text())
    .split('name="id" value="' + id + '"')[1].match(/name="revision" value="([^"]+)"/)[1];
  const pair = {
    'left-id': 'draft', 'left-revision': revision, 'left-body': 'Private sentence east',
    'right-id': id, 'right-revision': await rightRevision(), 'right-name': 'Option', 'right-body': 'Private version'
  };
  const savePair = fields => request(comparison + '&alternative=save-both', fields);
  assert.equal((await savePair(pair)).status, 303);
  assert.equal(await resume(), west, 'an alternative-only edit must not promote an unchanged draft');
  pair['left-body'] = 'Edited in comparison';
  assert.equal((await savePair(pair)).status, 409);
  assert.equal(await resume(), west, 'conflicted saves must not move the resume marker');
  pair['right-revision'] = await rightRevision();
  assert.equal((await savePair(pair)).status, 303);
  await close();
  key = randomBytes(32).toString('hex');
  site = await startLocal(root, key);
  assert.equal(await resume(), east);
  assert.match(await (await request(east)).text(), /Edited in comparison/);
  if (process.env.BOOKSITE_TEST_INK) {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    try {
      const page = await openShelf(browser, 360, 'dark');
      await page.getByRole('link', { name: 'Continue writing' }).click();
      assert.equal(await page.getByLabel('Chapter text').inputValue(), 'Edited in comparison');
      assert.equal(page.url(), site.origin + east);
    } finally { await browser.close(); }
  }
  assert.equal((await request(west + '&alternative=save', {
    id: 'draft', revision: await revisionOf(west), body: 'Single pane edit'
  })).status, 303);
  assert.equal(await resume(), west);
  assert.doesNotMatch(await (await request('/local')).text(), /Single pane edit|Edited in comparison/);
});

test('undated drafts stay reachable without guessing a resume date or exposing the manuscript', async t => {
  const root = await mkdtemp(join(tmpdir(), 'booksite-undated-'));
  const key = randomBytes(32).toString('hex');
  let site = await startLocal(root, key);
  const close = () => new Promise(resolve => site.server.close(resolve));
  t.after(async () => {
    if (site.server.listening) await close();
    await rm(root, { recursive: true, force: true });
  });
  const request = (path, fields) => fetch(site.origin + path, {
    redirect: 'manual', headers: { 'x-booksite-device': key, origin: site.origin },
    ...(fields ? { method: 'POST', body: new URLSearchParams(fields) } : {})
  });
  for (const [i, slug] of ['older', 'published', 'revised'].entries()) {
    assert.equal((await request('/studio', { slug, number: String(i + 1), title: slug,
      body: 'Chapter prose', revision: '', intent: i ? 'publish' : 'draft' })).status, 303);
  }
  await close();
  for (const slug of ['older', 'revised']) {
    const path = join(root, 'Library', slug + '.json');
    const record = JSON.parse(await readFile(path, 'utf8'));
    delete record.localDraftSavedAt;
    record.draft.body = 'Private edit ' + slug;
    await writeFile(path, JSON.stringify(record));
  }
  site = await startLocal(root, key);
  const shelf = await (await request('/local')).text();
  assert.doesNotMatch(shelf, /Continue writing|Private edit|chapter=older/);
  assert.ok(shelf.includes('href="/local/drafts"'));
  assert.equal((await request('/local/continue-writing')).headers.get('location'), '/local/drafts');
  const list = await (await request('/local/drafts')).text();
  assert.doesNotMatch(list, /chapter=published|Private edit/);
  for (const slug of ['older', 'revised']) {
    const path = '/studio?chapter=' + slug;
    assert.ok(list.includes('href="' + path + '"'));
    assert.ok((await (await request(path)).text()).includes('Private edit ' + slug));
  }
  assert.equal((await request('/studio', { slug: 'new', number: '4', title: 'New',
    body: 'New prose', revision: '', intent: 'draft' })).status, 303);
  assert.equal((await request('/local/continue-writing')).headers.get('location'), '/studio?chapter=new');
  const mixed = await (await request('/local/drafts')).text();
  assert.match(mixed, /chapter=new.*Other drafts.*chapter=older/s);
});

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
  const shelfDir = join(root, 'Downloads');
  const original = join(shelfDir, id + '.booksite');
  const damaged = Buffer.from('damaged download');
  await writeFile(original, damaged);
  const edition = await add(other);
  assert.notEqual(edition, id);
  assert.match(await (await get('/local')).text(), /Damaged copy/);
  const unavailable = await get('/novels/~' + id);
  assert.equal(unavailable.status, 500);
  const recovery = await unavailable.text();
  assert.match(recovery, /Open the same edition again/);
  assert.ok(recovery.includes('href="/novels/~' + id + '">Try again'));
  assert.match(recovery, /href="\/local"/);
  assert.deepEqual(await Promise.all([add(data), add(data)]), [id, id]);
  assert.deepEqual(await readFile(original), damaged);
  assert.equal((await readdir(shelfDir)).length, 3, 'one preserved original, one repair and one other edition');
  assert.match(await (await get('/novels/~' + edition + '/read/second')).text(), /Updated text/);
  assert.equal(await add(data), id);
  assert.equal((await readdir(shelfDir)).length, 3);
  const repaired = (await readdir(shelfDir)).find(name => name.startsWith(id + '.') && name !== id + '.booksite');
  await writeFile(join(shelfDir, repaired), 'second fault');
  assert.match(await (await get('/local')).text(), /Damaged copy/);
  assert.equal(await add(data), id);
  assert.equal(await readFile(join(shelfDir, repaired), 'utf8'), 'second fault');
  const old = key;
  await close();
  key = randomBytes(32).toString('hex');
  site = await startLocal(root, key, 0, { ffmpeg });
  assert.equal((await get('/studio', { 'x-booksite-device': old })).status, 403);
  assert.match(await (await get(editor + '?chapter=first')).text(), /Later private edit/);
  const current = (await (await get(editor + '?chapter=first')).text()).match(/name="revision" value="([^"]+)"/)[1];
  await save('first', '1', 'Private after restart', 'draft', current);
  const firstPath = editor + '?chapter=first';
  const draft = (await (await get(firstPath)).text()).match(/name="revision" value="([^"]+)"/)[1];
  const fork = await post(firstPath + '&alternative=fork', { name: 'Option', revision: draft, from: 'saved' });
  assert.equal(fork.status, 303);
  const option = new URL(fork.headers.get('location'), site.origin).searchParams.get('right');
  const comparison = firstPath + '&view=alternatives&left=draft&right=' + option;
  const right = (await (await get(comparison)).text())
    .split('name="id" value="' + option + '"')[1].match(/name="revision" value="([^"]+)"/)[1];
  const revisedDraft = 'Private after restart, revised';
  const combined = await post(comparison + '&alternative=save-all', {
    'left-id': 'draft', 'left-revision': draft, 'left-body': revisedDraft,
    'right-id': option, 'right-revision': right, 'right-name': 'Option', 'right-body': 'Private ending',
    revision: draft, name: 'Joined option', body: 'Private opening\n\nEnding <joined>'
  });
  assert.equal(combined.status, 303);
  const joined = combined.headers.get('location');
  const verifyVersions = async () => {
    const sources = await (await get(comparison)).text();
    assert.match(sources, /Left text<textarea[^>]*>Private after restart, revised<\/textarea>/);
    assert.match(sources, /Right text<textarea[^>]*>Private ending<\/textarea>/);
    assert.match(await (await get(joined)).text(), /Right text<textarea[^>]*>Private opening\n\nEnding &lt;joined&gt;<\/textarea>/);
    assert.equal(await (await get('/novels/book?download=booksite')).text(), await data.text());
  };
  await verifyVersions();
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

  const verifyShort = ffmpeg && await publishShort(site.origin, key, get);

  // Restore only the two documented folders to a new home, with a fresh device key.
  await close();
  const scratch = await mkdtemp(join(tmpdir(), 'booksite-restore-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const restored = join(scratch, 'restored');
  if (packagedRestore) {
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
  site = await startLocal(restored, key, 0, { ffmpeg });
  assert.equal((await get('/studio', { 'x-booksite-device': previous })).status, 403);
  assert.equal((await get('/local/continue-writing', { 'x-booksite-device': previous })).status, 403);
  assert.equal((await get(joined, { 'x-booksite-device': previous })).status, 403);
  await verifyVersions();
  assert.equal((await post('/local/continue-writing', {})).status, 405);
  await resume(editor + '?chapter=first');
  assert.match(await (await get(editor + '?chapter=first')).text(), /Private after restart/);
  assert.deepEqual(Buffer.from(await (await get(photo)).arrayBuffer()), bytes);
  if (verifyShort) await verifyShort();
  const publicChapter = await (await get('/novels/book/read/first')).text();
  assert.match(publicChapter, /Reader copy &lt;script&gt;/);
  assert.doesNotMatch(publicChapter, /Private after restart|Private ending|Private opening|Joined option/);
  const shelf = await (await get('/local')).text();
  assert.ok(shelf.includes('href="/local/continue-writing">Continue writing</a>'));
  assert.doesNotMatch(shelf, /Private after restart|\?chapter=first/);
  assert.match(shelf, /href="\/novels\/book"><strong>Local book/);
  assert.match(shelf, new RegExp('href="/novels/~' + id + '"'));
  assert.deepEqual(await readFile(join(restored, 'Downloads', id + '.booksite')), damaged);
  assert.equal(await readFile(join(restored, 'Downloads', repaired), 'utf8'), 'second fault');
  assert.doesNotMatch(shelf, /Damaged copy/);
  assert.equal(shelf.split('href="/novels/~' + id + '"').length - 1, 1);
  assert.match(shelf, /data-shelf-search="books" hidden/);
  assert.match(shelf, /data-resume="book\/first book\/second /);
  assert.doesNotMatch(shelf, /book\/third|Later private edit|Entirely private chapter|Choose Download novel/);
  await rename(join(restored, 'Downloads', id + '.booksite'), join(restored, 'retained-damaged-copy'));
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
      for (const [width, colorScheme, operation] of [[320, 'dark', 'setItem'], [1280, 'light', 'getItem']]) {
        const page = await context.newPage();
        page.setDefaultTimeout(4000);
        await page.setViewportSize({ width, height: 640 });
        await page.emulateMedia({ colorScheme });
        const logs = [];
        page.on('console', message => {
          if (message.type() === 'error' && message.text().startsWith('Booksite storage')) logs.push(message.text());
        });
        await page.addInitScript(method => {
          if (method === 'getItem') localStorage.setItem('sdh-last-chapter', 'prior/second');
          const original = Storage.prototype[method];
          Storage.prototype[method] = function (...args) {
            if (this === localStorage && !window.recovered)
              throw new DOMException('private diagnostic', 'QuotaExceededError');
            return original.apply(this, args);
          };
        }, operation);
        await page.goto('/novels/book/read/first');
        const alert = page.getByRole('alert').filter({ hasText: 'ERROR' });
        await alert.waitFor();
        if (operation === 'getItem') {
          assert.equal(await page.evaluate(() => {
            window.recovered = true;
            try { return localStorage.getItem('sdh-last-chapter'); }
            finally { window.recovered = false; }
          }), 'prior/second');
        }
        const record = await page.evaluate(() => JSON.parse(sessionStorage.getItem('booksite-last-storage-error')));
        assert.equal(record.action, operation === 'setItem' ? 'write' : 'read');
        assert.ok((await alert.innerText()).includes(record.id));
        assert.equal(logs.length, 1);
        assert.doesNotMatch(JSON.stringify([record, logs]), /private diagnostic|book\/first|sdh-|novels/);
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await alert.getByRole('button', { name: 'Dismiss' }).click();
        // A newly failed preference write is separate from the initial bookmark write.
        const theme = page.locator('[data-reading-theme]');
        await theme.selectOption('ink');
        if (operation === 'setItem') {
          assert.equal(logs.length, 2);
          assert.ok(!(await alert.innerText()).includes(record.id));
          await alert.getByRole('button', { name: 'Dismiss' }).click();
        }
        const expected = operation === 'setItem' ? 2 : 1;
        await theme.selectOption('device');
        assert.equal(await alert.count(), 0);
        assert.equal(logs.length, expected);
        await page.evaluate(() => { window.recovered = true; });
        await page.locator('[data-reading-theme]').selectOption('paper');
        assert.equal(await page.evaluate(() => localStorage.getItem('sdh-theme')), 'paper');
        // A browser policy can also deny the separate diagnostic store.
        await page.addInitScript(() => Object.defineProperty(window, 'sessionStorage', {
          get() { throw new DOMException('private diagnostic', 'SecurityError'); }
        }));
        await page.reload();
        await alert.waitFor();
        assert.match(await alert.innerText(), /Session log unavailable.*[a-f0-9]{12}/);
        assert.equal(logs.length, expected + 1);
        assert.doesNotMatch(logs.join(' '), /private diagnostic|book\/first|sdh-|novels/);
        await page.close();
      }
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
        assert.equal((await page.locator('[data-chapter-editor] [name=body]').inputValue()).trim(), revisedDraft);
        await page.goto('/local');
        await page.getByRole('link', { name: 'Continue reading' }).click();
        assert.equal(new URL(page.url()).pathname, chapter);
        await page.locator('[data-reader]').waitFor();
        // Simulate stale progress after leaving the reader that records it.
        await page.goto('/local');
        await page.evaluate(() => localStorage.setItem('sdh-last-chapter', 'book/third'));
        await page.reload();
        assert(await page.locator('[data-resume]').isHidden());
        assert.equal(await page.locator('[data-resume]').getAttribute('href'), null);
        await page.close();
      }
      // A downloaded edition and its original share chapter slugs, not progress.
      const tab = await context.newPage();
      tab.setDefaultTimeout(5000);
      const positions = new Map();
      let originalPosition;
      for (const [book, width] of [['/novels/book', 1280], [path, 360]]) {
        await tab.setViewportSize({ width, height: 800 });
        if (positions.size) {
          // Let layout and the scroll handler finish before leaving the original.
          await tab.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
          assert.equal(await tab.evaluate(() => localStorage.getItem('sdh-reading-position')),
            originalPosition);
        }
        await tab.goto(book + '/read/first');
        const anchor = await tab.locator('.prose p[data-passage]').first().getAttribute('id');
        await tab.goto(book + '/read/first#' + anchor);
        await tab.waitForFunction(id => localStorage.getItem('sdh-reading-position')?.includes('#' + id + '#'), anchor);
        if (!positions.size) originalPosition = await tab.evaluate(() => localStorage.getItem('sdh-reading-position'));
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

for (const mode of ['--self-test', '--recovery'])
test('native ' + mode + ' uses a separate loopback listener and device key', { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'booksite-port-'));
  // Occupy the ordinary port when no desktop app is already listening.
  const listener = createServer();
  try {
    await once(listener.listen(41873, '127.0.0.1'), 'listening');
    t.after(() => listener.close());
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
  }
  const child = spawn(process.execPath, [fileURLToPath(new URL('../local-app/local.mjs', import.meta.url)), root, mode],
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
  const peerKey = randomBytes(32).toString('hex');
  const peer = await startLocal(join(root, 'peer'), peerKey);
  try {
    const open = (target, device) => fetch(target, { headers: { 'x-booksite-device': device } });
    assert.equal((await open(url, peerKey)).status, 403);
    assert.equal((await open(peer.origin + '/studio', key)).status, 403);
    assert.equal((await open(peer.origin + '/studio', peerKey)).status, 200);
    assert.equal((await open(url, key)).status, 200);
  } finally {
    await new Promise(done => peer.server.close(done));
  }
  child.stdin.end();
  assert.equal((await exited)[0], 0);
});

test('local registration rejects cross-origin, duplicates and wrong passwords without replacing access', async t => {
  const home = await mkdtemp(join(tmpdir(), 'booksite-account-'));
  const key = randomBytes(32).toString('hex');
  const { server, origin } = await startLocal(home, key);
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  });
  const password = randomBytes(12).toString('hex') + '!';
  const fields = { handle: 'SampleUser', key: password, confirm: password };
  const post = (data, path = '/account/create', source = origin) => fetch(origin + path, {
    method: 'POST', headers: { 'x-booksite-device': key, origin: source },
    redirect: 'manual', body: new URLSearchParams(data)
  });
  assert.equal((await post(fields, undefined, 'https://other.invalid')).status, 403);
  assert.equal((await post({ ...fields, handle: 'Owner' })).status, 400);
  assert.equal((await post({ ...fields, confirm: 'wrong' })).status, 400);
  assert.equal((await post({ ...fields, key: 'short', confirm: 'short' })).status, 400);
  const created = await post(fields);
  assert.equal(created.status, 303);
  assert.match(created.headers.get('set-cookie'), /HttpOnly/);
  const saved = await readFile(join(home, 'Library', '.community', 'accounts', 'sampleuser.json'), 'utf8');
  assert.ok(!saved.includes(password));
  assert.match(JSON.parse(saved).keyHash, /^scrypt-v1:/);
  assert.equal((await post({ handle: 'sampleuser', key: password+'x', confirm: password+'x' })).status, 409);
  assert.equal((await post({ ...fields, key: password+'x' }, '/account')).status, 401);
  const login = await post(fields, '/account');
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const reset = await post({ handle: fields.handle, intent: 'reset' }, '/studio/accounts');
  assert.equal(reset.status, 201);
  const accessKey = /<code>([a-zA-Z0-9_-]{32})<\/code>/.exec(await reset.text())[1];
  const profile = await fetch(origin + '/account/profile', { headers: { 'x-booksite-device': key, cookie } });
  assert.equal(profile.status, 401);
  assert.equal((await post(fields, '/account')).status, 401);
  assert.equal((await post({ handle: fields.handle, key: accessKey }, '/account')).status, 303);
});
