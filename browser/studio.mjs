import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { createBooksite } from '../server.mjs';

async function checkDraftCopyKeys(page) {
  const form = page.locator('[data-chapter-editor]');
  const editor = form.getByLabel('Chapter text');
  const original = await editor.inputValue();
  await form.evaluate(node => {
    node.dataset.submits = '0';
    node.countSubmit = event => {
      event.preventDefault();
      node.dataset.submits = String(Number(node.dataset.submits) + 1);
    };
    node.addEventListener('submit', node.countSubmit, true);
  });
  for (const [field, key] of [[form.getByLabel('Title', { exact: true }), 'Enter'],
    [editor, 'Control+s'], [editor, 'Meta+s']]) {
    await field.press(key);
    assert.equal(await form.getAttribute('data-submits'), '0', key);
    assert.ok(await page.evaluate(() => document.activeElement.closest('.notice')
      ?.querySelector('[data-discard-draft-copy]') != null));
    assert.equal(await editor.inputValue(), original);
  }
  await form.evaluate(node => node.removeEventListener('submit', node.countSubmit, true));
  assert.equal(await form.locator('[value="draft"]').getAttribute('aria-keyshortcuts'), null);
}

async function checkStudioError(page, action, reason) {
  const alert = page.locator('[data-form-result][role="alert"]');
  await alert.getByText('ERROR', { exact: true }).waitFor({ timeout: 2500 });
  const logged = await page.evaluate(() => JSON.parse(localStorage.getItem('booksite-last-save-error')));
  assert.deepEqual(Object.keys(logged).sort(), ['action', 'build', 'causes', 'id', 'postcondition', 'reason', 'recovery', 'rollback', 'stage', 'utc']);
  assert.equal(logged.action, action);
  assert.equal(logged.reason, reason);
  assert.match(logged.id, /^[a-f0-9]{12}$/);
  assert.ok(Number.isFinite(Date.parse(logged.utc)));
  assert.ok((await alert.innerText()).includes(logged.id));
  await page.evaluate(() => window.scrollTo(0, 0));
  const box = await alert.boundingBox();
  assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= page.viewportSize().width &&
    box.y + box.height <= page.viewportSize().height);
  await alert.getByRole('button', { name: 'Dismiss' }).click();
  assert.equal(await alert.count(), 0);
}

test('refused passage insertion reports the error without logging or changing prose', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: `
    <div data-comparison-chapter="chapter">
      <section><textarea maxlength="200" data-comparison-text="a">private passage</textarea>
        <button data-copy-selection hidden>Copy</button></section>
      <section><textarea maxlength="200" data-comparison-text="b">earlier typing</textarea></section>
      <span data-copy-status></span>
    </div>` }));
  await page.goto('http://localhost/studio');
  await page.addScriptTag({ content: await readFile(new URL('../site.js', import.meta.url), 'utf8') });
  await page.evaluate(() => {
    document.execCommand = () => { throw new Error('private detail'); };
    document.querySelector('textarea').select();
  });
  await page.getByRole('button', { name: 'Copy' }).click();
  const alert = page.getByRole('alert');
  assert.match(await alert.innerText(), /ERROR[\s\S]*paste/);
  const record = await page.evaluate(() => JSON.parse(sessionStorage.getItem('booksite-last-comparison-error')));
  assert.equal(record?.action, 'insert');
  assert.deepEqual(Object.keys(record).sort(), ['action', 'id', 'utc']);
  assert.match(record.id, /^[a-f0-9]{12}$/);
  assert.ok((await alert.innerText()).includes(record.id));
  assert.equal(await page.locator('textarea').last().inputValue(), 'earlier typing');
  assert.deepEqual(errors, ['Booksite comparison ' + JSON.stringify(record)]);
});

test('comparison position failures are visible, private and recoverable', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const faults = [];
  page.on('pageerror', error => faults.push(error.message));
  const script = await readFile(new URL('../site.js', import.meta.url), 'utf8');
  await page.route('http://localhost/**', route => route.request().url().endsWith('/site.js')
    ? route.fulfill({ contentType: 'application/javascript', body: script })
    : route.fulfill({ contentType: 'text/html', body: `
      <input type="checkbox" data-sync-comparison>
      <div data-comparison-chapter="private-slug">
        <textarea data-comparison-text="draft">private text</textarea>
        <textarea data-comparison-text="alternative">other text</textarea>
      </div><script src="/site.js"></script>` }));
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('booksite-comparison-position'))
      sessionStorage.setItem('booksite-comparison-position', '{bad json');
  });
  await page.goto('http://localhost/studio');
  const error = page.locator('[data-storage-error]');
  assert.equal(await error.count(), 1);
  assert.match(await error.innerText(), /comparison position/i);
  await page.getByRole('button', { name: 'Dismiss' }).click();
  // Seed after pagehide so the outgoing document cannot repair the bad data.
  await page.addInitScript(() => {
    if (!window.name) return;
    sessionStorage.setItem('booksite-comparison-position', window.name);
    window.name = '';
  });
  const seed = async state => {
    await page.evaluate(value => { window.name = JSON.stringify(value); }, state);
    await page.reload();
  };
  const chapter = '/studio?chapter=private-slug';
  const good = { top: 0, start: 2, end: 7 };
  for (const bad of [{ ...good, start: -1 }, { ...good, end: 99 },
    { ...good, start: 8 }, { ...good, end: 3.5 }, { ...good, top: 'private' }]) {
    await seed({ chapter, positions: { draft: good, alternative: bad, hidden: good }, together: true });
    assert.match(await error.innerText(), /comparison position.*Reselect the passage/i);
    assert.doesNotMatch(await error.innerText(), /free space/i);
    assert.deepEqual(await page.locator('textarea').evaluateAll(fields =>
      fields.map(f => [f.selectionStart, f.selectionEnd])), [[2, 7], [0, 0]]);
    const log = await page.evaluate(() => sessionStorage.getItem('booksite-last-storage-error'));
    assert.equal(JSON.parse(log).cause, 'format');
    assert.doesNotMatch(log, /private|other text/);
    await error.getByRole('button').click();
  }
  await page.reload();
  assert.equal(await error.count(), 0);
  const repaired = await page.evaluate(() => JSON.parse(sessionStorage.getItem('booksite-comparison-position')));
  assert.deepEqual(repaired.positions.hidden, good);
  assert.deepEqual(repaired.positions.draft, good);
  assert.equal(repaired.together, true);
  for (const state of [null, [], { chapter, positions: [] }, { chapter, positions: {}, together: 'yes' }]) {
    await seed(state);
    assert.equal(await error.count(), 1);
  }
  await seed({ chapter: 'different chapter', positions: { draft: good }, together: true });
  assert.equal(await error.count(), 0);
  assert.equal(await page.locator('[data-sync-comparison]').isChecked(), false);
  await page.reload();
  assert.equal(await error.count(), 0);
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'booksite-comparison-position') throw new Error('private error');
      return original.call(this, key, value);
    };
    window.restoreStorage = () => { Storage.prototype.setItem = original; };
  });
  await page.locator('[data-sync-comparison]').check();
  assert.equal(await error.count(), 1);
  const record = await page.evaluate(() => sessionStorage.getItem('booksite-last-storage-error'));
  assert.equal(JSON.parse(record).action, 'comparison-write');
  assert.doesNotMatch(record, /private|other text/);
  await page.evaluate(() => window.restoreStorage());
  await error.getByRole('button').click();
  const sync = page.locator('[data-sync-comparison]');
  await sync.uncheck();
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key !== 'booksite-comparison-position') set.call(this, key, value);
    };
    window.restoreStorage = () => { Storage.prototype.setItem = set; };
  });
  await sync.check();
  assert.equal(await error.count(), 1);
  const dropped = await page.evaluate(() => JSON.parse(sessionStorage.getItem('booksite-last-storage-error')));
  assert.equal(dropped.cause, 'readback');
  assert.equal(dropped.action, 'comparison-write');
  assert.notEqual(dropped.id, JSON.parse(record).id);
  assert.doesNotMatch(JSON.stringify(dropped), /private|other text/);
  await page.evaluate(() => window.restoreStorage());
  await page.reload();
  assert.equal(await sync.isChecked(), true);
  assert.equal(await error.count(), 0);

  // Deny only the initial read. Page exit must not save defaults over a
  // selection that could not be restored, even when access has returned.
  const draft = page.locator('[data-comparison-text="draft"]');
  await draft.evaluate(field => field.setSelectionRange(2, 7));
  await page.addInitScript(() => {
    if (sessionStorage.getItem('fault-injected')) return;
    sessionStorage.setItem('fault-injected', '1');
    const get = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      if (key === 'booksite-comparison-position' && this === sessionStorage && !window.readable)
        throw new Error('private storage failure');
      return get.call(this, key);
    };
  });
  await page.reload();
  assert.equal(await error.count(), 1);
  const diagnostic = await page.evaluate(() => sessionStorage.getItem('booksite-last-storage-error'));
  assert.equal(JSON.parse(diagnostic).action, 'comparison-read');
  assert.doesNotMatch(diagnostic, /private|other text/);
  await draft.focus();
  await draft.blur();
  await page.evaluate(() => { window.readable = true; });
  await page.reload();
  assert.equal(await sync.isChecked(), true);
  assert.deepEqual(await draft.evaluate(el => [el.selectionStart, el.selectionEnd]), [2, 7]);
  assert.equal(await error.count(), 0);

  // A denial during an already restored session must block just that save.
  const before = await page.evaluate(() => {
    const get = Storage.prototype.getItem;
    const key = 'booksite-comparison-position';
    window.positionBytes = () => get.call(sessionStorage, key);
    Storage.prototype.getItem = function (name) {
      if (this === sessionStorage && name === key) throw new Error('private');
      return get.call(this, name);
    };
    window.restoreStorage = () => { Storage.prototype.getItem = get; };
    return window.positionBytes();
  });
  await sync.uncheck();
  assert.equal(await page.evaluate(() => window.positionBytes()), before);
  assert.match(await error.innerText(), /could not read your comparison position/i);
  await page.evaluate(() => window.restoreStorage());
  await page.reload();
  assert.equal(await sync.isChecked(), false);
  assert.equal(await error.count(), 0);
  assert.deepEqual(faults, []);
});

const divider = scope => scope.locator('.prose').getByRole('separator');
const sealPattern = scope => scope.locator('.chapter-seal').evaluate(node =>
  Array.from(node.children, cell => cell.tagName === 'B' ? '1' : '0').join(''));
const dividerShape = locator => locator.evaluate(node => {
  const mark = getComputedStyle(node, '::after');
  return [mark.borderTopStyle, mark.borderLeftWidth, mark.transform];
});

async function openChapterStudio(t) {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-scenes-'));
  const ownerToken = randomBytes(24).toString('base64url');
  const listener = createServer();
  let browser;
  t.after(async () => {
    await browser?.close();
    if (listener.listening) await new Promise(resolve => listener.close(resolve));
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  await once(listener.listen(0, '127.0.0.1'), 'listening');
  const origin = 'http://127.0.0.1:' + listener.address().port;
  const site = createBooksite({ directory, origin, ownerToken, allowLoopbackPreview: true });
  listener.on('request', site.listeners('request')[0]);
  browser = await chromium.launch();
  const context = await browser.newContext({ baseURL: origin, httpCredentials: { username: 'owner', password: ownerToken, origin },
    viewport: { width: 360, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(4000);
  await page.goto('/studio');
  return {page, origin, context};
}

test('interrupted manuscript preview still warns before leaving', async t => {
  const { page } = await openChapterStudio(t);
  await page.getByRole('link', { name: 'Manage novels' }).click();
  await page.getByRole('link', { name: 'Import manuscript', exact: true }).click();
  await page.getByLabel('New novel slug').fill('return');
  await page.getByLabel('Novel title').fill('Return');
  const source = page.locator('textarea[name=source]');
  await source.fill('Prologue\n\nEarlier draft.');
  const preview = page.getByRole('button', { name: 'Preview manuscript' });
  await page.route('**/*view=import-manuscript', route => route.abort('aborted'), { times: 1 });
  await Promise.all([page.waitForEvent('requestfailed', r => r.method() === 'POST'), preview.click()]);
  assert.ok(await page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))));
  assert.equal(await source.inputValue(), 'Prologue\n\nEarlier draft.');
  await preview.click();
  await page.locator('[name=proof]').waitFor({ state: 'attached' });
  assert.equal(await source.inputValue(), 'Prologue\n\nEarlier draft.');
});

test('pending manuscript files cannot preview old text and cancellation preserves the previous draft', async t => {
  const {page} = await openChapterStudio(t);
  await page.getByRole('link', {name:'Manage novels'}).click();
  await page.getByRole('link', {name:'Import manuscript', exact:true}).click();
  await page.getByLabel('New novel slug').fill('novel');
  await page.getByLabel('Novel title').fill('Novel');
  const source = page.locator('textarea[name=source]');
  await source.fill('Prologue\n\nEarlier draft.');
  const posts = [];
  page.on('request', request => { if (request.method() === 'POST') posts.push(request.url()); });
  await page.evaluate(() => {
    File.prototype.arrayBuffer = () => new Promise((_, reject) => { window.failImport = reject; });
  });
  await page.getByLabel('Load manuscript files').setInputFiles({
    name:'slow.txt', mimeType:'text/plain', buffer:Buffer.from('Unreviewed')
  });
  await page.getByRole('button', {name:'Preview manuscript'}).click();
  const cancel = page.getByRole('button', {name:'Cancel import'});
  assert.ok(await cancel.evaluate(button => button === document.activeElement));
  assert.equal(posts.length, 0);
  await page.keyboard.press('Enter');
  await page.evaluate(() => window.failImport(new Error('late read')));
  assert.equal(await source.inputValue(), 'Prologue\n\nEarlier draft.');
  assert.equal(await page.locator('[data-import-error]').count(), 0);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('booksite-last-import-error')), null);
  await page.getByRole('button', {name:'Preview manuscript'}).click();
  await page.locator('[name=proof]').waitFor({state:'attached'});
  assert.equal(posts.length, 1);
});

test('superseded manuscript reads cannot block saving or overwrite the replacement', async t => {
  const {page} = await openChapterStudio(t);
  const picker = page.getByLabel('Load manuscript file');
  const editor = page.getByLabel('Chapter text');
  await page.getByLabel('Chapter URL slug').fill('replacement');
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      if (!this.name.startsWith('slow')) return read.call(this);
      return new Promise(resolve => {
        window[this.name] = () => resolve(new TextEncoder().encode('Old text').buffer);
      });
    };
  });
  const pick = name => picker.setInputFiles({name, mimeType:'text/plain', buffer:Buffer.from('Replacement')});
  await pick('slow1.txt');
  await pick('current.txt');
  await page.getByText(/File loaded into the editor/).waitFor();
  assert.equal(await editor.inputValue(), 'Replacement');
  await editor.press('Control+s');
  await page.getByText('Draft saved.', {exact:true}).waitFor();
  await pick('slow2.txt');
  await page.evaluate(() => window['slow1.txt']());
  await editor.fill('More typing');
  await editor.press('Control+s');
  await page.getByText(/Wait for the file to load/).waitFor();
  await page.getByRole('button', {name:'Cancel import'}).press('Enter');
  assert.equal(await picker.inputValue(), '');
  await page.evaluate(() => window['slow2.txt']());
  assert.equal(await editor.inputValue(), 'More typing');
  await editor.press('Control+s');
  await page.getByText('Draft saved.', {exact:true}).waitFor();
  await page.reload();
  assert.equal(await editor.inputValue(), 'More typing');
});

test('manuscript read failure has a private reference and a keyboard retry', async t => {
  const {page} = await openChapterStudio(t);
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  const picker = page.getByLabel('Load manuscript file');
  const editor = page.getByLabel('Chapter text');
  await editor.fill('Private words');
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      File.prototype.arrayBuffer = read;
      return Promise.reject(new DOMException('Private words private-title.txt', 'NotReadableError'));
    };
  });
  const file = {name:'private-title.txt', mimeType:'text/plain', buffer:Buffer.from('Recovered')};
  await picker.setInputFiles(file);
  const alert = page.locator('[data-import-error][role=alert]');
  await alert.waitFor();
  assert.equal(await editor.inputValue(), 'Private words');
  const record = await page.evaluate(() => JSON.parse(sessionStorage.getItem('booksite-last-import-error')));
  assert.ok((await alert.innerText()).includes(record.id));
  assert.deepEqual(record.causes, ['NotReadableError']);
  assert.ok(errors.some(item => item.includes(record.id)));
  assert.doesNotMatch(errors.join('') + JSON.stringify(record), /private words|private-title/i);
  await page.keyboard.press('Escape');
  assert.equal(await alert.count(), 0);
  page.once('dialog', dialog => dialog.accept());
  await picker.setInputFiles(file);
  await page.getByText(/File loaded into the editor/).waitFor();
  assert.equal(await editor.inputValue(), 'Recovered');
});

test('late clipboard denial cannot select over resumed typing or steal another field', async t => {
  const {page, origin} = await openChapterStudio(t);
  await page.route(origin + '/studio', route => route.abort('connectionreset'));
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {value: {writeText() {
      return new Promise((_, reject) => { window.deny = () => reject(new Error()); });
    }}});
  });
  const body = page.getByLabel('Chapter text');
  await page.getByLabel('Chapter URL slug').fill('delayed-copy');
  await body.fill('Original');
  await body.press('Control+s');
  const alert = page.locator('[data-save-status][role=alert]');
  const copy = alert.getByRole('button', {name:'Copy chapter text'});
  await copy.click();
  await body.press('Control+End');
  await page.keyboard.type(' and more');
  await page.evaluate(() => window.deny());
  await page.keyboard.type('!');
  assert.equal(await body.inputValue(), 'Original and more!');
  await alert.getByText(/Copy blocked/).waitFor();

  await copy.click();
  const title = page.getByLabel('Title', {exact:true});
  await title.focus();
  await page.evaluate(() => window.deny());
  assert.equal(await title.evaluate(el => el === document.activeElement), true);
  assert.equal(await body.inputValue(), 'Original and more!');
  assert.equal(await page.evaluate(() => window.dispatchEvent(new Event('beforeunload', {cancelable:true}))), false);
});

test('copy unsaved chapter text after a lost reply without sending a second request', async t => {
  const {page, origin} = await openChapterStudio(t);
  let posts = 0;
  await page.route(origin + '/studio', route => { posts++; return route.abort('connectionreset'); });
  await page.evaluate(() => {
    window.copies = [];
    Object.defineProperty(navigator, 'clipboard', {value: {async writeText(value) {
      if (window.copies.length) throw new DOMException('Private detail', 'NotAllowedError');
      window.copies.push(value);
    }}});
  });
  const body = page.getByLabel('Chapter text');
  await page.getByLabel('Chapter URL slug').fill('recovery');
  await body.fill('Submitted text');
  await body.press('Control+s');
  const alert = page.locator('[data-save-status][role=alert]');
  await alert.waitFor();
  assert.deepEqual(await page.evaluate(() => window.copies), []);
  const latest = '  Newer writing\n第二行  ';
  await body.fill(latest);
  const copy = alert.getByRole('button', {name:'Copy chapter text'});
  await copy.press('Enter');
  await alert.getByText('Chapter text copied.').waitFor();
  assert.deepEqual(await page.evaluate(() => window.copies), [latest]);
  await page.setViewportSize({width:1280,height:800});
  await body.fill('Latest after denial');
  assert.doesNotMatch(await alert.innerText(), /Chapter text copied/);
  await copy.click();
  await alert.getByText(/Copy blocked/).waitFor();
  assert.deepEqual(await body.evaluate(el => [el.selectionStart, el.selectionEnd]), [0, 'Latest after denial'.length]);
  assert.doesNotMatch(await alert.innerText(), /Private detail|Latest after denial/);
  assert.equal(await page.evaluate(() => window.dispatchEvent(new Event('beforeunload', {cancelable:true}))), false);
  assert.equal(posts, 1);
  assert.equal(await body.inputValue(), 'Latest after denial');
});

test('lost save acknowledgement retains a private reference even when storage silently drops writes', async t => {
  const {page, origin} = await openChapterStudio(t);
  const messages = [];
  page.on('console', m => {
    if (m.type() === 'error' && m.text().startsWith('Booksite save ')) messages.push(m.text().slice(14));
  });
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {};
  });
  const body = page.getByLabel('Chapter text');
  await page.getByLabel('Chapter URL slug').fill('private-slug');
  await body.fill('Private manuscript.');
  await page.route(origin + '/studio', route => route.abort('connectionreset'));
  await body.press('Control+s');
  const alert = page.locator('[data-save-status][role=alert]');
  await alert.waitFor();
  const message = await alert.innerText();
  assert.match(message, /local error log could not be saved/);
  assert.equal(messages.length, 1);
  const record = JSON.parse(messages[0]);
  assert.match(record.id, /^[a-f0-9]{12}$/);
  assert.ok(message.includes(record.id));
  assert.match(record.build, /^[a-f0-9]{16}$/);
  assert.equal(record.action, 'draft');
  assert.equal(record.postcondition, 'unconfirmed');
  assert.equal(record.logFailure, 'readback');
  assert.equal(record.stage, 'request');
  assert.deepEqual(record.causes, ['TypeError']);
  assert.doesNotMatch(messages[0], /private-slug|manuscript|localhost|127\.0\.0\.1/i);
  assert.equal(await body.inputValue(), 'Private manuscript.');
  await body.press('Control+a');
  await page.keyboard.press('Shift+Escape');
  assert.equal(await alert.count(), 1);
  await body.evaluate(node => node.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true, isComposing:true})));
  assert.equal(await alert.count(), 1);
  await page.keyboard.press('Escape');
  assert.equal(await alert.count(), 0);
  assert.ok(await body.evaluate(node => node === document.activeElement &&
    node.selectionStart === 0 && node.selectionEnd === node.value.length));
  await page.unroute(origin + '/studio');
  await body.press('Control+s');
  await page.getByText('Draft saved.', {exact:true}).waitFor();
  await page.reload();
  assert.equal(await body.inputValue(), 'Private manuscript.');
  assert.equal(messages.length, 1);
});

test('chapter shortcuts save metadata privately and restore the active field', async t => {
  const {page, origin} = await openChapterStudio(t);
  const form = page.locator('[data-chapter-editor]');
  const title = form.locator('[name=title]');
  await form.locator('[name=slug]').fill('shortcut');
  await form.locator('[name=body]').fill('Private chapter.');
  const intents = [];
  page.on('request', request => {
    if (request.method() === 'POST') intents.push(new URLSearchParams(request.postData()).get('intent'));
  });
  for (const [index,field] of ['title','number','illustration','opening','publish'].entries()) {
    await page.setViewportSize({width:index % 2 ? 1280 : 360, height:800});
    await title.fill('Chapter ' + index);
    const target = form.locator(field === 'publish' ? 'button[value=publish]' : '[name=' + field + ']');
    await target.focus();
    if (field === 'title') await title.evaluate(el => el.setSelectionRange(2,5));
    const before = await form.locator('[name=revision]').inputValue();
    await target.press(index === 1 ? 'Meta+s' : 'Control+s');
    await page.waitForFunction(old =>
      document.querySelector('[data-chapter-editor] [name=revision]').value !== old, before);
    if (field === 'title') assert.deepEqual(await title.evaluate(el => [el.selectionStart,el.selectionEnd]),[2,5]);
    if (field !== 'publish') assert.ok(await target.evaluate(el => document.activeElement === el));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  assert.deepEqual(intents, Array(5).fill('draft'));
  await page.reload();
  assert.equal(await title.inputValue(), 'Chapter 4');
  assert.equal((await fetch(origin + '/read/shortcut')).status,404);
});

test('interrupted alternative saves keep the leave warning until the author recovers', {timeout: 30000}, async t => {
  const { page } = await openChapterStudio(t);
  await page.getByLabel('Chapter URL slug').fill('hold');
  await page.getByLabel('Title', { exact: true }).fill('Hold');
  await page.getByLabel('Chapter text').fill('Original');
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await page.getByText('Draft saved.', { exact: true }).waitFor();
  await page.getByRole('link', { name: 'Chapter alternatives' }).click();
  for (const name of ['West', 'East']) {
    await page.getByLabel('New alternative name').fill(name);
    await page.locator('form[action$="alternative=fork"] button[type=submit]').click();
  }
  const panes = page.locator('[data-alternative-editor] textarea');
  const guarded = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  const results = [];
  const interrupt = async selector => {
    assert.ok(await guarded());
    await page.route('**/*alternative=save*', route => route.abort('aborted'), { times: 1 });
    const [reply] = await Promise.all([
      page.waitForEvent('requestfailed', r => r.method() === 'POST'),
      page.locator(selector + ' button[type=submit]').first().click()
    ]);
    assert.match(reply.failure().errorText, /ABORTED/);
    assert.ok(await page.locator('[data-comparison-saved]').isHidden());
    assert.match(await page.locator(selector).first().innerText(), /Save not yet confirmed/);
    results.push(await guarded());
    assert.equal(await panes.first().inputValue(), 'West edit');
  };
  await panes.first().fill('West edit');
  await interrupt('[data-alternative-editor]');
  await panes.last().fill('East edit');
  await interrupt('[data-save-both-alternatives]');
  await page.locator('[data-composition] summary').click();
  await page.getByLabel('Combined alternative name').fill('Both');
  await page.locator('[data-compose-alternative] textarea').fill('Private combination');
  await interrupt('[data-save-all]');
  assert.deepEqual(results, [true, true, true]);
  const [check] = await Promise.all([
    page.context().waitForEvent('page'),
    page.locator('[data-save-all] a').click()
  ]);
  await check.waitForLoadState();
  assert.ok(!new URL(check.url()).searchParams.has('alternative'));
  assert.equal(await check.locator('[data-alternative-editor] textarea').first().inputValue(), 'Original');
  assert.ok(await check.locator('[data-comparison-saved]').isHidden());
  await check.close();
  const comparison = page.url();
  const prompts = [];
  page.on('dialog', async dialog => {
    prompts.push(dialog.type());
    await dialog.dismiss();
  });
  await page.getByRole('link', { name: 'Chapter editor' }).click();
  assert.deepEqual(prompts, ['beforeunload']);
  assert.equal(await page.locator('[data-compose-alternative] textarea').inputValue(), 'Private combination');
  await page.getByRole('button', { name: 'Save all three' }).click();
  await page.getByRole('heading', { name: 'Both', exact: true }).waitFor();
  await page.getByText('Changes saved privately.', { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('booksite-comparison-submit')), null);
  await page.reload();
  assert.ok(await page.locator('[data-comparison-saved]').isHidden());
  assert.equal(await panes.last().inputValue(), 'Private combination');
  await page.goto(comparison);
  assert.deepEqual(prompts, ['beforeunload']);
  assert.equal(await guarded(), false);
  assert.equal(await panes.first().inputValue(), 'West edit');
  assert.equal(await panes.last().inputValue(), 'East edit');
  // A stray fragment or unavailable tab storage must never fabricate a save.
  await page.goto(comparison + '#saved-00000000-0000-4000-8000-000000000000');
  await page.reload();
  assert.ok(await page.locator('[data-comparison-saved]').isHidden());
  await page.evaluate(() => Object.defineProperty(window, 'sessionStorage', {
    get() { throw new Error('Storage disabled'); }
  }));
  await panes.last().fill('Still private');
  await page.locator('[data-alternative-editor] button[type=submit]').last().click();
  await page.reload();
  assert.equal(await panes.last().inputValue(), 'Still private');
  assert.ok(await page.locator('[data-comparison-saved]').isHidden());
});

test('at the alternative limit the author can keep two edits after setting aside a recovered composition', { timeout: 30000 }, async t => {
  const { page } = await openChapterStudio(t);
  await page.getByLabel('Chapter URL slug').fill('at-limit');
  await page.getByLabel('Title', { exact: true }).fill('At limit');
  await page.getByLabel('Chapter text').fill('Original');
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await page.getByText('Draft saved.', { exact: true }).waitFor();
  await page.getByRole('link', { name: 'Chapter alternatives' }).click();
  const submit = async (selector, status) => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST'),
      page.locator(selector + ' button[type=submit]').click()
    ]);
    assert.equal(response.status(), status);
    await page.waitForLoadState();
  };
  for (let i = 1; i <= 16; i++) {
    await page.getByLabel('New alternative name').fill('Version ' + i);
    await submit('form[action$="alternative=fork"]', 303);
  }
  const panes = page.locator('[data-alternative-editor] textarea');
  await panes.first().fill('Left kept');
  await panes.last().fill('Right kept');
  await page.locator('[data-composition] summary').click();
  await page.getByLabel('Combined alternative name').fill('Overflow');
  const combined = page.locator('[data-compose-alternative] textarea');
  await combined.fill('Keep separately');
  await submit('[data-save-all]', 409);
  assert.ok(await page.locator('[data-comparison-saved]').isHidden());
  for (const button of await page.locator('[data-load-recovery]').all()) await button.click();
  const pair = page.locator('[data-save-both-alternatives]');
  await pair.locator('button').click();
  assert.match(await pair.innerText(), /Save all three/);
  const separate = page.getByRole('checkbox', { name: /kept the combined version/ });
  assert.equal(await separate.count(), 1);
  await separate.check();
  assert.equal(await combined.inputValue(), 'Keep separately');
  await combined.fill('Edited again');
  assert.equal(await separate.isChecked(), false);
  await pair.locator('button').click();
  assert.match(await pair.innerText(), /Save all three/);
  await separate.check();
  assert.ok(await page.locator('[data-save-all]').isHidden());
  assert.ok(await page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))));
  await submit('[data-save-both-alternatives]', 303);
  await page.reload();
  assert.deepEqual(await panes.evaluateAll(fields => fields.map(field => field.value)), ['Left kept', 'Right kept']);
  assert.equal(await combined.inputValue(), '');
});

test('scene order is reversible and only an explicit draft save persists it', async t => {
  const {page, origin, context} = await openChapterStudio(t);
  const body = page.getByLabel('Chapter text');
  const first = 'Opening *** in dialogue.\n\nSecond paragraph.';
  const second = 'A turn 🐉';
  const third = 'Finale';
  const gap = '\n\n* * *\n\n';
  const next = '\n\n***\n\n';
  const original = first + gap + second + next + third;
  const moved = second + gap + first + next + third;
  await page.getByLabel('Chapter URL slug').fill('scene-order');
  await page.getByLabel('Title', { exact: true }).fill('Scenes');
  await body.fill(original);
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await page.getByText('Draft saved.', { exact: true }).waitFor();
  const guarded = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  const menu = page.getByText('Reorder scenes', { exact: true });
  const scenePicker = page.locator('[data-scene-order] select');
  await menu.click();
  await scenePicker.selectOption({ index: 1 });
  await page.locator('[data-earlier]').click();
  await body.press('Control+z');
  assert.equal(await body.inputValue(), original);
  // A delayed toggle must not expose an old selection before refresh.
  assert.equal(await scenePicker.locator('option').count(), 0);
  await body.press('Control+End');
  await body.pressSequentially('!');
  await menu.click();
  await page.locator('[data-scene-order] select').selectOption({index:1});
  await page.getByRole('button', {name:'Move earlier'}).click();
  assert.equal(await body.inputValue(), moved+'!');
  await body.press('Control+z');
  assert.equal(await body.inputValue(), original+'!');
  await body.press('Control+y');
  assert.equal(await body.inputValue(), moved+'!');
  await body.press('Control+z');
  await body.press('Control+z');
  assert.equal(await body.inputValue(), original);
  assert.equal(await guarded(), false);
  // A failed reversal must preserve both the text and the dedicated Undo action.
  const placeSplit = () => body.evaluate(el => {
    const at = el.value.indexOf('Second paragraph.');
    el.setSelectionRange(at, at);
  });
  await placeSplit();
  await menu.click();
  await page.locator('[data-split]').click();
  const splitText = original.replace('Second paragraph.', '***\n\nSecond paragraph.');
  assert.equal(await body.inputValue(), splitText);
  await page.evaluate(() => { document.execCommand = () => false; });
  const undoSplit = page.getByRole('button', { name: 'Undo split' });
  await undoSplit.click();
  assert.equal(await body.inputValue(), splitText);
  assert.ok(await undoSplit.isEnabled());
  const sceneError = page.locator('[data-scene-error][role="alert"]');
  assert.match(await sceneError.innerText(), /ERROR[\s\S]*Review the text/);
  const failure = await page.evaluate(() => JSON.parse(sessionStorage.getItem('booksite-last-scene-error')));
  assert.deepEqual(Object.keys(failure).sort(), ['action', 'id', 'utc']);
  assert.equal(failure.action, 'edit');
  assert.ok((await sceneError.innerText()).includes(failure.id));
  await sceneError.getByText('Dismiss').click();
  await page.evaluate(() => { delete document.execCommand; });
  await undoSplit.click();
  assert.equal(await body.inputValue(), original);
  assert.equal(await guarded(), false);
  await placeSplit();
  await page.locator('[data-split]').click();
  assert.equal(await body.inputValue(), splitText);
  await page.locator('[data-join]').click();
  assert.equal(await body.inputValue(), original);
  await body.press('Control+z');
  assert.equal(await body.inputValue(), splitText);
  assert.equal(await guarded(), true);
  await body.press('Control+z');
  assert.equal(await body.inputValue(), original);
  assert.equal(await guarded(), false);
  await body.press('Control+y');
  assert.equal(await body.inputValue(), splitText);
  await body.press('Control+y');
  assert.equal(await body.inputValue(), original);
  assert.equal(await guarded(), false);
  await menu.click();
  const picker = page.getByRole('combobox', { name: 'Scene', exact: true });
  await picker.locator('option').nth(2).waitFor({ state: 'attached' });
  assert.equal(await picker.locator('option').count(), 3);
  await picker.selectOption({ index: 1 });
  const jump = page.getByRole('button', { name: 'Go to scene', exact: true });
  await jump.click();
  assert.equal(await body.evaluate(el => el.selectionStart), first.length + gap.length);
  assert.equal(await guarded(), false);
  const earlier = page.getByRole('button', { name: 'Move earlier' });
  const undo = page.getByRole('button', { name: 'Undo move' });
  await earlier.press('Enter');
  assert.equal(await body.inputValue(), moved);
  assert.equal(await guarded(), true);
  assert.equal(await earlier.isDisabled(), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await jump.press('Enter');
  assert.equal(await body.evaluate(el => el === document.activeElement && el.selectionStart === 0), true);
  assert.equal(await body.inputValue(), moved);
  assert.equal(await guarded(), true);
  await page.getByRole('button', { name: 'Move later' }).click();
  await undo.click();
  assert.equal(await body.inputValue(), moved);
  await undo.click();
  assert.equal(await body.inputValue(), original);
  assert.equal(await guarded(), false);
  await page.setViewportSize({ width: 1280, height: 800 });
  await earlier.click();
  await body.fill(moved + ' changed');
  await menu.click();
  await picker.waitFor();
  assert.equal(await undo.isDisabled(), true);
  assert.equal(await body.inputValue(), moved + ' changed');
  const saved = page.waitForResponse(r => r.request().method() === 'POST' && r.status() === 303);
  await body.press('Control+s');
  await saved;
  await page.getByText('Draft saved.', { exact: true }).waitFor();
  await page.goto('/studio?chapter=scene-order');
  assert.equal(await body.inputValue(), moved + ' changed');
  assert.doesNotMatch(await (await page.request.get('/')).text(), /scene-order/);

  const edgeLines = '\n  First.\n\n***\n\n***\n\nSecond.\n  ';
  await body.fill(edgeLines);
  await menu.click();
  await picker.selectOption({ index: 1 });
  await earlier.click();
  assert.equal(await body.inputValue(), '\nSecond.\n\n***\n\n***\n\n  First.\n  ');
  await undo.click();
  assert.equal(await body.inputValue(), edgeLines);

  const split = page.getByRole('button', { name: 'Split before paragraph' });
  const joinPrevious = page.getByRole('button', { name: 'Join previous scene' });
  await joinPrevious.click();
  assert.equal(await body.inputValue(), '\n  First.\n\nSecond.\n  ');
  await page.getByRole('button', { name: 'Undo join' }).click();
  assert.equal(await body.inputValue(), edgeLines);

  await body.fill('\n***\n\nOpening\n\n***\n\nEnding');
  await menu.click();
  await picker.selectOption({ index: 1 });
  await earlier.click();
  assert.equal(await body.inputValue(), '\n***\n\nEnding\n\n***\n\nOpening');
  await undo.click();
  assert.equal(await body.inputValue(), '\n***\n\nOpening\n\n***\n\nEnding');

  const literal = 'First\n\n***\n\n   ***';
  await body.fill(literal);
  await menu.click();
  await picker.selectOption({ index: 1 });
  await earlier.click();
  await page.getByText(/opening stars would become a scene break/).waitFor();
  assert.equal(await body.inputValue(), literal);
  assert.equal(await undo.isDisabled(), true);

  // Identical scene openings require offsets, not a text search.
  const long = ('🐉 A long paragraph with wrapping. '.repeat(250) + next).repeat(2) + third;
  for (const [width, colorScheme] of [[360, 'dark'], [360, 'light'], [1280, 'dark'], [1280, 'light']]) {
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ colorScheme });
    assert.equal(await page.locator('html').evaluate(el => getComputedStyle(el).colorScheme), colorScheme);
    await body.fill(long);
    await body.evaluate(el => { el.setSelectionRange(0, 0); el.scrollTop = 0; });
    if (!(await picker.isVisible())) await menu.click();
    for (const index of [2, 0, 1]) {
      await picker.selectOption({ index });
      await jump.press('Enter');
      const offset = index * (long.length - third.length) / 2;
      await page.waitForFunction(({ index, offset }) => {
        const el = document.querySelector('textarea[name="body"]');
        const fraction = el.scrollTop / (el.scrollHeight - el.clientHeight);
        return el === document.activeElement && el.selectionStart === offset && el.selectionEnd === offset &&
          Math.abs(fraction - index / 2) < 0.1;
      }, { index, offset }, { timeout: 2000 });
      assert.equal(await body.inputValue(), long);
      assert.equal(await undo.isDisabled(), true);
      assert.equal(await guarded(), true);
    }
  }

  const full = 'a'.repeat(179997) + '\n\nb';
  await body.fill(full);
  await body.evaluate(el => el.setSelectionRange(el.value.length, el.value.length));
  await menu.click();
  await split.click();
  await page.getByText('This break would exceed the chapter length limit.').waitFor();
  assert.equal(await body.inputValue(), full);

  await page.setViewportSize({ width: 360, height: 800 });
  await body.fill(original);
  await body.evaluate(el => el.setSelectionRange(0, 0));
  await menu.click();
  await split.click();
  assert.equal(await body.inputValue(), original);
  await body.evaluate(el => {
    const offset = el.value.indexOf('paragraph.') + 3;
    el.setSelectionRange(offset, offset);
  });
  await split.press('Enter');
  const divided = original.replace('Second paragraph.', '***\n\nSecond paragraph.');
  assert.equal(await body.inputValue(), divided);
  assert.equal(await picker.locator('option').count(), 4);
  assert.equal(await picker.evaluate(el => el.selectedIndex), 1);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await earlier.click();
  await undo.click();
  await page.getByRole('button', { name: 'Undo split' }).click();
  assert.equal(await body.inputValue(), original);
  await body.evaluate(el => { const offset = el.value.indexOf('Second'); el.setSelectionRange(offset, offset); });
  await split.click();
  assert.equal(await body.inputValue(), divided);
  const [preview] = await Promise.all([
    page.context().waitForEvent('page'), page.getByRole('button', { name: 'Preview unsaved chapter' }).click()
  ]);
  await preview.locator('.scene-index').waitFor();
  assert.equal(await preview.locator('.prose hr').count(), 3);
  assert.equal((await page.request.get('/read/scene-order')).status(), 404);
  await preview.close();
  const publish = async () => {
    const sent = page.waitForResponse(r => r.request().method() === 'POST' && r.status() === 303);
    await page.getByRole('button', { name: 'Publish chapter' }).click();
    await sent;
    await page.waitForURL('/studio?chapter=scene-order&status=publish');
  };
  await publish();
  const reader = await page.context().newPage();
  await reader.goto('/read/scene-order');
  await reader.locator('.scene-index summary').click();
  await reader.getByRole('link', { name: 'Scene 2', exact: true }).click();
  await reader.waitForFunction(() => location.hash && localStorage.getItem('sdh-reading-position')?.includes(location.hash));
  const anchored = reader.url();
  assert.equal(await reader.locator(':target').textContent(), 'Second paragraph.');
  await menu.click();
  await picker.selectOption({ index: 1 });
  await joinPrevious.click();
  assert.equal(await body.inputValue(), original);
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await page.getByText('Draft saved.', { exact: true }).waitFor();
  await reader.reload();
  assert.equal(await reader.locator('.prose hr').count(), 3);
  await publish();
  await reader.goto('/');
  await reader.goto(anchored);
  await reader.waitForURL(url => url.hash.startsWith('#passage-') && url.href !== anchored);
  assert.equal(await reader.locator(':target').textContent(), 'Second paragraph.');
  assert.equal(await reader.locator('.prose hr').count(), 2);
});

test('profile edits survive cancelled navigation and competing form submissions', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-profile-edits-'));
  const ownerToken = randomBytes(24).toString('base64url');
  const listener = createServer();
  let browser;
  t.after(async () => {
    await browser?.close();
    if (listener.listening) await new Promise(resolve => listener.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  await once(listener.listen(0, '127.0.0.1'), 'listening');
  const origin = 'http://127.0.0.1:' + listener.address().port;
  const site = createBooksite({ directory, origin, ownerToken, allowLoopbackPreview: true });
  listener.on('request', site.listeners('request')[0]);
  browser = await chromium.launch();
  const page = await browser.newPage({ baseURL: origin, httpCredentials: { username: 'owner', password: ownerToken, origin } });
  page.setDefaultTimeout(4000);
  await page.goto('/studio/profile');
  const guarded = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  const caption = page.getByLabel('Caption');
  const bio = page.getByLabel('Public bio');
  const image = page.getByLabel('Photo or artwork');
  assert.equal(await guarded(), false);
  await image.setInputFiles({ name: 'image.png', mimeType: 'image/png', buffer: Buffer.from('fixture') });
  assert.equal(await guarded(), true);
  await page.setViewportSize({ width: 360, height: 800 });
  const publish = page.getByRole('button', { name: 'Publish post' });
  const description = page.getByLabel('Image description');
  await caption.fill('My unsaved photo');
  await description.fill('A drawing');
  const rejected = page.waitForResponse(r => r.url() === origin + '/studio/profile/posts');
  await publish.click();
  assert.equal((await rejected).status(), 400);
  await page.getByText(/Check your post/).waitFor();
  await checkStudioError(page, 'post', 'http-400');
  for (const marked of [true, false]) {
    await page.route(origin + '/studio/profile/posts', route => route.fulfill({
      status: 502, headers: marked ? { 'X-Booksite-Post': 'video-rejected:storage:aabbcc123456' } : {}
    }), { times: 1 });
    await publish.click();
    await page.getByText(marked ? /Nothing was posted/ : /Publication unconfirmed/).waitFor();
    await checkStudioError(page, 'post', marked ? 'video-processing' : 'unconfirmed');
    if (marked) {
      const log = await page.evaluate(() => JSON.parse(localStorage.getItem('booksite-last-save-error')));
      assert.equal(log.id, 'aabbcc123456');
      assert.deepEqual(log.causes, ['storage']);
    }
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('booksite-last-save-error')).postcondition),
      marked ? 'rejected' : 'unconfirmed');
  }
  assert.equal(page.url(), origin + '/studio/profile');
  assert.equal(await caption.inputValue(), 'My unsaved photo');
  assert.equal(await description.inputValue(), 'A drawing');
  assert.equal(await image.evaluate(el => el.files[0].name), 'image.png');
  assert.equal(await guarded(), true);
  await caption.fill('');
  await description.fill('');
  await image.setInputFiles([]);
  assert.equal(await guarded(), false);
  // A restored or accessibility-supplied value may arrive without an input event.
  await caption.evaluate(el => { el.value = 'Restored caption'; });
  assert.equal(await guarded(), true);
  await caption.fill('Unsaved caption');
  await bio.fill('Unsaved bio');
  const dialogs = [];
  page.on('dialog', async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); });
  const saveBio = page.getByRole('button', { name: 'Save bio' });
  const attached = async () => {
    assert.equal(await caption.inputValue(), 'Unsaved caption');
    assert.equal(await description.inputValue(), 'My drawing');
    assert.equal(await image.evaluate(async input => input.files[0].text()), 'attachment');
    assert.equal(await guarded(), true);
  };
  await image.setInputFiles({ name: 'sketch.png', mimeType: 'image/png', buffer: Buffer.from('attachment') });
  await description.fill('My drawing');
  await saveBio.click();
  assert.deepEqual(dialogs, []);
  await page.getByText('Bio saved.', { exact: true }).waitFor();
  await attached();
  assert.equal(await bio.inputValue(), 'Unsaved bio');
  await page.route(origin + '/studio/profile/bio', route => route.abort('connectionreset'), { times: 1 });
  await bio.fill('Keep this bio too');
  await saveBio.click();
  await page.getByText(/Save unconfirmed/).waitFor();
  await checkStudioError(page, 'bio', 'connection');
  assert.equal(await bio.inputValue(), 'Keep this bio too');
  await attached();
  await image.setInputFiles([]);
  await description.fill('');
  await page.getByRole('link', { name: 'Novels', exact: true }).click();
  assert.equal(await caption.inputValue(), 'Unsaved caption');
  assert.deepEqual(dialogs, ['beforeunload']);
  await publish.click();
  await page.waitForURL('/studio/profile?status=post');
  assert.equal(await bio.inputValue(), 'Keep this bio too');
  assert.equal(await guarded(), true);
  assert.equal(await caption.inputValue(), '');
  await saveBio.click();
  await page.getByText('Bio saved.', { exact: true }).waitFor();
  assert.equal(await guarded(), false);
  assert.match(await (await page.context().request.get('/profile')).text(), /Keep this bio too/);
  assert.deepEqual(dialogs, ['beforeunload']);
  await page.getByRole('link', { name: 'Edit post' }).click();
  assert.equal(await guarded(), false);
  await caption.fill('Corrected caption');
  assert.equal(await guarded(), true);
  await page.getByRole('button', { name: 'Save post' }).click();
  await page.waitForURL('/studio/profile?status=edited');
  // The post committed, but the browser lost the redirect. Never resend on its own.
  let attempts = 0;
  await page.route(origin + '/studio/profile/posts', async route => {
    attempts++;
    const response = await route.fetch({ maxRedirects: 0 });
    assert.equal(response.status(), 303);
    await route.abort('connectionreset');
  });
  await caption.fill('Posted once');
  await publish.click();
  const review = page.getByRole('link', { name: /Check published posts/ });
  await review.waitFor();
  await checkStudioError(page, 'post', 'connection');
  assert.equal(await review.getAttribute('href'), origin + '/studio/profile');
  assert.equal(await review.getAttribute('target'), '_blank');
  assert.equal(await caption.inputValue(), 'Posted once');
  assert.equal(await guarded(), true);
  const stored = await page.context().request.get('/studio/profile');
  assert.equal((await stored.text()).match(/Posted once/g)?.length, 1);
  await bio.fill('Updated after the lost reply.');
  await saveBio.click();
  await page.getByText('Bio saved.', { exact: true }).waitFor();
  assert.equal(await review.isVisible(), true);
  assert.equal(await caption.inputValue(), 'Posted once');
  assert.equal(await guarded(), true);
  assert.equal(attempts, 1);
  assert.deepEqual(dialogs, ['beforeunload']);

  const covers = await browser.newPage({ baseURL: origin, httpCredentials: { username: 'owner', password: ownerToken, origin } });
  covers.setDefaultTimeout(4000);
  await covers.goto('/studio/profile');
  const art = await sharp({ create: { width: 32, height: 40, channels: 3, background: '#804530' } }).png().toBuffer();
  await covers.getByLabel('Photo or artwork').setInputFiles({ name: 'art.png', mimeType: 'image/png', buffer: art });
  await covers.getByLabel('Image description').fill('Synthetic cover');
  await covers.getByRole('button', { name: 'Publish post' }).click();
  await covers.waitForURL('/studio/profile?status=post');
  const choice = covers.getByLabel('Cover artwork');
  const selected = await choice.selectOption({ index: 1 });
  await covers.route(origin + '/studio/profile/cover', route => route.abort('connectionreset'));
  const saveCover = covers.getByRole('button', { name: 'Save front-page cover' });
  await saveCover.click();
  await checkStudioError(covers, 'cover', 'connection');
  assert.equal(await choice.inputValue(), selected[0]);
  const denied = covers.waitForEvent('console', {
    predicate: message => message.type() === 'error' && message.text().startsWith('Booksite save '),
    timeout: 5000
  });
  await covers.evaluate(() => { Storage.prototype.setItem = () => { throw new Error('denied'); }; });
  await saveCover.click();
  await covers.getByRole('alert').getByText(/local error log could not be saved/).waitFor();
  const fallback = JSON.parse((await denied).text().slice(14));
  assert.equal(fallback.logFailure, 'storage');
  assert.equal(fallback.action, 'cover');
  assert.ok((await covers.getByRole('alert').innerText()).includes(fallback.id));
  assert.equal(await choice.inputValue(), selected[0]);
  await covers.close();
});

test('edition comparison wraps long chapter titles on narrow screens', { timeout: 45000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-edition-title-'));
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
  const context = await browser.newContext({
    baseURL: origin, httpCredentials: { username: 'owner', password: ownerToken, origin },
    viewport: { width: 320, height: 840 }
  });
  const page = await context.newPage();
  await page.goto('/studio/novels');
  const canLeaveNovel = () => page.evaluate(() =>
    window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  assert.equal(await canLeaveNovel(), true);
  const source = page.getByLabel('Start from');
  await source.selectOption('.original');
  assert.equal(await canLeaveNovel(), false);
  await source.selectOption('');
  assert.equal(await canLeaveNovel(), true);
  const synopsis = page.getByLabel('Synopsis');
  await synopsis.fill('An idea worth keeping');
  assert.equal(await canLeaveNovel(), false);
  const prompts = [];
  const cancel = async dialog => { prompts.push(dialog.type()); await dialog.dismiss(); };
  page.on('dialog', cancel);
  await page.getByRole('link', { name: 'Import manuscript' }).click();
  assert.deepEqual(prompts, ['beforeunload']);
  assert.equal(await synopsis.inputValue(), 'An idea worth keeping');
  await synopsis.fill('');
  assert.equal(await canLeaveNovel(), true);
  await page.getByLabel('Novel URL slug').fill('comparison-edition');
  await page.getByLabel('Novel title').fill('Comparison edition');
  await synopsis.fill('An idea worth keeping');
  await source.selectOption('.original');
  const refusal = page.waitForResponse(r => r.url() === origin + '/studio/novels' && r.request().method() === 'POST');
  await page.getByRole('button', { name: 'Create novel' }).click();
  assert.equal((await refusal).status(), 409);
  await page.getByText(/No saved chapters/).first().waitFor({ timeout: 3500 });
  assert.equal(await synopsis.count(), 1, 'A rejected fork must retain the creation form');
  assert.equal(await synopsis.inputValue(), 'An idea worth keeping');
  assert.equal(await source.inputValue(), '.original');
  assert.equal(await canLeaveNovel(), false);
  await source.selectOption('');
  await page.getByRole('button', { name: 'Create novel' }).click();
  await page.waitForURL('/studio/novels/comparison-edition');
  page.off('dialog', cancel);
  assert.deepEqual(prompts, ['beforeunload']);
  const uncertain = await context.newPage();
  await uncertain.setViewportSize({ width: 1280, height: 840 });
  await uncertain.goto('/studio/novels');
  const slug = uncertain.getByLabel('Novel URL slug');
  const summary = uncertain.getByLabel('Synopsis');
  await slug.fill('comparison-edition');
  await uncertain.getByLabel('Novel title').fill('Unconfirmed novel');
  await summary.fill('Preserve this synopsis.');
  const create = uncertain.getByRole('button', { name: 'Create novel' });
  await create.click();
  await uncertain.getByText(/Novel address already used/).waitFor({ timeout: 3500 });
  await checkStudioError(uncertain, 'novel', 'http-409');
  assert.equal(await summary.inputValue(), 'Preserve this synopsis.');
  await slug.fill('uncertain-edition');
  let creates = 0;
  await uncertain.route(origin + '/studio/novels', async route => {
    creates++;
    const response = await route.fetch({ maxRedirects: 0 });
    assert.equal(response.status(), 303);
    await route.abort('connectionreset');
  });
  await create.click();
  const check = uncertain.getByRole('link', { name: 'Check your novels in another tab' });
  await check.waitFor({ timeout: 5000 });
  await checkStudioError(uncertain, 'novel', 'connection');
  assert.equal(await check.getAttribute('href'), origin + '/studio/novels');
  assert.equal(await check.getAttribute('target'), '_blank');
  assert.equal(await summary.inputValue(), 'Preserve this synopsis.');
  assert.equal(await uncertain.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), false);
  const listing = await context.request.get('/studio/novels');
  assert.equal((await listing.text()).match(/href="\/studio\/novels\/uncertain-edition">Unconfirmed novel<\/a>/g)?.length, 1);
  assert.equal(creates, 1);
  await uncertain.close();
  const interrupted = await context.newPage();
  const reader = await interrupted.goto('/');
  assert.doesNotMatch(reader.headers()['content-security-policy'], /connect-src/);
  const studio = await interrupted.goto('/studio');
  assert.match(studio.headers()['content-security-policy'], /connect-src 'self'$/);
  const text = interrupted.getByLabel('Chapter text');
  await interrupted.getByLabel('Chapter URL slug').fill('interrupted');
  await interrupted.getByLabel('Title', { exact: true }).fill('Temporary');
  await text.fill('Private wording.');
  let attempts = 0;
  await interrupted.route(origin + '/studio', async route => {
    attempts++;
    if (attempts === 2) {
      const result = await route.fetch({ maxRedirects: 0 });
      assert.equal(result.status(), 303);
    }
    await route.abort('connectionreset');
  });
  for (const [index, name] of ['Publish chapter', 'Save draft'].entries()) {
    await interrupted.setViewportSize(index ? { width: 320, height: 560 } : { width: 1280, height: 800 });
    await interrupted.emulateMedia({ colorScheme: index ? 'dark' : 'light' });
    if (index) await interrupted.evaluate(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key === 'booksite-last-save-error') throw new Error('Storage refused');
        return write.call(this, key, value);
      };
    });
    await interrupted.getByRole('button', { name, exact: true }).click();
    await interrupted.getByText(/Connection interrupted/).waitFor({ timeout: 5000 });
    await interrupted.evaluate(() => window.scrollTo(0, 0));
    const alert = interrupted.locator('[data-save-status][role="alert"]');
    await alert.getByText('ERROR', { exact: true }).waitFor({ timeout: 2000 });
    const box = await alert.boundingBox();
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= interrupted.viewportSize().width &&
      box.y + box.height <= interrupted.viewportSize().height);
    if (index) assert.match(await alert.innerText(), /log could not be saved/);
    else {
      const record = await interrupted.evaluate(() => JSON.parse(localStorage.getItem('booksite-last-save-error')));
      assert.deepEqual(Object.keys(record).sort(), ['action', 'build', 'causes', 'id', 'postcondition', 'reason', 'recovery', 'rollback', 'stage', 'utc']);
      assert.equal(record.action, 'publish');
      assert.equal(record.reason, 'connection');
      assert.match(record.id, /^[a-f0-9]{12}$/);
      assert.ok((await alert.innerText()).includes(record.id));
      assert.ok(Number.isFinite(Date.parse(record.utc)));
    }
    await alert.getByRole('button', { name: 'Dismiss' }).click();
    assert.equal(await alert.count(), 0);
    assert.equal(interrupted.url(), origin + '/studio');
    assert.equal(await text.inputValue(), 'Private wording.');
    assert.equal(await interrupted.evaluate(() =>
      window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), false);
    assert.equal(attempts, index + 1);
    const href = await interrupted.getByRole('link', { name: /Check the saved chapter/ }).getAttribute('href');
    assert.equal(href, origin + '/studio?chapter=interrupted');
    const stored = await context.request.get(href);
    if (index === 0) assert.equal(stored.status(), 404);
    else assert.match(await stored.text(), /Private wording/);
  }
  await interrupted.close();

  // Returning to the opening text during a save is a new edit once the POST commits.
  for (const lostReply of [false, true]) {
    const reverting = await context.newPage();
    await reverting.setViewportSize({ width: lostReply ? 360 : 1280, height: 800 });
    await reverting.goto('/studio?chapter=interrupted');
    const field = reverting.getByLabel('Chapter text');
    const previous = await field.inputValue();
    const sent = lostReply ? 'Committed without reply.' : 'Committed before undo.';
    const guarded = () => reverting.evaluate(() =>
      !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
    let protectedDuringSave;
    await reverting.route(origin + '/studio', async route => {
      await field.fill(previous);
      protectedDuringSave = await guarded();
      if (!lostReply) return route.continue();
      assert.equal((await route.fetch({ maxRedirects: 0 })).status(), 303);
      await route.abort('connectionreset');
    });
    await field.fill(sent);
    await reverting.getByRole('button', { name: 'Save draft', exact: true }).click();
    await reverting.getByText(lostReply ? /Connection interrupted/ : /edited during the request/).waitFor();
    assert.equal(await field.inputValue(), previous);
    assert.ok((await (await context.request.get('/studio?chapter=interrupted')).text()).includes(sent));
    assert.equal(protectedDuringSave, true, 'close must protect a pending undo');
    assert.equal(await guarded(), true, 'close must protect a reverted draft after a write');
    await reverting.close();
  }

  // A second writer can commit between the first POST and its redirected GET.
  const firstWriter = await context.newPage();
  const secondWriter = await context.newPage();
  const address = '/studio?chapter=interrupted';
  const draftButton = tab => tab.getByRole('button', { name: 'Save draft', exact: true });
  await firstWriter.goto(address);
  await firstWriter.getByLabel('Chapter text').fill('First author version.');
  await firstWriter.route(origin + '/studio', async route => {
    const committed = await route.fetch({ maxRedirects: 0 });
    assert.equal(committed.status(), 303);
    await secondWriter.goto(address);
    assert.equal(await secondWriter.getByLabel('Chapter text').inputValue(), 'First author version.');
    await secondWriter.getByLabel('Chapter text').fill('Later author version.');
    await draftButton(secondWriter).click();
    await secondWriter.getByText('Draft saved.', { exact: true }).waitFor({ timeout: 5000 });
    await route.fulfill({ response: committed });
  }, { times: 1 });
  await draftButton(firstWriter).click();
  await firstWriter.waitForFunction(() =>
    !document.querySelector('[data-chapter-editor] [value=draft]').disabled);
  assert.equal(await firstWriter.getByLabel('Chapter text').inputValue(), 'First author version.');
  assert.match(await (await context.request.get(address)).text(), /Later author version/);
  await firstWriter.getByRole('link', { name: /Check the saved chapter/ }).waitFor({ timeout: 5000 });
  assert.equal(await firstWriter.evaluate(() =>
    window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), false);
  await firstWriter.close();
  await secondWriter.close();

  const concurrent = await context.newPage();
  await concurrent.goto('/studio?chapter=interrupted');
  const body = concurrent.getByLabel('Chapter text');
  const save = concurrent.getByRole('button', { name: 'Save draft', exact: true });
  await body.fill('Sent text.');
  await concurrent.route(origin + '/studio', async route => {
    assert.equal(await save.isDisabled(), true);
    await body.fill('Newer typing.');
    await route.continue();
  });
  await save.click();
  await concurrent.getByText(/edited during the request/).waitFor({ timeout: 5000 });
  assert.equal(await body.inputValue(), 'Newer typing.');
  assert.equal(await save.isEnabled(), true);
  assert.match(await (await context.request.get('/studio?chapter=interrupted')).text(), /Sent text/);
  assert.equal(await concurrent.evaluate(() =>
    window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), false);
  await concurrent.unroute(origin + '/studio');
  await body.focus();
  await body.evaluate(node => node.setSelectionRange(2, 6, 'backward'));
  await body.press('Control+s');
  await concurrent.getByText('Draft saved.', { exact: true }).waitFor({ timeout: 4000 });
  assert.equal(await concurrent.locator('[data-chapter-conflict]').count(), 0);
  assert.match(await (await context.request.get(address)).text(), /Newer typing/);
  assert.equal(await concurrent.evaluate(() =>
    window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), true);
  assert.deepEqual(await body.evaluate(node =>
    [document.activeElement === node, node.selectionStart, node.selectionEnd, node.selectionDirection]),
    [true, 2, 6, 'backward']);
  assert.equal((await context.request.get('/read/interrupted')).status(), 404);
  await concurrent.close();

  const confirmed = await context.newPage();
  await confirmed.goto('/studio?chapter=interrupted');
  const confirmedText = confirmed.getByLabel('Chapter text');
  await confirmedText.fill('Confirmed once.');
  let navigations = 0;
  await confirmed.route('**/studio?chapter=interrupted&status=draft', route => {
    if (!route.request().isNavigationRequest()) return route.continue();
    navigations++;
    return route.abort('connectionreset');
  });
  await confirmed.getByRole('button', { name: 'Save draft', exact: true }).click();
  await confirmed.getByText('Draft saved.', { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(navigations, 0);
  assert.equal(await confirmed.evaluate(() =>
    window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), true);
  assert.equal(await confirmedText.inputValue(), 'Confirmed once.');
  await confirmedText.fill('Next edit.');
  assert.equal(await confirmed.evaluate(() =>
    window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), false);
  await confirmed.close();

  const loading = await context.newPage();
  await loading.goto('/studio?chapter=interrupted');
  await loading.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      return new Promise(resolve => { window.finishRead = () => resolve(read.call(this)); });
    };
  });
  await loading.route(origin + '/studio', async route => {
    await loading.getByLabel('Load manuscript file').setInputFiles({
      name: 'delayed.txt', mimeType: 'text/plain', buffer: Buffer.from('Late manuscript.')
    });
    await route.continue();
  });
  const saveWhileLoading = loading.getByRole('button', { name: 'Save draft', exact: true });
  await saveWhileLoading.click();
  await loading.getByText(/edited during the request/).waitFor({ timeout: 5000 });
  await saveWhileLoading.click();
  await loading.getByText(/Wait for the file to load/).waitFor({ timeout: 5000 });
  await loading.evaluate(() => window.finishRead());
  await loading.getByText(/File loaded into the editor/).waitFor({ timeout: 5000 });
  assert.equal(await loading.getByLabel('Chapter text').inputValue(), 'Late manuscript.');
  await loading.close();
  const recovery = await context.newPage();
  await recovery.goto('/studio?chapter=interrupted');
  for (const width of [320, 1280]) {
    await recovery.setViewportSize({ width, height: 800 });
    await recovery.getByText('Review previous draft', { exact: true }).click();
    await recovery.getByText('Compare with current draft', { exact: true }).click();
    await checkDraftCopyKeys(recovery);
    assert.equal(await recovery.getByLabel('Chapter text').inputValue(), 'Newer typing.');
    assert.equal(await recovery.getByRole('button', { name: 'Publish chapter' }).count(), 0);
    assert.ok(await recovery.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (width === 320) {
      await recovery.getByRole('button', { name: 'Keep current draft' }).click();
      assert.equal(await recovery.getByLabel('Chapter text').inputValue(), 'Confirmed once.');
    }
  }
  await recovery.getByRole('button', { name: 'Save draft', exact: true }).click();
  await recovery.getByText('Draft saved.', { exact: true }).waitFor({ timeout: 5000 });
  await recovery.getByText('Review previous draft', { exact: true }).click();
  assert.equal(await recovery.getByLabel('Chapter text').inputValue(), 'Confirmed once.');
  await recovery.close();

  const title = 'W'.repeat(160);
  assert.equal(await page.getByLabel('Chapter number').inputValue(), '1');
  assert.equal(await page.getByLabel('Chapter URL slug').inputValue(), 'chapter-1');
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await page.waitForURL('/studio/novels/comparison-edition?chapter=chapter-1&status=draft');
  await page.getByText('Planned', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('Chapter text').inputValue(), '');
  await page.getByLabel('Chapter text').fill('Private first paragraph.');
  await page.getByRole('button', { name: 'Publish chapter', exact: true }).click();
  assert.equal(await page.getByLabel('Title').evaluate(input => document.activeElement === input), true);
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await page.waitForURL('/studio/novels/comparison-edition?chapter=chapter-1&status=draft');
  await page.getByText('Private draft', { exact: true }).waitFor();
  await page.reload();
  await page.getByRole('link', { name: 'Untitled chapter 1' }).waitFor();
  assert.equal(await page.getByLabel('Title').inputValue(), '');
  assert.equal(await page.getByLabel('Chapter text').inputValue(), 'Private first paragraph.');
  await page.getByLabel('Title').fill(title);
  const renamed = page.waitForResponse(response =>
    response.request().method() === 'POST' && response.url() === origin + '/studio/novels/comparison-edition');
  await page.getByLabel('Chapter text').fill('The same private draft text appears in the comparison.');
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await page.waitForURL('/studio/novels/comparison-edition?chapter=chapter-1&status=draft');
  assert.equal((await renamed).status(), 303);
  await page.getByRole('link', { name: title, exact: true }).waitFor();
  assert.equal(await page.getByLabel('Chapter URL slug').isEditable(), false);
  await page.getByRole('link', { name: 'New chapter', exact: true }).click();
  await page.waitForURL('/studio/novels/comparison-edition');
  assert.equal(await page.getByLabel('Chapter number').inputValue(), '2');
  assert.equal(await page.getByLabel('Chapter URL slug').inputValue(), 'chapter-2');
  await page.goto('/studio/novels?view=editions&left=.original&right=comparison-edition');
  await page.locator('input[name="rightChapter"][value="chapter-1"]').check();
  await page.getByRole('button', { name: 'Compare selected chapters' }).click();
  await page.getByRole('heading', { name: 'Chapter 1 · ' + title, exact: true }).waitFor();
  assert.equal(await page.getByLabel('Saved text').inputValue(), 'The same private draft text appears in the comparison.');
  for (const width of [320, 1200]) {
    await page.setViewportSize({ width, height: 840 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  }

  // A first save must establish the new chapter identity even if typing continues.
  const creating = await context.newPage();
  await creating.setViewportSize({ width: 360, height: 800 });
  const novelPath = '/studio/novels/comparison-edition';
  await creating.goto(novelPath);
  await creating.getByLabel('Chapter URL slug').fill('first-save');
  const writing = creating.getByLabel('Chapter text');
  await writing.fill('First line.');
  await creating.route(origin + novelPath, async route => {
    await writing.press('End');
    await writing.pressSequentially(' Second line.');
    await route.continue();
  }, { times: 1 });
  await writing.press('Control+s');
  await creating.getByText(/edited during the request/).waitFor({ timeout: 4000 });
  assert.equal(await writing.inputValue(), 'First line. Second line.');
  assert.equal(await creating.getByLabel('Chapter URL slug').isEditable(), false);
  assert.equal(new URL(creating.url()).searchParams.get('chapter'), 'first-save');
  assert.equal(await creating.evaluate(() =>
    window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), false);
  await writing.press('Control+s');
  await creating.getByText('Draft saved.', { exact: true }).waitFor({ timeout: 4000 });
  await creating.reload();
  assert.equal(await writing.inputValue(), 'First line. Second line.');
  assert.equal(await creating.getByLabel('Title', { exact: true }).inputValue(), '');
  assert.equal((await fetch(origin + '/novels/comparison-edition/read/first-save')).status, 404);
  // After concurrent typing, reverting the title is itself an unsaved edit.
  const draftTitle = creating.getByLabel('Title', { exact: true });
  const canLeave = () => creating.evaluate(() =>
    window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  await draftTitle.fill('Saved title');
  await creating.route(origin + novelPath, async route => {
    await writing.fill('Still editing.');
    await route.continue();
  }, { times: 1 });
  await writing.press('Control+s');
  await creating.getByText(/edited during the request/).waitFor({ timeout: 4000 });
  await writing.fill('First line. Second line.');
  await draftTitle.fill('');
  assert.equal(await canLeave(), false, 'reverting the saved title must warn before leaving');
  await draftTitle.fill('Saved title');
  assert.equal(await canLeave(), true, 'all fields match the confirmed revision');
  await creating.reload();
  assert.equal(await draftTitle.inputValue(), 'Saved title');
  assert.equal(await writing.inputValue(), 'First line. Second line.');
  // Reverting to page-load text after a concurrent save is an unsaved edit.
  await writing.fill('Confirmed body.');
  await creating.route(origin + novelPath, async route => {
    await writing.fill('First line. Second line.');
    await route.continue();
  }, { times: 1 });
  await writing.press('Control+s');
  await creating.getByText(/edited during the request/).waitFor({ timeout: 4000 });
  assert.equal(await canLeave(), false);
  const replacement = { name: 'new.txt', mimeType: 'text/plain', buffer: Buffer.from('Replacement.') };
  const importPrompts = [];
  const cancelImport = async dialog => {
    importPrompts.push(dialog.message());
    await dialog.dismiss();
  };
  creating.on('dialog', cancelImport);
  const loadFile = creating.locator('[data-import]');
  await loadFile.setInputFiles(replacement);
  await creating.locator('[data-file-status]').filter({ hasText: /Kept your unsaved text|File loaded/ }).waitFor({ timeout: 3000 });
  assert.deepEqual(importPrompts, ['Replace the unsaved text with the selected file contents?']);
  assert.equal(await writing.inputValue(), 'First line. Second line.');
  await writing.fill('Confirmed body.');
  assert.equal(await canLeave(), true);
  await loadFile.setInputFiles(replacement);
  await creating.getByText(/File loaded into the editor/).waitFor({ timeout: 3000 });
  assert.equal(importPrompts.length, 1, 'confirmed text needs no replacement prompt');
  creating.off('dialog', cancelImport);
  assert.equal(await writing.inputValue(), 'Replacement.');
  assert.equal(await canLeave(), false);
  await writing.fill('Confirmed body.');
  await creating.reload();
  assert.equal(await writing.inputValue(), 'Confirmed body.');
  // A second explicit save during the very first write must use the newly
  // confirmed revision. Later keystrokes remain in the live editor only.
  await creating.goto(novelPath);
  await creating.getByLabel('Chapter URL slug').fill('double-save');
  await writing.fill('Initial.');
  const writes = [];
  await creating.route(origin + novelPath, async route => {
    const data = new URLSearchParams(route.request().postData());
    writes.push([data.get('intent'), data.get('body'), Boolean(data.get('revision'))]);
    if (writes.length === 1) {
      await writing.fill('Intermediate.');
      await writing.press('Control+s');
      await writing.fill('Explicit save.');
      await writing.press('Control+s');
      await writing.fill('Still typing.');
    }
    await route.continue();
  });
  await writing.press('Control+s');
  await creating.waitForFunction(() => {
    const status = document.querySelector('[data-save-status]');
    return status?.textContent.includes('edited during the request') &&
      !document.querySelector('button[value="draft"]').disabled;
  }, null, { timeout: 5000 });
  assert.deepEqual(writes, [['draft', 'Initial.', false], ['draft', 'Explicit save.', true]]);
  assert.equal(await writing.inputValue(), 'Still typing.');
  assert.equal(await creating.evaluate(() =>
    window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), false);
  const reopenedDraft = await context.newPage();
  await reopenedDraft.goto(novelPath + '?chapter=double-save');
  assert.equal(await reopenedDraft.getByLabel('Chapter text').inputValue(), 'Explicit save.');
  assert.equal((await fetch(origin + '/novels/comparison-edition/read/double-save')).status, 404);
  // Do not replay the queued keystroke over another writer's intervening save.
  await creating.unroute(origin + novelPath);
  const postCount = writes.length;
  await creating.route(origin + novelPath, async route => {
    writes.push(route.request().postData());
    if (writes.length !== postCount + 1) return route.abort();
    const response = await route.fetch({ maxRedirects: 0 });
    assert.equal(response.status(), 303);
    await writing.fill('My queued edit.');
    await writing.press('Control+s');
    await reopenedDraft.reload();
    await reopenedDraft.getByLabel('Chapter text').fill('Another session.');
    await reopenedDraft.getByLabel('Chapter text').press('Control+s');
    await reopenedDraft.getByText('Draft saved.', { exact: true }).waitFor({ timeout: 4000 });
    await route.fulfill({ response });
  });
  await writing.press('Control+s');
  await creating.getByText(/could not be matched/).waitFor({ timeout: 5000 });
  assert.equal(await writing.inputValue(), 'My queued edit.');
  await reopenedDraft.reload();
  assert.equal(await reopenedDraft.getByLabel('Chapter text').inputValue(), 'Another session.');
  assert.equal(writes.length, postCount + 1);
  await reopenedDraft.close();
  await creating.close();
});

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
  const authorContext = await browser.newContext({
    baseURL: origin,
    httpCredentials: { username: 'owner', password: ownerToken, origin },
    viewport: { width: 1200, height: 900 }
  });
  const page = await authorContext.newPage();
  page.setDefaultTimeout(5000);
  page.setDefaultNavigationTimeout(8000);

  for (const width of [1200, 360]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/');
    await page.getByRole('link', { name: 'Install app' }).click();
    await page.getByRole('heading', { name: 'Install Heaven Booksite' }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    const cdp = await authorContext.newCDPSession(page);
    try {
      const manifest = await cdp.send('Page.getAppManifest');
      assert.equal(manifest.url, origin + '/app.webmanifest');
      assert.equal(manifest.errors.length, 0);
    } finally {
      await cdp.detach();
    }
    const install = page.locator('[data-install-app]');
    const verify = page.getByLabel('Check your downloaded ZIP');
    const result = page.locator('#preview-result');
    const requests = [];
    const observe = request => requests.push(request.method());
    page.on('request', observe);
    await page.getByText('Check manually with SHA-256').click();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    const sample = { name: 'preview.zip', mimeType: 'application/zip', buffer: Buffer.from('abc') };
    await verify.setInputFiles(sample);
    await page.getByText(/wrong size/i).waitFor();
    // Use a small known SHA-256 vector in this browser only, never fetch an asset in CI.
    await verify.evaluate(input => { input.dataset.archiveBytes = '3'; });
    await verify.setInputFiles(sample);
    await page.getByText(/does not match/i).waitFor();
    await page.locator('#preview-digest').evaluate(node => {
      node.textContent = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    });
    await verify.setInputFiles(sample);
    await page.getByText(/ZIP verified/i).waitFor();
    await verify.setInputFiles([]);
    assert.equal(await result.textContent(), '');
    page.off('request', observe);
    assert.deepEqual(requests, []);
    await page.reload();
    await install.waitFor({ state: 'hidden' });
    const deferred = await page.evaluate(() => {
      window.booksiteInstallCalls = 0;
      const event = new Event('beforeinstallprompt', { cancelable: true });
      event.prompt = async () => { window.booksiteInstallCalls++; };
      window.dispatchEvent(event);
      return event.defaultPrevented;
    });
    assert.equal(deferred, true);
    await install.click();
    await install.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.booksiteInstallCalls), 1);
    await page.getByRole('heading', { name: 'iPhone and iPad' }).waitFor();
  }
  await page.setViewportSize({ width: 1200, height: 900 });

  const studio = '/studio?chapter=sample';
  const preview = studio + '&view=preview';
  const chapter = '/read/sample';
  const publicationState = page.locator('aside li').filter({ has: page.locator('a[aria-current="page"]') })
    .locator('.publication-state');
  const publishedLink = page.getByRole('link', { name: 'View published chapter' });
  const prose = 'Synthetic text for the Booksite browser check. 江水東流。';
  const paragraphs = Array.from({ length: 36 }, (_, index) => `Synthetic passage ${index + 1}. The river bent toward the old bridge.`);
  const importedChapter = ['***', prose, '***', '***', ...paragraphs, '***'].join('\n\n');
  const submit = async (button, status) => {
    const previous = await page.locator('[data-chapter-editor]').elementHandle();
    const [response] = await Promise.all([
      page.waitForResponse(response => response.url() === origin + '/studio' && response.request().method() === 'POST'),
      status === 'unpublish' ? page.waitForEvent('load') : page.waitForFunction(node => !node.isConnected, previous),
      page.getByRole('button', { name: button, exact: true }).click()
    ]);
    assert.equal(response.status(), 303, button + ' should redirect after a successful form submission');
    await page.waitForURL(url => url.pathname === '/studio' && url.searchParams.get('status') === status);
  };

  await page.addInitScript(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      if (this.name === 'chapter.txt' && window.rejectNextImport) {
        window.rejectNextImport = false;
        return Promise.reject(new Error('Synthetic intermittent file read failure'));
      }
      if (this.name !== 'delayed.txt') return read.call(this);
      return new Promise(resolve => {
        window.finishDelayedImport = text => resolve(new TextEncoder().encode(text).buffer);
      });
    };
  });
  await page.goto('/studio');
  const leaveStudio = page.getByRole('link', { name: 'Chapter index' });
  const keepEditing = async () => {
    const warning = page.waitForEvent('dialog');
    const navigation = leaveStudio.click();
    const dialog = await warning;
    assert.equal(dialog.type(), 'beforeunload');
    await dialog.dismiss();
    await navigation;
    assert.equal(new URL(page.url()).pathname, '/studio');
  };
  const titleField = page.getByLabel('Title');
  await titleField.fill('Unsaved synthetic title');
  await keepEditing();
  assert.equal(await titleField.inputValue(), 'Unsaved synthetic title');
  await titleField.fill('');
  await leaveStudio.click();
  await page.waitForURL('/chapters');
  await page.goto('/studio');
  assert.equal(await page.locator('h1').evaluate(async heading => {
    const faces = await document.fonts.load('400 24px Newsreader');
    return getComputedStyle(heading).fontFamily.startsWith('Newsreader,') &&
      faces.some(face => face.family === 'Newsreader' && face.status === 'loaded');
  }), true);
  const comparison = page.locator('[data-opening-comparison]');
  await comparison.getByText('Compare chapter openings').click();
  const examples = comparison.locator('.chapter-opening');
  assert.deepEqual(await examples.evaluateAll(nodes => nodes.map(node => node.dataset.opening)),
    ['margin', 'inscription', 'register']);
  await page.getByLabel('Title').fill('<Untitled chapter>');
  await page.getByLabel('Chapter number').fill('0');
  assert.deepEqual(await comparison.locator('.opening-title').allTextContents(), Array(3).fill('<Untitled chapter>'));
  assert.deepEqual(await comparison.locator('.edition').allTextContents(), Array(3).fill('Prologue'));
  assert.equal(await page.getByLabel('Chapter opening').inputValue(), '');
  await page.setViewportSize({ width: 320, height: 720 });
  await page.getByLabel('Title').fill('A'.repeat(160));
  assert.ok(await comparison.evaluate(section => section.scrollWidth <= section.clientWidth));
  assert.ok(await examples.evaluateAll(nodes => nodes.every(node => node.scrollWidth <= node.clientWidth)));
  await page.setViewportSize({ width: 1200, height: 900 });
  await comparison.getByText('Compare chapter openings').click();
  await page.getByLabel('Chapter number').fill('1');
  await page.getByLabel('Chapter URL slug').fill('sample');
  await page.getByLabel('Title').fill('Synthetic Chapter');
  const editor = page.getByLabel('Chapter text');
  const delayedFile = { name: 'delayed.txt', mimeType: 'text/plain', buffer: Buffer.from('First file') };
  await editor.fill('Existing draft');
  await page.getByLabel('Load manuscript file').setInputFiles(delayedFile);
  await page.waitForFunction(() => typeof window.finishDelayedImport === 'function');
  await editor.fill('Edits made during import');
  await page.evaluate(() => window.finishDelayedImport('Late file contents'));
  assert.equal(await editor.inputValue(), 'Edits made during import');
  await page.getByText('The editor changed while the file was loading. Choose the file again to import it.', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('Load manuscript file').inputValue(), '');
  const filePicker = page.getByLabel('Load manuscript file');
  const chapterFile = {
    name: 'chapter.txt', mimeType: 'text/plain', buffer: Buffer.from(importedChapter)
  };
  await page.evaluate(() => { window.rejectNextImport = true; });
  await filePicker.setInputFiles(chapterFile);
  await page.getByText('The file could not be opened.', { exact: true }).waitFor();
  assert.equal(await filePicker.inputValue(), '');
  assert.equal(await editor.inputValue(), 'Edits made during import');
  const loadReplacingEdits = async accept => {
    const prompt = page.waitForEvent('dialog', { timeout: 3000 });
    const loadFile = filePicker.setInputFiles(chapterFile);
    const dialog = await prompt;
    assert.equal(dialog.type(), 'confirm');
    assert.match(dialog.message(), /Replace the unsaved text/);
    if (accept) await dialog.accept();
    else await dialog.dismiss();
    await loadFile;
  };
  await loadReplacingEdits(false);
  await page.getByText('Kept your unsaved text.', { exact: true }).waitFor();
  assert.equal(await editor.inputValue(), 'Edits made during import');
  assert.equal(await filePicker.inputValue(), '');
  await loadReplacingEdits(true);
  await page.getByRole('status').filter({ hasText: 'File loaded' }).waitFor();
  await page.getByLabel('Chapter opening').selectOption('inscription');
  const illustration = page.getByRole('checkbox', { name: 'Reserve space for a chapter illustration' });
  assert.equal(await illustration.isChecked(), false);
  await illustration.check();
  await page.setViewportSize({ width: 320, height: 720 });
  const [unsavedPreview] = await Promise.all([
    authorContext.waitForEvent('page'), page.getByRole('button', { name: 'Preview unsaved chapter' }).click()
  ]);
  await unsavedPreview.getByRole('heading', { name: 'Synthetic Chapter' }).waitFor();
  await keepEditing();
  assert.equal(await editor.inputValue(), importedChapter);
  assert.equal(await unsavedPreview.locator('.chapter-opening').getAttribute('data-opening'), 'inscription');
  const previewSeal = await sealPattern(unsavedPreview.locator('.chapter-opening'));
  assert.equal(await divider(unsavedPreview).count(), 1);
  const illustrationPlacement = unsavedPreview.locator('.chapter-illustration');
  assert.equal(await illustrationPlacement.locator('.folio-mark').getAttribute('data-opening'), 'inscription');
  for (const width of [320, 1200]) {
    await unsavedPreview.setViewportSize({ width, height: 720 });
    assert.ok(await unsavedPreview.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const box = await illustrationPlacement.boundingBox();
    assert.ok(box.width > box.height && box.x >= 0 && box.x + box.width <= width);
  }
  assert.equal(await unsavedPreview.evaluate(() => localStorage.getItem('sdh-reading-position')), null);
  assert.equal(await unsavedPreview.evaluate(() => window.opener === null), true);
  assert.equal((await authorContext.request.get(studio)).status(), 404);
  assert.equal((await fetch(origin + chapter)).status, 404);
  await unsavedPreview.close();
  assert.equal(await page.getByLabel('Chapter text').inputValue(), importedChapter);
  await page.getByLabel('Chapter opening').selectOption('');
  await page.setViewportSize({ width: 1200, height: 900 });
  await submit('Save draft', 'draft');
  assert.equal(await illustration.isChecked(), true);
  assert.equal(await publicationState.textContent(), 'Private draft');
  assert.equal(await publishedLink.count(), 0);
  assert.equal((await fetch(origin + preview)).status, 401);
  assert.equal((await fetch(origin + chapter)).status, 404);

  await page.getByRole('link', { name: 'New chapter', exact: true }).click();
  await page.waitForURL('/studio');
  assert.equal(await page.getByLabel('Chapter text').inputValue(), '');
  assert.equal(await page.getByLabel('Chapter number').inputValue(), '2');
  assert.equal(await page.getByLabel('Chapter URL slug').inputValue(), 'chapter-2');
  const resumeDraft = page.getByRole('link', { name: 'Resume Synthetic Chapter', exact: true });
  await resumeDraft.waitFor();
  assert.equal(await resumeDraft.getAttribute('href'), studio);
  await page.setViewportSize({ width: 360, height: 800 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
  await page.reload();
  await resumeDraft.focus();
  await page.keyboard.press('Enter');
  await page.waitForURL(studio);
  assert.equal(await page.getByLabel('Chapter text').inputValue(), importedChapter);
  assert.equal(await resumeDraft.count(), 0);
  await page.evaluate(() => localStorage.setItem('booksite-studio-chapter:/studio', 'missing-chapter'));
  await page.goto('/studio');
  assert.equal(await page.getByRole('link', { name: /^Resume / }).count(), 0);
  await page.goto(studio);
  await page.setViewportSize({ width: 1200, height: 900 });

  await page.getByRole('link', { name: 'Preview saved draft' }).click();
  await page.waitForURL(preview);
  await page.getByText(prose, { exact: true }).waitFor();
  assert.equal(await divider(page).count(), 1);
  assert.equal(await page.locator('.chapter-illustration').count(), 1);
  const automaticOpening = await page.locator('.chapter-opening').getAttribute('data-opening');
  const opening = automaticOpening === 'register' ? 'margin' : 'register';
  const themePicker = page.getByLabel('Reading theme');
  const colorScheme = () => page.locator('html').evaluate(node => getComputedStyle(node).colorScheme);
  const pageColor = () => page.locator('body').evaluate(node => getComputedStyle(node).backgroundColor);
  assert.equal(await themePicker.inputValue(), 'device');
  await page.emulateMedia({ colorScheme: 'dark' });
  assert.equal(await colorScheme(), 'dark');
  assert.equal(await pageColor(), 'rgb(17, 15, 13)');
  await themePicker.selectOption('paper');
  assert.equal(await colorScheme(), 'light');
  assert.equal(await pageColor(), 'rgb(238, 231, 218)');
  await themePicker.selectOption('device');
  assert.equal(await colorScheme(), 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  assert.equal(await colorScheme(), 'light');
  await themePicker.selectOption('ink');
  const sizePicker = page.getByRole('combobox', { name: 'Text size' });
  const proseSize = () => page.locator('.prose').evaluate(node => parseFloat(getComputedStyle(node).fontSize));
  assert.equal(await sizePicker.inputValue(), 'regular');
  const regularSize = await proseSize();
  await sizePicker.press('End');
  assert.equal(await sizePicker.inputValue(), 'largest');
  assert.ok(await proseSize() > regularSize);
  await page.setViewportSize({ width: 320, height: 840 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await sizePicker.selectOption('large');
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'ink');
  assert.equal(await colorScheme(), 'dark');
  assert.equal(await page.evaluate(() => localStorage.getItem('sdh-last-chapter')), null);
  await page.setViewportSize({ width: 390, height: 840 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByText('Jump to a scene (2)', { exact: true }).click();
  await page.getByRole('link', { name: 'Scene 2', exact: true }).click();
  await page.waitForURL(preview + '#scene-2');
  assert.equal(await page.locator(':target').textContent(), paragraphs[0]);
  assert.equal(await page.locator(':focus').getAttribute('id'), 'scene-2');
  assert.equal(await page.locator('.scene-index .folio-mark').first().getAttribute('data-opening'), automaticOpening);
  await page.getByText(paragraphs[14], { exact: true }).evaluate(node => node.scrollIntoView());
  assert.equal(await page.evaluate(() => localStorage.getItem('sdh-reading-position')), null);

  await page.getByRole('link', { name: 'Return to editor' }).click();
  await page.waitForURL(studio);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const openingPicker = page.getByLabel('Chapter opening');
  assert.equal(await openingPicker.inputValue(), '');
  await comparison.getByText('Compare chapter openings').click();
  const choice = id => comparison.getByRole('button', { name: `Use ${id[0].toUpperCase() + id.slice(1)}`, exact: true });
  const selected = comparison.locator('button[aria-pressed="true"]');
  const otherOpening = opening === 'margin' ? 'register' : 'margin';
  assert.equal(await selected.count(), 0);
  await openingPicker.selectOption(otherOpening);
  assert.equal(await choice(otherOpening).getAttribute('aria-pressed'), 'true');
  await choice(opening).focus();
  await choice(opening).press('Space');
  assert.equal(await openingPicker.inputValue(), opening);
  assert.equal(await choice(opening).getAttribute('aria-pressed'), 'true');
  assert.equal(await selected.count(), 1);
  assert.equal((await fetch(origin + chapter)).status, 404);
  await openingPicker.selectOption('');
  assert.equal(await selected.count(), 0);
  await choice(opening).click();
  await submit('Save draft', 'draft');
  assert.equal(await openingPicker.inputValue(), opening);
  await comparison.getByText('Compare chapter openings').click();
  assert.equal(await choice(opening).getAttribute('aria-pressed'), 'true');
  await page.getByRole('link', { name: 'Preview saved draft' }).click();
  assert.equal(await page.locator('.chapter-opening').getAttribute('data-opening'), opening);
  const previewDivider = await dividerShape(divider(page));
  assert.equal((await fetch(origin + chapter)).status, 404);
  await page.getByRole('link', { name: 'Return to editor' }).click();
  await submit('Publish chapter', 'publish');
  assert.equal(await publicationState.textContent(), 'Published');
  await submit('Save draft', 'draft');
  assert.equal(await publicationState.textContent(), 'Published');
  await illustration.uncheck();
  await submit('Save draft', 'draft');
  assert.equal(await publicationState.textContent(), 'Published · unpublished changes');
  assert.match(await (await fetch(origin + chapter)).text(), /class="chapter-illustration"/);
  await illustration.check();
  await submit('Save draft', 'draft');
  assert.equal(await publicationState.textContent(), 'Published');
  await publishedLink.click();
  await page.waitForURL(chapter);
  await page.getByText(prose, { exact: true }).waitFor();
  assert.equal(await page.locator('.chapter-opening').getAttribute('data-opening'), opening);
  assert.equal(await page.locator('.chapter-illustration .folio-mark').getAttribute('data-opening'), opening);
  assert.deepEqual(await dividerShape(divider(page)), previewDivider);
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'ink');
  assert.equal(await themePicker.inputValue(), 'ink');
  assert.equal(await page.locator('[data-reader]').getAttribute('data-size'), 'large');
  assert.equal(await sizePicker.inputValue(), 'large');
  assert.equal(await page.evaluate(() => localStorage.getItem('sdh-last-chapter')), 'sample');
  await page.goto('/studio');
  await page.getByLabel('Chapter number').fill('10');
  await page.getByLabel('Chapter URL slug').fill('second');
  await page.getByLabel('Title').fill('Another published chapter');
  await page.getByLabel('Chapter text').fill('Another synthetic chapter.');
  await submit('Publish chapter', 'publish');

  for (const width of [1200, 320]) {
    await page.setViewportSize({ width, height: 840 });
    await page.goto('/chapters');
    assert.equal(await colorScheme(), 'dark');
    assert.equal(await pageColor(), 'rgb(17, 15, 13)');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const list = page.locator('[data-chapter-index]');
    const search = page.getByRole('searchbox', { name: 'Find a chapter' });
    assert.equal(await list.getByRole('link').count(), 2);
    const tools = await page.getByRole('complementary', { name: 'Chapter tools' }).boundingBox();
    const contents = await list.boundingBox();
    assert.equal(tools.x + tools.width < contents.x, width === 1200);
    assert.equal(tools.y + tools.height <= contents.y, width === 320);
    await page.reload();
    assert.deepEqual(await page.getByRole('complementary', { name: 'Chapter tools' }).boundingBox(), tools);
    const entry = list.getByRole('link', { name: 'Chapter 1 Synthetic Chapter', exact: true });
    assert.equal(await entry.locator('.folio-mark').getAttribute('data-opening'), opening);
    const positions = await entry.locator('.index-entry').evaluate(node => {
      const [number, title] = [...node.children].map(child => child.getBoundingClientRect());
      return { gutter: title.x > number.x, stacked: title.top >= number.bottom };
    });
    assert.deepEqual(positions, { gutter: width === 1200, stacked: width === 320 });
    assert.ok((await entry.boundingBox()).height >= 44);
    await entry.focus();
    assert.equal(await entry.evaluate(node => getComputedStyle(node).outlineStyle), 'solid');
    await search.fill('０１');
    assert.equal(await list.getByRole('link').count(), 1);
    assert.equal(await list.getByRole('link').getAttribute('href'), chapter);
    await search.fill('ANOTHER   PUBLISHED');
    assert.equal(await list.getByRole('link').getAttribute('href'), '/read/second');
    await search.fill('absent');
    assert.equal(await list.getByRole('link').count(), 0);
    const status = page.getByRole('status');
    assert.equal(await status.textContent(), 'No matching chapters.');
    const emptyResults = await status.boundingBox();
    assert.equal(emptyResults.x, contents.x);
    assert.equal(emptyResults.width, contents.width);
    assert.equal(await search.evaluate(node => document.activeElement === node), true);
    await search.fill('');
    assert.equal(await list.getByRole('link').count(), 2);
  }
  const plainPage = await browser.newPage({ baseURL: origin, javaScriptEnabled: false, colorScheme: 'dark' });
  await plainPage.goto('/chapters');
  assert.equal(await plainPage.locator('[data-chapter-index]').getByRole('link').count(), 2);
  assert.equal(await plainPage.getByRole('searchbox').count(), 0);
  assert.equal(await plainPage.getByRole('complementary', { name: 'Chapter tools' }).count(), 0);
  const plainContents = plainPage.locator('[data-chapter-index]');
  assert.equal(await plainContents.evaluate(node => node.offsetWidth), await plainContents.evaluate(node => node.parentElement.clientWidth));
  assert.equal(await plainPage.getByRole('link', {name:/Continue reading/}).count(), 0);
  const chapterEntry = plainPage.locator(`[data-chapter-index] a[href="${chapter}"]`);
  const nextEntry = plainPage.locator('[data-chapter-index] a[href="/read/second"]');
  assert.equal(await sealPattern(chapterEntry), previewSeal);
  const nextSeal = await sealPattern(nextEntry);
  assert.notEqual(nextSeal, previewSeal);
  const nextOpening = await plainPage.locator('a[href="/read/second"] .folio-mark').getAttribute('data-opening');
  await plainPage.setViewportSize({width:320,height:840});
  await plainPage.goto(chapter);
  assert.equal(await plainPage.locator('html').evaluate(node => getComputedStyle(node).colorScheme), 'dark');
  assert.equal(await plainPage.getByLabel('Reading theme').isVisible(), false);
  assert.equal(await plainPage.getByLabel('Text size').isVisible(), false);
  const pageTurns = plainPage.getByRole('navigation', { name: 'Chapter navigation' });
  const contents = pageTurns.getByRole('link', { name: 'Chapter index' });
  const pageNext = pageTurns.getByRole('link', { name: 'Next →' });
  for (const width of [320, 1200]) {
    await plainPage.setViewportSize({ width, height: 840 });
    const [bar, index, next] = await Promise.all([
      pageTurns.boundingBox(), contents.boundingBox(), pageNext.boundingBox()
    ]);
    assert.ok(Math.abs(index.x + index.width / 2 - (bar.x + bar.width / 2)) < 1);
    assert.ok(index.height >= 44 && next.height >= 44 && next.x >= index.x + index.width);
  }
  await plainPage.setViewportSize({ width: 320, height: 840 });
  await contents.focus();
  await plainPage.keyboard.press('Tab');
  assert.equal(await pageNext.evaluate(link => link === document.activeElement), true);
  const turns = plainPage.getByRole('navigation', {name:'Continue through the book'});
  const next = turns.getByRole('link', {name:'Next chapter Another published chapter'});
  assert.equal(await next.locator('.folio-mark').getAttribute('data-opening'), nextOpening);
  assert.equal(await sealPattern(next), nextSeal);
  for (const width of [320, 1200, 320]) {
    await plainPage.setViewportSize({ width, height: 840 });
    const list = await turns.locator('.chapter-turn-list').boundingBox();
    const entry = await next.boundingBox();
    assert.ok(entry.height >= 44);
    assert.equal(entry.x + entry.width, list.x + list.width);
    assert.equal(entry.x > list.x, width === 1200);
  }
  const openingSeal = plainPage.locator('.chapter-opening');
  assert.equal(await sealPattern(openingSeal), previewSeal);
  const paintedCell = openingSeal.locator('.chapter-seal b').first();
  const painted = await paintedCell.evaluate(cell => {
    const style = getComputedStyle(cell);
    const box = cell.getBoundingClientRect();
    return style.backgroundColor === style.color && box.width > 0 && box.height > 0;
  });
  assert.ok(painted, 'The sealed impression is visible with JavaScript disabled');
  assert.equal(await turns.getByRole('link', {name:/Previous chapter/}).count(), 0);
  assert.ok(await plainPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const sceneIndex = plainPage.locator('.scene-index');
  assert.equal(await sceneIndex.getByRole('link').count(), 0);
  await sceneIndex.locator('summary').focus();
  await plainPage.keyboard.press('Enter');
  const secondScene = sceneIndex.getByRole('link', { name: 'Scene 2', exact: true });
  const sceneTarget = await secondScene.getAttribute('href');
  assert.equal(await secondScene.locator('.folio-mark').getAttribute('data-opening'), opening);
  const sceneLinks = sceneIndex.getByRole('link');
  assert.deepEqual(await sceneLinks.allTextContents(), ['Scene 1', 'Scene 2']);
  for (const width of [320, 1100, 320]) {
    await plainPage.setViewportSize({width,height:840});
    const [firstRow, secondRow] = await Promise.all(
      [0, 1].map(index => sceneLinks.nth(index).boundingBox()));
    assert.ok(firstRow.height >= 44 && secondRow.height >= 44);
    assert.equal(firstRow.x, secondRow.x);
    assert.equal(firstRow.width, secondRow.width);
    assert.ok(firstRow.y < secondRow.y);
    assert.equal(await secondScene.locator('.folio-mark').evaluate(mark =>
      getComputedStyle(mark).borderInlineEndWidth), '1px');
    assert.equal(await secondScene.getAttribute('href'), sceneTarget);
  }
  await secondScene.press('Enter');
  await plainPage.waitForURL(chapter + sceneTarget);
  assert.equal(await plainPage.locator(':target').textContent(), paragraphs[0]);
  assert.equal(await plainPage.locator(':focus').getAttribute('id'), sceneTarget.slice(1));
  assert.ok(await plainPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await next.click();
  await plainPage.waitForURL('/read/second');
  assert.equal(await plainPage.locator('.chapter-illustration').count(), 0);
  assert.equal(await turns.getByRole('link', {name:'Previous chapter Synthetic Chapter'}).getAttribute('href'), chapter);
  assert.equal(await turns.getByRole('link', {name:/Next chapter/}).count(), 0);
  assert.equal(await plainPage.locator('.scene-index').count(), 0);
  await plainPage.close();

  await page.goto('/');
  const resume = page.getByRole('link', { name: 'Continue reading' });
  assert.equal(await resume.getAttribute('href'), chapter);
  await resume.click();
  await page.setViewportSize({ width: 1200, height: 12000 });
  const readerScenes = page.locator('.scene-index');
  await readerScenes.locator('summary').click();
  const jumpToSecond = readerScenes.getByRole('link', { name: 'Scene 2', exact: true });
  const secondAnchor = await jumpToSecond.getAttribute('href');
  await jumpToSecond.click();
  await page.waitForURL(chapter + secondAnchor);
  assert.equal(await page.evaluate(() => scrollY), 0);
  const secondFingerprint = await page.locator(':target').getAttribute('data-passage');
  const secondBookmark = `sample${secondAnchor}#${secondFingerprint}`;
  await page.waitForFunction(expected => localStorage.getItem('sdh-reading-position') === expected, secondBookmark);
  await page.goto('/');
  assert.equal(await resume.getAttribute('href'), chapter + secondAnchor);
  await page.setViewportSize({ width: 390, height: 840 });
  await resume.click();
  const marker = page.getByText(paragraphs[14], { exact: true });
  const passage = await marker.getAttribute('id');
  const fingerprint = await marker.getAttribute('data-passage');
  assert.match(passage, /^passage-[0-9a-f]{12}-[0-9]+$/);
  assert.match(fingerprint, /^[0-9a-f]{32}$/);
  await marker.evaluate(node => node.scrollIntoView({ block: 'start' }));
  await page.waitForFunction(expected => localStorage.getItem('sdh-reading-position') === expected, `sample#${passage}#${fingerprint}`);
  await page.goto('/');
  assert.equal(await resume.getAttribute('href'), chapter + '#' + passage);
  await resume.click();
  await page.waitForURL(chapter + '#' + passage);
  assert.ok(await marker.evaluate(node => Math.abs(node.getBoundingClientRect().top) <= 16));
  // Simulate a retained reader document after another chapter changed the shared bookmark.
  const laterMarker = page.getByText(paragraphs[20], { exact: true });
  await laterMarker.evaluate(node => node.scrollIntoView({ block: 'start' }));
  const laterBookmark = await laterMarker.evaluate(node => `sample#${node.id}#${node.dataset.passage}`);
  await page.waitForFunction(expected => localStorage.getItem('sdh-reading-position') === expected, laterBookmark);
  assert.equal(new URL(page.url()).hash, '#' + passage);
  const restoreAfterReadingSecond = () => {
    localStorage.setItem('sdh-last-chapter', 'second');
    localStorage.setItem('sdh-reading-position', 'second##');
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  };
  await page.evaluate(restoreAfterReadingSecond);
  assert.deepEqual(await page.evaluate(() => [
    localStorage.getItem('sdh-last-chapter'), localStorage.getItem('sdh-reading-position')
  ]), ['sample', laterBookmark]);
  await marker.evaluate(node => node.scrollIntoView({ block: 'start' }));
  await page.waitForFunction(expected => localStorage.getItem('sdh-reading-position') === expected, `sample#${passage}#${fingerprint}`);
  for (const width of [1200, 320]) {
    await page.setViewportSize({ width, height: 840 });
    await page.goto('/chapters');
    const indexResume = page.getByRole('link', { name: 'Continue reading Synthetic Chapter' });
    assert.equal(await indexResume.getAttribute('href'), chapter + '#' + passage);
    assert.equal(await indexResume.locator('.folio-mark').getAttribute('data-opening'), opening);
    assert.equal(await sealPattern(indexResume), previewSeal);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.evaluate(restoreAfterReadingSecond);
    const secondResume = page.getByRole('link', { name: 'Continue reading Another published chapter' });
    assert.equal(await sealPattern(secondResume), nextSeal);
    assert.equal(await secondResume.getAttribute('href'), '/read/second');
    await page.evaluate(bookmark => {
      localStorage.setItem('sdh-last-chapter', 'sample');
      localStorage.setItem('sdh-reading-position', bookmark);
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    }, `sample#${passage}#${fingerprint}`);
    await indexResume.click();
    await page.waitForURL(chapter + '#' + passage);
    assert.ok(await marker.evaluate(node => Math.abs(node.getBoundingClientRect().top) <= 16));
  }
  const indexTab = await authorContext.newPage();
  await indexTab.setViewportSize({ width: 320, height: 840 });
  indexTab.setDefaultTimeout(5000);
  await indexTab.goto('/chapters');
  const liveResume = indexTab.locator('[data-index-resume]');
  assert.equal(await liveResume.getAttribute('href'), chapter + '#' + passage);
  await page.goto('/read/second');
  await indexTab.getByRole('link', { name: 'Continue reading Another published chapter' }).waitFor();
  assert.equal(await liveResume.getAttribute('href'), '/read/second');
  assert.equal(await sealPattern(liveResume), nextSeal);
  await page.goto(chapter + '#' + passage);
  await liveResume.locator('[data-resume-title]').getByText('Synthetic Chapter', { exact: true }).waitFor();
  await indexTab.waitForFunction(path => document.querySelector('[data-index-resume]').getAttribute('href') === path,
    chapter + '#' + passage);
  assert.equal(await sealPattern(liveResume), previewSeal);
  await indexTab.close();
  await page.goto(studio);
  const stalePage = await authorContext.newPage();
  stalePage.setDefaultTimeout(5000);
  await stalePage.goto(studio);
  await page.getByLabel('Chapter text').fill([prose, 'New opening passage.', ...paragraphs, 'Revised ending.'].join('\n\n'));
  await openingPicker.selectOption('');
  await submit('Save draft', 'draft');
  assert.equal(await publicationState.textContent(), 'Published · unpublished changes');
  for (const width of [1200, 320]) {
    await page.setViewportSize({ width, height: 840 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await publishedLink.isVisible());
  }
  const unsaved = 'Synthetic unsaved edit from a second tab.\n\nKeep both paragraphs.';
  await stalePage.getByLabel('Chapter text').fill(unsaved);
  await stalePage.getByLabel('Chapter number').fill('42');
  await stalePage.getByLabel('Title', { exact: true }).fill('Recovered working title');
  await stalePage.getByLabel('Chapter opening').selectOption('register');
  await stalePage.getByLabel('Reserve space for a chapter illustration').check();
  const [conflict] = await Promise.all([
    stalePage.waitForResponse(response => response.request().method() === 'POST' && response.status() === 409),
    stalePage.getByRole('button', { name: 'Publish chapter', exact: true }).click()
  ]);
  assert.equal(conflict.headers()['cache-control'], 'no-store');
  await stalePage.getByRole('heading', { name: 'Chapter changed in another session' }).waitFor();
  const recovery = stalePage.getByLabel('Chapter text');
  // A reflexive second save must not authorize replacing another tab's work.
  await stalePage.evaluate(() => {
    window.draftAttempts = 0;
    document.querySelector('[data-chapter-editor]').addEventListener('submit', event => {
      if (event.submitter?.value === 'draft') window.draftAttempts++;
    }, true);
  });
  const recoveredTitle = stalePage.getByLabel('Title', { exact: true });
  for (const [field, key] of [[recovery, 'Control+s'], [recovery, 'Meta+s'], [recoveredTitle, 'Enter']]) {
    await field.press(key);
    assert.equal(await stalePage.evaluate(() => window.draftAttempts), 0);
    assert.ok(await stalePage.locator('[data-chapter-conflict] h2').evaluate(el => el === document.activeElement));
  }
  const replace = stalePage.getByRole('button', { name: 'Save recovered draft' });
  assert.equal(await replace.getAttribute('aria-keyshortcuts'), null);
  const savedCopy = await page.context().newPage();
  await savedCopy.goto(studio);
  assert.match(await savedCopy.getByLabel('Chapter text').inputValue(), /Revised ending\.$/);
  await savedCopy.close();
  assert.equal(await recovery.inputValue(), unsaved);
  assert.equal(await recovery.getAttribute('readonly'), null);
  assert.equal(await stalePage.getByLabel('Chapter number').inputValue(), '42');
  assert.equal(await stalePage.getByLabel('Title', { exact: true }).inputValue(), 'Recovered working title');
  assert.equal(await stalePage.getByLabel('Chapter opening').inputValue(), 'register');
  assert.equal(await stalePage.getByLabel('Reserve space for a chapter illustration').isChecked(), true);
  assert.equal(await stalePage.getByRole('button', { name: 'Publish chapter', exact: true }).count(), 0);
  await stalePage.getByText('Compare with the latest saved draft', { exact: true }).click();
  assert.match(await stalePage.locator('.difference-left').first().innerText(), /Revised ending/);
  assert.doesNotMatch(await (await fetch(origin + chapter)).text(), /Recovered working title|Synthetic unsaved edit/);
  for (const width of [1200, 320]) {
    await stalePage.setViewportSize({ width, height: 840 });
    assert.ok(await stalePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await stalePage.getByRole('button', { name: 'Discard recovery and open saved draft' }).click();
  assert.match(await stalePage.getByLabel('Chapter text').inputValue(), /Revised ending\.$/);
  assert.equal(await stalePage.getByLabel('Chapter opening').inputValue(), '');
  await stalePage.close();
  const chapterEditor = page.getByLabel('Chapter text');
  const savedText = await chapterEditor.inputValue();
  await chapterEditor.fill('Unsaved text must stay in the editor.');
  const [singleReview] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download saved draft for review', exact: true }).click()
  ]);
  assert.equal(singleReview.suggestedFilename(), 'booksite-saved-draft-review.json');
  const singlePacket = JSON.parse(await readFile(await singleReview.path(), 'utf8'));
  assert.equal(singlePacket.schema, 'heaven-booksite/saved-draft-review/v1');
  assert.equal(singlePacket.versions.length, 1);
  assert.equal(singlePacket.versions[0].body, savedText);
  assert.equal(await chapterEditor.inputValue(), 'Unsaved text must stay in the editor.');
  await chapterEditor.fill(savedText);
  const [draftDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Download saved drafts', exact: true }).click()
  ]);
  assert.equal(draftDownload.suggestedFilename(), 'booksite-current-drafts.txt');
  assert.match(await readFile(await draftDownload.path(), 'utf8'), /Revised ending\./);
  await publishedLink.click();
  await page.waitForURL(chapter);
  assert.equal(await page.locator('.chapter-opening').getAttribute('data-opening'), opening);
  await page.goto(studio);
  await submit('Publish chapter', 'publish');
  assert.equal(await publicationState.textContent(), 'Published');
  await page.goto('/');
  assert.equal(await resume.getAttribute('href'), chapter + '#' + passage);
  await resume.click();
  await page.waitForURL(url => url.pathname === chapter && /^#passage-/.test(url.hash) && url.hash !== '#' + passage);
  const revisedPassage = await marker.getAttribute('id');
  await page.waitForFunction(id => Math.abs(document.getElementById(id).getBoundingClientRect().top) <= 16, revisedPassage);
  assert.equal(await marker.getAttribute('data-passage'), fingerprint);
  assert.equal(await page.evaluate(() => localStorage.getItem('sdh-reading-position')), `sample#${revisedPassage}#${fingerprint}`);
  assert.equal(await page.locator('.chapter-opening').getAttribute('data-opening'), automaticOpening);
  assert.equal(await page.locator('#' + passage).count(), 0);

  await page.goto(studio);
  await page.getByLabel('Chapter text').fill([prose, paragraphs[14], ...paragraphs].join('\n\n'));
  await submit('Publish chapter', 'publish');
  await page.goto('/');
  await resume.click();
  await page.waitForURL(chapter + '#' + revisedPassage);
  assert.equal(await page.locator(`[data-passage="${fingerprint}"]`).count(), 2);
  assert.equal(await page.evaluate(() => window.scrollY), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem('sdh-reading-position')), 'sample##');
  await page.goto('/');
  assert.equal(await resume.getAttribute('href'), chapter);
  await page.goto('/chapters');
  assert.equal(await page.getByRole('link', { name: 'Continue reading Synthetic Chapter' }).getAttribute('href'), chapter);
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto(studio);
  await page.getByRole('link', { name: 'Chapter alternatives' }).click();
  await page.getByLabel('New alternative name').fill('Alternate opening');
  await page.getByRole('button', { name: 'Create alternative' }).click();
  await page.getByLabel('Right name').waitFor();
  assert.match(await page.getByLabel('Right text').inputValue(), /^Synthetic text/);
  const alternativeText = ['Private browser alternative.', ...paragraphs].join('\n\n');
  const comparisonEditors = page.locator('[data-alternative-editor] textarea');
  const leftEditor = comparisonEditors.nth(0);
  const rightEditor = comparisonEditors.nth(1);
  await rightEditor.fill(alternativeText);
  await page.getByLabel('Scroll versions together').check();
  await rightEditor.evaluate(editor => { editor.setSelectionRange(12, 26); editor.scrollTop = 180; });
  await page.waitForFunction(() => document.querySelector('[data-comparison-text="draft"]').scrollTop > 100);
  const savedPosition = await rightEditor.evaluate(editor =>
    [editor.scrollTop, editor.selectionStart, editor.selectionEnd]);
  await Promise.all([page.waitForEvent('load'), rightEditor.press('Control+s')]);
  assert.equal(await rightEditor.inputValue(), alternativeText);
  const restoredPosition = await rightEditor.evaluate(editor =>
    [editor.scrollTop, editor.selectionStart, editor.selectionEnd]);
  assert.deepEqual(restoredPosition.slice(1), savedPosition.slice(1));
  assert.ok(Math.abs(restoredPosition[0] - savedPosition[0]) <= 4,
    'The same text should remain visible after the browser restores font and scroll metrics.');
  assert.match(await leftEditor.inputValue(), /^Synthetic text/);
  const panes = page.locator('.chapter-alternatives');
  assert.equal(await panes.evaluate(node => getComputedStyle(node).gridTemplateColumns.split(' ').length), 2);
  await page.setViewportSize({ width: 360, height: 800 });
  assert.equal(await panes.evaluate(node => getComputedStyle(node).gridTemplateColumns.split(' ').length), 1);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
  await page.reload();
  assert.equal(await rightEditor.inputValue(), alternativeText);
  assert.equal(await page.getByLabel('Scroll versions together').isChecked(), true);
  const storedPassage = alternativeText.slice(12, 26);
  const beforeTransfer = await leftEditor.inputValue();
  const addRight = page.getByRole('button', { name: 'Add right selection' });
  const combinedText = page.locator('[data-compose-alternative] textarea');
  for (const action of [page.getByRole('button', { name: 'Copy right selection to left' }), addRight]) {
    await action.click();
    const hint = await page.locator('[data-copy-status]').innerText();
    assert.ok(hint.includes(storedPassage) && hint.includes(await action.innerText()));
    assert.equal(await leftEditor.inputValue(), beforeTransfer);
    assert.equal(await rightEditor.inputValue(), alternativeText);
    assert.equal(await combinedText.inputValue(), '');
  }
  await addRight.click();
  assert.equal(await combinedText.inputValue(), storedPassage);
  await combinedText.press('Control+z');
  assert.equal(await combinedText.inputValue(), '');
  await page.locator('[data-composition] summary').click();
  assert.doesNotMatch(await page.evaluate(() => sessionStorage.getItem('booksite-comparison-position')),
    /Private browser alternative|Synthetic passage/);
  await page.getByText('Share for review', { exact: true }).click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download review copy' }).click()
  ]);
  assert.equal(download.suggestedFilename(), 'booksite-chapter-review.json');
  const review = JSON.parse(await readFile(await download.path(), 'utf8'));
  assert.equal(review.versions[0].body, await leftEditor.inputValue());
  assert.equal(review.versions[1].body, alternativeText);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);

  await page.getByRole('button', { name: 'Open Alternate opening in editor' }).click();
  await page.getByText('Unsaved text from Alternate opening.', { exact: false }).waitFor();
  await checkDraftCopyKeys(page);
  assert.equal(await page.getByLabel('Chapter text').inputValue(), alternativeText);
  assert.equal(await page.getByRole('button', { name: 'Publish chapter', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Save draft', exact: true }).count(), 1);
  await page.getByRole('button', { name: 'Discard unsaved copy' }).click();
  assert.match(await leftEditor.inputValue(), /^Synthetic text/);
  assert.equal(await rightEditor.inputValue(), alternativeText);

  await page.getByRole('button', { name: 'Prefer right' }).click();
  await page.getByText('Preferred version', { exact: true }).waitFor();
  const compareUrl = page.url();
  await page.goto(studio);
  const comparisonViewport = page.viewportSize();
  const binderVersions = page.locator('[data-chapter-versions]');
  const versionSearch = page.getByLabel('Find a draft or chapter');
  for (const width of [320, 1200]) {
    await page.setViewportSize({ width, height: 800 });
    await versionSearch.fill('alternate OPENING');
    assert.match(await binderVersions.locator('summary').innerText(), /Preferred: Alternate opening/);
    assert.ok(await binderVersions.getByRole('link', { name: 'Alternate opening · Preferred' }).isVisible());
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await versionSearch.clear();
    assert.equal(await binderVersions.evaluate(node => node.open), false);
  }
  await versionSearch.fill('alternate opening');
  await binderVersions.getByRole('link', { name: 'Alternate opening · Preferred' }).click();
  assert.equal(await rightEditor.inputValue(), alternativeText);
  assert.match(await leftEditor.inputValue(), /Synthetic text/);
  await page.setViewportSize(comparisonViewport);
  await page.goto(studio);
  const [preferredDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Download preferred versions', exact: true }).click()
  ]);
  assert.equal(preferredDownload.suggestedFilename(), 'booksite-saved-drafts.txt');
  const preferredText = await readFile(await preferredDownload.path(), 'utf8');
  assert.ok(preferredText.includes(alternativeText), 'The manuscript download should include the preferred alternate opening');
  const [currentDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Download saved drafts', exact: true }).click()
  ]);
  const currentText = await readFile(await currentDownload.path(), 'utf8');
  assert.match(currentText, /Synthetic text/);
  assert.doesNotMatch(currentText, /Private browser alternative/);
  assert.doesNotMatch(await (await fetch(origin + chapter)).text(), /Private browser alternative/);
  await page.goto(compareUrl);
  await page.getByRole('button', { name: 'Prefer left' }).click();
  await page.getByRole('button', { name: 'Archive right' }).click();
  const afterArchive = await page.request.get(studio);
  assert.equal(afterArchive.status(), 200);
  assert.doesNotMatch(await afterArchive.text(), /data-chapter-versions/);
  await page.getByText('Archived alternatives (1)').click();
  await page.getByRole('button', { name: 'Restore Alternate opening' }).click();
  assert.equal(await rightEditor.inputValue(), alternativeText);
  const savedSummary = page.getByText('Highlighted differences in saved versions', { exact: true });
  assert.ok((await savedSummary.boundingBox()).y < (await page.getByLabel('New alternative name').boundingBox()).y);
  await page.getByRole('link', { name: 'Edit right · Alternate opening' }).click();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Alternate opening');
  await savedSummary.click();
  const differences = page.locator('.chapter-differences');
  assert.equal(await differences.locator('.difference-left h3').first().innerText(), 'Only on the left · Current saved draft');
  assert.equal(await differences.locator('.difference-right h3').first().innerText(), 'Only on the right · Alternate opening');
  assert.match(await differences.locator('.difference-left').textContent(), /Synthetic text/);
  assert.match(await differences.locator('.difference-right').textContent(), /Private browser alternative/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
  assert.doesNotMatch(await (await fetch(origin + chapter)).text(), /Private browser alternative/);
  await page.getByText('Saved revisions (1)', { exact: true }).click();
  await page.locator('.chapter-alternatives a:has(time)').click();
  assert.match(await page.getByLabel('Saved text').inputValue(), /^Synthetic text/);
  await page.getByRole('button', { name: 'Restore as new revision' }).click();
  assert.match(await rightEditor.inputValue(), /^Synthetic text/);
  await page.getByText('Saved revisions (2)', { exact: true }).click();
  await page.locator('.chapter-alternatives a:has(time)').first().click();
  assert.equal(await page.getByLabel('Saved text').inputValue(), alternativeText);
  await page.getByRole('link', { name: 'Chapter alternatives' }).click();
  await page.getByLabel('New alternative name').fill('Another alternate opening');
  await page.getByLabel('Start from', { exact: true }).selectOption({ label: 'Saved alternative: Alternate opening' });
  await page.getByRole('button', { name: 'Create alternative' }).click();
  assert.equal(await rightEditor.inputValue(), await leftEditor.inputValue());
  await page.locator('.chapter-alternatives section').nth(1).getByText('Read fork base', { exact: true }).click();
  assert.equal(await page.getByLabel('Original text').last().inputValue(), await leftEditor.inputValue());
  await page.locator('select[name="left"]').selectOption({ label: 'Alternate opening' });
  await page.getByRole('button', { name: 'Compare versions' }).click();
  const saveBoth = page.getByRole('button', { name: 'Save both alternatives' });
  async function savePair(button) {
    const [response] = await Promise.all([
      page.waitForResponse(result => result.request().method() === 'POST' &&
        new URL(result.url()).searchParams.get('alternative') === 'save-both'),
      page.waitForEvent('load'),
      button.click()
    ]);
    assert.equal(response.status(), 303);
  }
  await page.setViewportSize({ width: 1200, height: 900 });
  // A transfer is one undoable edit, separate from earlier typing.
  await leftEditor.fill('One.\n\nTwo.');
  await rightEditor.fill('Before. ');
  await rightEditor.press('End');
  await rightEditor.pressSequentially('After.');
  const counts = page.locator('[data-comparison-words]');
  const savePanes = page.locator('[data-alternative-editor]');
  for (const pane of [savePanes.first(), savePanes.last()]) {
    await pane.locator('button[type=submit]').click();
    assert.match(await pane.locator('[data-alternative-save-status]').innerText(), /Save both alternatives/);
    assert.equal(await leftEditor.inputValue(), 'One.\n\nTwo.');
    assert.equal(await rightEditor.inputValue(), 'Before. After.');
  }
  assert.deepEqual(await counts.allTextContents(), ['2 words', '2 words']);
  await rightEditor.evaluate(field => field.setSelectionRange(2, 8));
  await leftEditor.evaluate(field => field.setSelectionRange(0, field.value.length));
  await page.getByRole('button', { name: 'Copy left selection to right' }).click();
  assert.equal(await rightEditor.inputValue(), 'Before. One.\n\nTwo.After.');
  assert.deepEqual(await counts.allTextContents(), ['2 words', '3 words']);
  await page.keyboard.press('Control+z');
  assert.deepEqual(await counts.allTextContents(), ['2 words', '2 words']);
  assert.equal(await rightEditor.inputValue(), 'Before. After.');
  await page.keyboard.press('Control+y');
  assert.equal(await rightEditor.inputValue(), 'Before. One.\n\nTwo.After.');
  assert.deepEqual(await counts.allTextContents(), ['2 words', '3 words']);
  assert.equal(await leftEditor.inputValue(), 'One.\n\nTwo.');
  await leftEditor.fill('Keep the source paragraph.');
  await rightEditor.fill('Before. After.');
  await leftEditor.evaluate(field => field.setSelectionRange(0, 0));
  assert.equal(await page.getByRole('button', { name: 'Copy left selection to right' }).count(), 1);
  await page.getByRole('button', { name: 'Copy left selection to right' }).click();
  assert.equal(await page.locator('[data-copy-status]').textContent(), 'Select text to copy first.');
  const checkSelectionHint = async field => {
    const hint = await page.locator('[data-copy-status]').boundingBox();
    const editor = await field.boundingBox();
    assert.ok(hint.y >= 0 && hint.y + hint.height <= editor.y && editor.y < page.viewportSize().height);
    assert.equal(await field.evaluate(el => el === document.activeElement), true);
  };
  await checkSelectionHint(leftEditor);
  assert.equal(await rightEditor.inputValue(), 'Before. After.');
  await rightEditor.evaluate(field => field.setSelectionRange(8, 8));
  await leftEditor.evaluate(field => field.setSelectionRange(0, 15));
  await page.getByRole('button', { name: 'Copy left selection to right' }).click();
  assert.equal(await rightEditor.inputValue(), 'Before. Keep the sourceAfter.');
  assert.equal(await leftEditor.inputValue(), 'Keep the source paragraph.');
  assert.equal(await rightEditor.evaluate(field => field === document.activeElement), true);
  await page.setViewportSize({ width: 360, height: 900 });
  await leftEditor.evaluate(field => field.setSelectionRange(field.value.length, field.value.length));
  await rightEditor.evaluate(field => field.setSelectionRange(7, 23));
  await page.getByRole('button', { name: 'Copy right selection to left' }).click();
  assert.equal(await leftEditor.inputValue(), 'Keep the source paragraph. Keep the source');
  assert.equal(await rightEditor.inputValue(), 'Before. Keep the sourceAfter.');
  await savePair(saveBoth);
  assert.equal(await leftEditor.inputValue(), 'Keep the source paragraph. Keep the source');
  assert.equal(await rightEditor.inputValue(), 'Before. Keep the sourceAfter.');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
  for (const width of [1200, 360]) {
    await page.setViewportSize({ width, height: 900 });
    const leftText = 'Private paired opening at width ' + width;
    const rightText = 'Private paired ending at width ' + width;
    await leftEditor.fill(leftText);
    await rightEditor.fill(rightText);
    const pane = width === 1200 ? leftEditor : rightEditor;
    if (width === 1200) {
      await page.locator('[data-composition] summary').click();
      const third = page.locator('[data-compose-alternative] textarea');
      await third.fill('Unfinished third version');
      await pane.press('Control+s');
      assert.match(await page.locator('[data-alternative-save-status]').first().innerText(), /combined alternative/);
      assert.equal(await third.inputValue(), 'Unfinished third version');
      await third.press('Control+s');
      assert.match(await page.locator('[data-compose-status]').innerText(), /unsaved edits/);
      await third.fill('');
      const rightName = page.locator('[data-alternative-editor] input[name="name"]').last();
      const previousName = await rightName.inputValue();
      await rightName.fill('   ');
      await saveBoth.click();
      assert.equal(await rightName.evaluate(field => field.validity.customError), true);
      assert.equal(await leftEditor.inputValue(), leftText);
      assert.equal(await rightEditor.inputValue(), rightText);
      await rightName.fill(previousName);
    }
    await Promise.all([page.waitForEvent('load'), pane.press(width === 1200 ? 'Control+s' : 'Meta+s')]);
    await page.reload();
    assert.equal(await leftEditor.inputValue(), leftText);
    assert.equal(await rightEditor.inputValue(), rightText);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  }
  assert.doesNotMatch(await (await fetch(origin + chapter)).text(), /Private paired/);
  const previewText = ['<em>Literal draft text</em>', ...paragraphs].join('\n\n');
  await leftEditor.fill(previewText);
  const readLeft = page.getByRole('button', { name: 'Read left version' });
  const readRight = page.getByRole('button', { name: 'Read right version' });
  assert.equal(await readLeft.count(), 1);
  const reader = page.getByRole('dialog');
  const readerText = reader.locator('[data-comparison-reading-text]');
  const previewUrl = page.url();
  await page.setViewportSize({ width: 1200, height: 900 });
  await readLeft.click();
  assert.equal(await readerText.textContent(), previewText);
  assert.equal(await readerText.locator('em').count(), 0);
  await page.keyboard.press('Escape');
  await reader.waitFor({ state: 'hidden' });
  assert.equal(await readLeft.evaluate(button => document.activeElement === button), true);
  await page.setViewportSize({ width: 360, height: 640 });
  await readLeft.click();
  const bounds = await reader.boundingBox();
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 360 && bounds.y + bounds.height <= 640);
  assert.ok(await readerText.evaluate(text => text.scrollHeight > text.clientHeight));
  await reader.getByRole('button', { name: 'Back to comparison' }).click();
  await readRight.click();
  assert.equal(await readerText.textContent(), await rightEditor.inputValue());
  await reader.getByRole('button', { name: 'Back to comparison' }).click();
  assert.equal(await leftEditor.inputValue(), previewText);
  assert.equal(page.url(), previewUrl);
  assert.doesNotMatch(await (await authorContext.request.get(previewUrl)).text(), /Literal draft text/);
  const previewDifferences = page.getByRole('button', { name: 'Compare current edits' });
  const liveDifferences = page.getByRole('dialog', { name: 'Current paragraph differences' });
  const previewName = page.locator('[data-alternative-editor] input[name="name"]').last();
  const savedName = await previewName.inputValue();
  const workingName = '<em>River</em>' + 'x'.repeat(60);
  await previewName.fill(workingName);
  const previewRequests = [];
  const recordRequest = request => previewRequests.push([request.method(), new URL(request.url()).pathname]);
  await page.route('**/chapter-differences.mjs', route => route.abort(), { times: 1 });
  await previewDifferences.click();
  const failedPreview = page.locator('[data-comparison-error][role="alert"]');
  await failedPreview.getByText('ERROR', { exact: true }).waitFor({ timeout: 3000 });
  assert.equal(await page.getByText(/comparison could not open/i).count(), 1);
  assert.match(await failedPreview.innerText(), /Compare current edits/);
  assert.equal(await page.locator('[data-preview-differences-status]').innerText(), '');
  const previewLog = await page.evaluate(() => JSON.parse(sessionStorage.getItem('booksite-last-comparison-error')));
  assert.deepEqual(Object.keys(previewLog).sort(), ['action', 'id', 'utc']);
  assert.equal(previewLog.action, 'preview');
  assert.ok((await failedPreview.innerText()).includes(previewLog.id));
  const alertBounds = await failedPreview.boundingBox();
  assert.ok(alertBounds.x >= 0 && alertBounds.x + alertBounds.width <= 360 && alertBounds.y >= 0 && alertBounds.y + alertBounds.height <= 900);
  assert.equal(await leftEditor.inputValue(), previewText);
  await failedPreview.getByRole('button', { name: 'Dismiss' }).click();
  assert.ok(await previewDifferences.evaluate(button => document.activeElement === button));
  page.on('request', recordRequest);
  await previewDifferences.press('Enter');
  await liveDifferences.waitFor();
  assert.equal(await failedPreview.count(), 0);
  assert.equal(await liveDifferences.locator('.difference-right h3').first().textContent(), 'Only on the right · ' + workingName);
  assert.equal(await liveDifferences.locator('article').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  assert.equal(await differences.locator('.difference-right h3').first().textContent(), 'Only on the right · ' + savedName);
  assert.match(await liveDifferences.locator('.difference-left').innerText(), /<em>Literal draft text<\/em>/);
  assert.equal(await liveDifferences.locator('em').count(), 0);
  assert.match(await liveDifferences.locator('.difference-right').innerText(), /Private paired ending/);
  const diffBounds = await liveDifferences.boundingBox();
  assert.ok(diffBounds.x >= 0 && diffBounds.x + diffBounds.width <= 360);
  await page.keyboard.press('Escape');
  assert.equal(await previewDifferences.evaluate(button => button === document.activeElement), true);
  page.off('request', recordRequest);
  assert.equal(await previewName.inputValue(), workingName);
  await previewName.fill(savedName);
  assert.deepEqual(previewRequests, [['GET', '/chapter-differences.mjs']]);
  const priorRight = await rightEditor.inputValue();
  // Just over the exact alignment limit (501 squared). Exercise the large-draft path
  // without making native textarea insertion the bulk of this browser test.
  for (const period of [498, 2]) {
    const shared = Array.from({length:498}, (_, i) => 'Echo ' + (i % period));
    const longDraft = tag => [tag + ' start', ...shared, tag + ' end'].join('\n\n');
    await leftEditor.fill(longDraft('Left'));
    await rightEditor.fill(longDraft('Right'));
    await previewDifferences.click();
    await liveDifferences.waitFor();
    assert.equal(await liveDifferences.locator('.chapter-difference').count(), 2);
    assert.doesNotMatch(await liveDifferences.innerText(), /Echo/);
    await page.keyboard.press('Escape');
    assert.equal(await leftEditor.inputValue(), longDraft('Left'));
    assert.equal(await rightEditor.inputValue(), longDraft('Right'));
  }
  await leftEditor.fill(previewText);
  await rightEditor.fill(priorRight);
  assert.equal(await leftEditor.inputValue(), previewText);
  await page.setViewportSize({ width: 360, height: 900 });
  const comparisonUrl = page.url();
  const rightSave = await rightEditor.evaluate(field => field.form.action);
  const rightVersion = await rightEditor.evaluate(field => ({
    id: field.form.elements.id.value,
    revision: field.form.elements.revision.value,
    name: field.form.elements.name.value
  }));
  await leftEditor.fill('Recovered opening from the stale tab.');
  const recoveredEnding = '\nRecovered ending from the stale tab.';
  await rightEditor.fill(recoveredEnding);
  const newer = await authorContext.request.post(rightSave, {
    form: { ...rightVersion, body: 'Newer saved ending from another tab.' },
    headers: { origin }, maxRedirects: 0
  });
  assert.equal(newer.status(), 303);
  const [stalePair] = await Promise.all([
    page.waitForResponse(result => result.request().method() === 'POST' &&
      new URL(result.url()).searchParams.get('alternative') === 'save-both'),
    page.waitForEvent('load'),
    rightEditor.press('Control+s')
  ]);
  assert.equal(stalePair.status(), 409);
  // The newer revision may be shorter than the saved selection.
  const stalePosition = page.locator('[data-storage-error="comparison-read"]');
  if (await stalePosition.isVisible()) {
    assert.match(await stalePosition.innerText(), /restore every saved comparison position/);
    await stalePosition.getByRole('button', { name: 'Dismiss' }).click();
  }
  await rightEditor.press('Control+s');
  assert.match(await page.locator('[data-alternative-save-status]').last().innerText(), /recover/i);
  assert.equal(await rightEditor.inputValue(), 'Newer saved ending from another tab.');
  async function keepRecovery(button) {
    const warning = page.waitForEvent('dialog', { timeout: 3000 });
    const click = button.click();
    const dialog = await warning;
    assert.equal(dialog.type(), 'beforeunload');
    await dialog.dismiss();
    await click;
    assert.equal(await page.getByLabel('Unsaved right text').inputValue(), recoveredEnding);
  }
  await keepRecovery(page.getByRole('button', { name: 'Compare versions' }));
  const recoveryDifference = page.locator('[data-comparison-recovery] details')
    .filter({ hasText: 'Compare unsaved right edit with the latest saved version' });
  await recoveryDifference.locator('summary').click();
  assert.match(await recoveryDifference.locator('.difference-left').innerText(), /Newer saved ending from another tab/);
  assert.match(await recoveryDifference.locator('.difference-right').innerText(), /Recovered ending from the stale tab/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
  await page.setViewportSize({ width: 1200, height: 900 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 1200);
  await page.setViewportSize({ width: 360, height: 900 });
  const recoverRight = page.getByRole('button', { name: 'Load unsaved right edit' });
  assert.equal(await recoverRight.count(), 1);
  await rightEditor.fill('Keep this manual edit.');
  await recoverRight.click();
  assert.equal(await rightEditor.inputValue(), 'Keep this manual edit.');
  await rightEditor.fill('Newer saved ending from another tab.');
  await saveBoth.click();
  assert.match(await page.locator('[data-save-both-alternatives] [role="status"]').innerText(), /recovered edits/);
  const reviewedRight = page.getByRole('checkbox', { name: /reviewed the right edit/ });
  await reviewedRight.check();
  await reviewedRight.uncheck();
  await page.locator('[data-composition] summary').click();
  await page.getByLabel('Combined alternative name').fill('Private merge');
  await page.getByLabel('Combined text', { exact: true }).fill('Work in progress');
  await page.getByRole('button', { name: 'Save combined alternative' }).click();
  assert.match(await page.locator('[data-compose-status]').innerText(), /recovered edits/);
  assert.equal(await page.getByLabel('Unsaved right text').inputValue(), recoveredEnding);
  await page.getByLabel('Combined alternative name').fill('');
  await page.getByLabel('Combined text', { exact: true }).fill('');
  await recoverRight.click();
  assert.equal(await reviewedRight.isChecked(), true);
  await page.getByRole('button', { name: 'Load unsaved left edit' }).click();
  assert.equal(await leftEditor.inputValue(), 'Recovered opening from the stale tab.');
  assert.equal(await rightEditor.inputValue(), recoveredEnding);
  // Loading both edits for review must not silently rearm replacement.
  await page.evaluate(() => {
    window.recoverySubmits = 0;
    document.addEventListener('submit', () => window.recoverySubmits++, true);
  });
  const recoveryPanes = page.locator('[data-alternative-editor]');
  for (const [field, key, pane] of [[leftEditor, 'Control+s', 0], [rightEditor, 'Meta+s', 1],
    [recoveryPanes.last().getByLabel('Right name', { exact: true }), 'Enter', 1]]) {
    await field.press(key);
    assert.equal(await page.evaluate(() => window.recoverySubmits), 0);
    const message = recoveryPanes.nth(pane).locator('[data-alternative-save-status]');
    assert.match(await message.innerText(), /Save both alternatives/);
  }
  const beforeRecoverySave = await authorContext.request.get(comparisonUrl);
  const savedComparison = await beforeRecoverySave.text();
  assert.match(savedComparison, /Newer saved ending from another tab/);
  assert.doesNotMatch(savedComparison, /Recovered (opening|ending) from the stale tab/);
  await savePair(saveBoth);
  assert.equal(await leftEditor.inputValue(), 'Recovered opening from the stale tab.');
  assert.equal(await rightEditor.inputValue(), recoveredEnding);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
  await leftEditor.fill('Private paired opening at width 360');
  await rightEditor.fill('Private paired ending at width 360');
  await savePair(saveBoth);
  const openingSelection = 'Private paired opening';
  const endingSelection = 'Private paired ending';
  await page.setViewportSize({ width: 360, height: 640 });
  await leftEditor.evaluate(field => field.setSelectionRange(0, 0));
  await page.getByRole('button', { name: 'Add left selection' }).click();
  await checkSelectionHint(leftEditor);
  assert.match(await page.locator('[data-copy-status]').innerText(), /Select text to add/);
  assert.equal(await leftEditor.inputValue(), openingSelection + ' at width 360');
  assert.equal(await rightEditor.inputValue(), endingSelection + ' at width 360');
  assert.equal(await page.locator('[data-compose-alternative] textarea').inputValue(), '');
  await page.setViewportSize({ width: 1200, height: 900 });
  await leftEditor.evaluate((field, length) => field.setSelectionRange(0, length), openingSelection.length);
  await page.getByRole('button', { name: 'Add left selection' }).click();
  const combined = page.getByLabel('Combined text', { exact: true });
  assert.equal(await combined.inputValue(), openingSelection);
  assert.equal(await page.locator('[data-copy-status]').textContent(), '');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 1200);
  await page.setViewportSize({ width: 360, height: 900 });
  await rightEditor.evaluate((field, length) => field.setSelectionRange(0, length), endingSelection.length);
  await page.getByRole('button', { name: 'Add right selection' }).click();
  const saveComposition = page.getByRole('button', { name: 'Save combined alternative' });
  await saveComposition.scrollIntoViewIfNeeded();
  const saveTarget = await saveComposition.boundingBox();
  assert.equal(await page.locator('[data-compose-status]').innerText(), 'Selection added.');
  await page.keyboard.press('Control+z');
  assert.equal(await page.locator('[data-compose-status]').innerText(), '');
  assert.deepEqual(await saveComposition.boundingBox(), saveTarget);
  assert.equal(await combined.inputValue(), openingSelection);
  await page.keyboard.press('Control+y');
  assert.equal(await combined.inputValue(), openingSelection + '\n\n' + endingSelection);
  const combinedName = page.getByLabel('Combined alternative name');
  await combinedName.fill('   ');
  await page.getByRole('button', { name: 'Save combined alternative' }).click();
  assert.equal(await combinedName.evaluate(field => field.validity.customError), true);
  assert.equal(await combined.inputValue(), openingSelection + '\n\n' + endingSelection);
  await combinedName.fill('Combined browser draft');
  await combined.press('Meta+s');
  await page.getByRole('heading', { name: 'Combined browser draft', exact: true }).waitFor();
  assert.equal(await rightEditor.inputValue(), openingSelection + '\n\n' + endingSelection);
  assert.equal(await leftEditor.inputValue(), 'Private paired opening at width 360');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);

  await page.getByLabel('Left version').selectOption('draft');
  await page.getByRole('button', { name: 'Compare versions' }).click();
  const revisedBaseline = await leftEditor.inputValue() + '\n\nPrivate baseline edit from comparison.';
  await leftEditor.fill('   ');
  await leftEditor.press('Control+s');
  assert.equal(await leftEditor.evaluate(field => field.validity.customError), true);
  await leftEditor.fill(revisedBaseline);
  await rightEditor.fill('Private alternate edit from the same comparison.');
  await savePair(page.getByRole('button', { name: 'Save draft and alternative' }));
  await page.reload();
  assert.equal(await leftEditor.inputValue(), revisedBaseline);
  assert.equal(await rightEditor.inputValue(), 'Private alternate edit from the same comparison.');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
  const originalComparison = page.url();
  await page.locator('[data-composition] summary').click();
  await combinedName.fill('Three pane result');
  await combined.fill('Third private version');
  const saveAll = page.getByRole('button', { name: 'Save all three' });
  assert.equal(await saveAll.isVisible(), false);
  await leftEditor.fill(revisedBaseline + ' Updated.');
  const partialPosts = [];
  const trackPartial = request => { if (request.method() === 'POST') partialPosts.push(request.url()); };
  page.on('request', trackPartial);
  await page.locator('[data-alternative-editor] button[type="submit"]').first().click();
  assert.match(await page.locator('[data-alternative-save-status]').first().innerText(), /Save all three/);
  await rightEditor.fill('Updated right source.');
  await page.getByRole('button', { name: 'Save draft and alternative' }).click();
  assert.match(await page.locator('[data-save-both-alternatives] [role="status"]').innerText(), /Save all three/);
  await page.getByRole('button', { name: 'Save combined alternative' }).click();
  assert.match(await page.locator('[data-compose-status]').innerText(), /Save all three/);
  page.off('request', trackPartial);
  assert.deepEqual(partialPosts, []);
  assert.equal(await leftEditor.inputValue(), revisedBaseline + ' Updated.');
  assert.equal(await rightEditor.inputValue(), 'Updated right source.');
  assert.equal(await combined.inputValue(), 'Third private version');
  await combinedName.fill('   ');
  await saveAll.click();
  assert.equal(await combinedName.evaluate(field => field.validity.customError), true);
  await combinedName.fill('Three pane result');
  const [triple] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).searchParams.get('alternative') === 'save-all'),
    saveAll.click()
  ]);
  assert.equal(triple.status(), 303);
  await page.getByRole('heading', { name: 'Three pane result', exact: true }).waitFor();
  await page.reload();
  assert.equal(await rightEditor.inputValue(), 'Third private version');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
  await page.goto(originalComparison);
  assert.equal(await leftEditor.inputValue(), revisedBaseline + ' Updated.');
  assert.equal(await rightEditor.inputValue(), 'Updated right source.');
  assert.doesNotMatch(await (await fetch(origin + chapter)).text(),
    /Private baseline edit|Private alternate edit|Third private version|Updated right source/);
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.getByRole('link', { name: 'Chapter editor' }).click();
  await page.getByText('Take the chapter offline', { exact: true }).click();
  await submit('Unpublish chapter', 'unpublish');
  assert.equal(await publicationState.textContent(), 'Private draft');
  assert.equal(await publishedLink.count(), 0);
  assert.equal((await fetch(origin + chapter)).status, 404);
  assert.match(await page.getByLabel('Chapter text').inputValue(), /^Synthetic text/);
  await page.goto('/');
  assert.equal(await page.getByRole('link', { name: /Start reading/ }).getAttribute('href'), '/read/second');
  assert.equal(await resume.count(), 0);
  await page.goto('/chapters');
  assert.equal(await page.getByRole('link', { name: /Continue reading/ }).count(), 0);

  await page.setViewportSize({ width: 320, height: 840 });
  await page.goto('/studio');
  await page.getByRole('link', { name: 'Manage novels' }).click();
  await page.getByRole('link', { name: 'Import manuscript', exact: true }).click();
  await page.getByLabel('New novel slug').fill('browser-import');
  await page.getByLabel('Novel title').fill('Browser import');
  const manuscript = 'Prologue\n\nSynthetic opening.\n\n# Chapter II: Echo\nA separate scene.';
  const manuscriptFile = page.getByLabel('Load manuscript files', { exact: true });
  const manuscriptEditor = page.locator('textarea[name="source"]');
  await manuscriptFile.setInputFiles({
    name: 'too-large.txt', mimeType: 'text/plain', buffer: Buffer.alloc(3 * 1024 * 1024 + 1, 'a')
  });
  await page.getByText('Choose a smaller text file.', { exact: true }).waitFor();
  assert.equal(await manuscriptEditor.inputValue(), '');
  await manuscriptFile.setInputFiles({
    name: 'compiled.md', mimeType: 'text/markdown', buffer: Buffer.from(manuscript)
  });
  await page.getByText('File loaded into the editor.', { exact: false }).waitFor();
  assert.equal(await manuscriptEditor.inputValue(), manuscript);
  await manuscriptFile.setInputFiles({
    name: 'invalid-utf8.txt', mimeType: 'text/plain',
    buffer: Buffer.concat([Buffer.from('# Chapter 3\n\nPrevious editor text '), Buffer.from([0xff])])
  });
  await page.getByText('Choose a UTF-8 text or Markdown file.', { exact: true }).waitFor({ timeout: 3000 });
  assert.equal(await manuscriptEditor.inputValue(), manuscript);
  assert.equal(await manuscriptFile.inputValue(), '');
  const exportedChapter = (name, text) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
  const secondFile = exportedChapter('later.txt', '# Chapter II: Echo\nA separate scene.');
  await manuscriptFile.setInputFiles([secondFile, exportedChapter('same-number.txt', '# Chapter 2\nDifferent edition.')]);
  await page.getByRole('status').filter({ hasText: 'Chapter numbers overlap' }).waitFor();
  assert.equal(await manuscriptEditor.inputValue(), manuscript, 'a rejected selection leaves the previous text in place');
  await manuscriptFile.setInputFiles([secondFile, exportedChapter('opening.txt', 'Prologue\n\nSynthetic opening.')]);
  await page.getByText('2 files loaded in chapter order.', { exact: false }).waitFor();
  assert.equal(await manuscriptEditor.inputValue(), manuscript);
  assert.equal((await fetch(origin + '/novels/browser-import')).status, 404);
  await page.getByRole('button', { name: 'Preview manuscript' }).click();
  await page.getByText('Unpublished draft preview', { exact: true }).waitFor();
  await manuscriptEditor.click();
  const manuscriptPreviewUrl = page.url();
  const warning = page.waitForEvent('dialog', { timeout: 3000 });
  const leavingPreview = page.getByRole('link', { name: 'Manage novels' }).click();
  const dialog = await warning;
  assert.equal(dialog.type(), 'beforeunload');
  await dialog.dismiss();
  await leavingPreview;
  assert.equal(page.url(), manuscriptPreviewUrl);
  assert.equal(await manuscriptEditor.inputValue(), manuscript);
  const chapterPreviewDetails = page.locator('details').filter({ hasText: /Echo · Lines/ });
  await chapterPreviewDetails.locator('summary').click();
  assert.equal(await chapterPreviewDetails.getAttribute('open'), '');
  assert.equal(await chapterPreviewDetails.locator('textarea').inputValue(), 'A separate scene.');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByRole('button', { name: 'Create private drafts' }).click();
  await page.waitForURL('/studio/novels/browser-import');
  await page.getByRole('link', { name: 'Download imported source' }).waitFor();
  assert.equal((await fetch(origin + '/novels/browser-import')).status, 404);
  const draftSearch = page.getByRole('searchbox', { name: 'Find a draft or chapter' });
  const drafts = page.locator('[data-studio-chapter-list]');
  await draftSearch.fill('unknown draft');
  await page.getByText('No matching chapters.', { exact: true }).waitFor();
  assert.equal(await drafts.isVisible(), false);
  await draftSearch.fill(' ＥＣＨＯ ');
  assert.deepEqual(await drafts.locator('li:visible a').allTextContents(), ['Echo']);
  await draftSearch.fill('0');
  assert.deepEqual(await drafts.locator('li:visible a').allTextContents(), ['Prologue']);
  await draftSearch.fill('02');
  await drafts.getByRole('link', { name: 'Echo' }).click();
  await page.waitForURL(/\/studio\/novels\/browser-import\?chapter=chapter-2$/);
  assert.equal(await page.getByLabel('Chapter text').inputValue(), 'A separate scene.');
  assert.equal((await fetch(origin + '/novels/browser-import/read/chapter-2')).status, 404);
  await page.getByRole('link', { name: 'Manage novels' }).click();

  await page.getByLabel('Novel URL slug').fill('another-novel');
  await page.getByLabel('Novel title').fill('Another Novel');
  await page.getByLabel('Synopsis').fill('Synthetic synopsis for the novel shelf.');
  await page.getByRole('button', { name: 'Create novel' }).click();
  await page.waitForURL('/studio/novels/another-novel');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByRole('link', { name: 'Novel settings', exact: true }).click();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.setViewportSize({ width: 1200, height: 900 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByLabel('Novel title').fill('Another Revised Novel');
  await page.getByRole('button', { name: 'Save novel details' }).click();
  await page.getByRole('status').filter({ hasText: 'Novel details saved.' }).waitFor();
  await page.getByRole('link', { name: /Chapter studio/ }).click();
  await page.setViewportSize({ width: 320, height: 840 });
  await page.getByLabel('Chapter number').fill('1');
  await page.getByLabel('Chapter URL slug').fill('second');
  const longChapterTitle = 'W'.repeat(160);
  await page.getByLabel('Title').fill(longChapterTitle);
  await page.getByLabel('Chapter text').fill(prose);
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await page.waitForURL('/studio/novels/another-novel?chapter=second&status=draft');
  await page.goto('/studio/novels/another-novel');
  const resumeNovel = page.getByRole('link', { name: 'Resume ' + longChapterTitle, exact: true });
  assert.equal(await resumeNovel.getAttribute('href'), '/studio/novels/another-novel?chapter=second');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  assert.equal(await resumeDraft.count(), 0);
  await page.goto('/studio');
  assert.equal(await resumeDraft.getAttribute('href'), studio);
  assert.equal(await resumeNovel.count(), 0);
  await page.goto('/studio/novels/another-novel');
  await resumeNovel.click();
  await page.waitForURL('/studio/novels/another-novel?chapter=second');
  assert.equal(await page.getByLabel('Title').inputValue(), longChapterTitle);
  await page.getByLabel('Title').fill('Another Novel opening');
  await page.getByRole('button', { name: 'Publish chapter', exact: true }).click();
  await page.waitForURL('/studio/novels/another-novel?chapter=second&status=publish');
  await publishedLink.click();
  await page.waitForURL('/novels/another-novel/read/second');
  assert.equal(await page.evaluate(() => localStorage.getItem('sdh-last-chapter')), 'another-novel/second');
  await page.getByRole('navigation', { name: 'Chapter navigation' }).getByRole('link', { name: 'Chapter index' }).click();
  assert.equal(await page.getByRole('link', { name: 'Continue reading Another Novel opening' }).getAttribute('href'),
    '/novels/another-novel/read/second');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.getByRole('link', { name: 'All novels' }).click();
  assert.equal(await page.getByRole('heading', { name: 'Novels' }).count(), 1);
  assert.equal(await page.getByRole('link', { name: 'Another Revised Novel', exact: true }).getAttribute('href'), '/novels/another-novel');
  await page.goto('/studio/novels');
  await page.getByRole('link', { name: 'Compare editions' }).click();
  await page.getByLabel('Left edition').selectOption('.original');
  await page.getByLabel('Right edition').selectOption('another-novel');
  await page.getByRole('button', { name: 'Open editions' }).click();
  await page.locator('input[name="leftChapter"][value="sample"]').check();
  await page.locator('input[name="rightChapter"][value="second"]').check();
  await page.getByRole('button', { name: 'Compare selected chapters' }).click();
  assert.equal(await page.getByLabel('Saved text').count(), 2);
  assert.match(await page.getByLabel('Saved text').first().inputValue(), /Synthetic text/);
  assert.equal(await page.getByLabel('Saved text').last().inputValue(), prose);
  await page.setViewportSize({ width: 320, height: 840 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  const [editionReview] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download selected chapters for review' }).click()
  ]);
  assert.equal(editionReview.suggestedFilename(), 'booksite-edition-review.json');
  const editionPacket = JSON.parse(await readFile(await editionReview.path(), 'utf8'));
  assert.equal(editionPacket.schema, 'heaven-booksite/edition-review/v1');
  assert.deepEqual(editionPacket.editions.map(({ side, chapters }) => [side, chapters.map(chapter => chapter.body)]),
    [['left', [await page.getByLabel('Saved text').first().inputValue()]], ['right', [prose]]]);
  const [readableReview] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download readable review copy' }).click()
  ]);
  assert.equal(readableReview.suggestedFilename(), 'booksite-edition-review.txt');
  const reviewPath = join(directory, 'edition-review.txt');
  await readableReview.saveAs(reviewPath);
  const reviewer = await browser.newContext({ offline: true });
  try {
    const received = await reviewer.newPage();
    const networkRequests = [];
    received.on('request', request => {
      if (/^https?:/.test(request.url())) networkRequests.push(request.url());
    });
    await received.goto(pathToFileURL(reviewPath).href);
    const readingCopy = await received.locator('body').textContent();
    assert.match(readingCopy, /Left edition[\s\S]*Right edition/);
    assert.ok(editionPacket.editions.every(side => side.chapters.every(chapter =>
      readingCopy.includes(chapter.body) && readingCopy.includes(chapter.revision))));
    assert.deepEqual(networkRequests, []);
  } finally {
    await reviewer.close();
  }
  await page.getByLabel('Correspondence name').fill('Opening comparison');
  await page.getByRole('button', { name: 'Save correspondence' }).click();
  await page.getByRole('link', { name: 'Opening comparison' }).waitFor();
  await page.reload();
  await page.getByText('This correspondence matches the saved chapter revisions.').waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  await page.goto('/studio');
  await page.getByRole('link', { name: 'Worldbuilding' }).click();
  await page.getByLabel('Note title').fill('River crossing');
  await page.getByLabel('Statement').fill('The river can be crossed at noon.');
  await page.getByRole('button', { name: 'Save note' }).click();
  await page.getByText('Worldbuilding note saved.').waitFor();
  await page.goto('/studio/novels');
  await page.getByLabel('Novel URL slug').fill('browser-edition');
  await page.getByLabel('Novel title').fill('Browser edition');
  await page.getByLabel('Start from').selectOption('.original');
  await page.getByRole('button', { name: 'Create novel' }).click();
  await page.waitForURL('/studio/novels/browser-edition');
  await page.getByRole('link', { name: 'Synthetic Chapter', exact: true }).click();
  await page.getByRole('link', { name: 'Preview edition base' }).click();
  await page.getByText('Private edition base', { exact: false }).waitFor();
  assert.match(await page.locator('.prose').textContent(), /Synthetic text/);
  assert.equal((await fetch(origin + '/novels/browser-edition')).status, 404);
  await page.getByRole('link', { name: 'Return to editor' }).click();
  await page.getByRole('link', { name: 'Worldbuilding' }).click();
  await page.getByRole('link', { name: 'River crossing' }).click();
  await page.getByText('This note is inherited from the fork base.').waitFor();
  await page.getByLabel('Statement').fill('The river can be crossed after dark.');
  await page.getByRole('button', { name: 'Save note' }).click();
  await page.getByText('Read the inherited note').click();
  await page.getByText('The river can be crossed at noon.', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto('/chapters');
  assert.equal(await page.getByRole('link', { name: /Continue reading/ }).count(), 0);
  await page.goto('/studio/profile');
  const relatedNovel = page.getByLabel('Related novel (optional)');
  await relatedNovel.waitFor();
  await page.setViewportSize({ width: 320, height: 840 });
  await relatedNovel.selectOption('/novels/another-novel');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByLabel('Caption').fill('A synthetic gallery post');
  await page.getByLabel('Image description').fill('Small red test tile');
  const tile = await sharp({ create: { width: 48, height: 36, channels: 3, background: '#873d33' } }).png().toBuffer();
  await page.getByLabel('Photo or artwork').setInputFiles({ name: 'tile.png', mimeType: 'image/png', buffer: tile });
  await page.getByRole('button', { name: 'Publish post' }).click();
  await page.waitForURL('/studio/profile?status=post');
  await page.goto('/profile');
  await page.getByRole('link', { name: 'Photos', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.waitForURL('/profile?view=photos');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.equal(await page.getByRole('link', { name: 'Photos', exact: true }).getAttribute('aria-current'), 'page');
  await page.setViewportSize({ width: 1200, height: 900 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByRole('link', { name: 'A synthetic gallery post' }).click();
  const ownerPost = new URL(page.url()).pathname;
  assert.equal(await page.getByRole('link', { name: 'Another Revised Novel', exact: true }).getAttribute('href'),
    '/novels/another-novel');
  await page.getByRole('img', { name: 'Small red test tile' }).evaluate(image => image.decode());
  assert.equal(await page.getByRole('img').evaluate(image => image.naturalWidth), 48);
  await page.setViewportSize({ width: 1200, height: 900 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await page.goto('/studio/novels/another-novel/settings');
  await page.getByLabel('Cover artwork (optional)').selectOption(ownerPost.split('/').at(-1));
  await page.getByRole('button', { name: 'Save novel details' }).click();
  await page.getByRole('status').filter({ hasText: 'Novel details saved.' }).waitFor();
  await page.goto('/novels/another-novel');
  const cover = page.getByRole('img', { name: 'Small red test tile' });
  await cover.evaluate(image => image.decode());
  assert.equal(await cover.getAttribute('src'), ownerPost + '/image.webp');
  for (const width of [1200, 320]) {
    await page.setViewportSize({ width, height: 840 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await page.setViewportSize({ width: 1200, height: 900 });

  await page.goto('/studio/profile');
  await page.getByLabel('Cover artwork (optional)').selectOption(ownerPost.split('/').at(-1));
  await page.getByLabel('Caption').fill('Unfinished alongside the cover');
  await page.getByRole('button', { name: 'Save front-page cover' }).click();
  await page.getByRole('status').filter({ hasText: 'Shattered Dao Heart cover saved.' }).waitFor();
  assert.equal(await page.getByLabel('Caption').inputValue(), 'Unfinished alongside the cover');
  await page.getByLabel('Caption').fill('');
  assert.equal(await page.evaluate(() =>
    window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), true);
  await page.goto('/');
  const frontCover = page.getByRole('img', { name: 'Small red test tile' });
  await frontCover.evaluate(image => image.decode());
  assert.equal(await frontCover.getAttribute('src'), ownerPost + '/image.webp');
  for (const width of [1200, 320]) {
    await page.setViewportSize({ width, height: 840 });
    assert.ok(await frontCover.isVisible());
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await page.setViewportSize({ width: 1200, height: 900 });

  await page.goto('/studio/accounts');
  await page.getByLabel('Account handle').fill('test-reader');
  await page.getByLabel('Display name').fill('Synthetic Reader');
  await page.getByRole('button', { name: 'Create account' }).click();
  const accessKey = await page.locator('code').textContent();
  assert.match(accessKey, /^[a-zA-Z0-9_-]{32}$/);
  const member = await browser.newPage({ baseURL: origin, viewport: { width: 320, height: 840 } });
  await member.goto('/account');
  await member.getByLabel('Account handle').fill('test-reader');
  await member.getByLabel('Access key').fill(accessKey);
  await member.getByRole('button', { name: 'Sign in' }).click();
  await member.getByRole('link', { name: 'Edit profile and posts' }).click();
  await member.getByLabel('Caption').fill('A member’s synthetic photo');
  await member.getByLabel('Image description').fill('Member test tile');
  await member.getByLabel('Photo or artwork').setInputFiles({ name: 'tile.png', mimeType: 'image/png', buffer: tile });
  await member.getByRole('button', { name: 'Publish post' }).click();
  await member.waitForURL('/account/profile?status=post');
  await member.goto('/people/test-reader');
  await member.getByRole('link', { name: 'Photos', exact: true }).click();
  await member.waitForURL('/people/test-reader?view=photos');
  assert.ok(await member.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await member.getByRole('link', { name: 'A member’s synthetic photo' }).click();
  await member.getByRole('img', { name: 'Member test tile' }).evaluate(image => image.decode());
  const memberPost = new URL(member.url()).pathname;
  await member.getByLabel('Comment', { exact: true }).fill('A browser comment from an invited reader.');
  await member.getByRole('button', { name: 'Post comment' }).click();
  await member.getByText('A browser comment from an invited reader.', { exact: true }).waitFor();
  const forbiddenEdit = await member.goto('/account/profile/posts/' + ownerPost.split('/').at(-1));
  assert.equal(forbiddenEdit.status(), 404);
  await member.goto('/account/profile');
  await member.getByRole('link', { name: 'Edit post', exact: true }).click();
  assert.ok(await member.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await member.setViewportSize({ width: 1200, height: 900 });
  assert.ok(await member.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await member.setViewportSize({ width: 320, height: 840 });
  await member.getByLabel('Caption').fill('The corrected member caption');
  await member.getByLabel('Image description').fill('Corrected member test tile');
  await member.getByRole('button', { name: 'Save post' }).click();
  await member.getByRole('status').filter({ hasText: 'Post saved.' }).waitFor();
  await member.goto(memberPost);
  await member.getByText('The corrected member caption', { exact: true }).waitFor();
  await member.getByRole('img', { name: 'Corrected member test tile' }).evaluate(image => image.decode());
  await member.getByText('A browser comment from an invited reader.', { exact: true }).waitFor();
  await member.getByRole('button', { name: 'Close comments' }).click();
  await member.getByText('Comments are closed.', { exact: true }).waitFor();
  assert.equal(await member.getByRole('button', { name: 'Post comment' }).count(), 0);
  assert.equal(await member.getByText('A browser comment from an invited reader.', { exact: true }).count(), 1);
  await member.getByRole('button', { name: 'Reopen comments' }).click();
  await member.getByRole('button', { name: 'Post comment' }).waitFor();
  for (let index = 0; index < 31; index++) {
    const response = await member.request.post(memberPost, {
      form: { intent: 'comment', body: 'Browser pagination sample ' + index },
      headers: { origin }, maxRedirects: 0
    });
    assert.equal(response.status(), 303);
  }
  await member.reload();
  await member.getByRole('link', { name: 'Older comments' }).click();
  const olderDiscussion = member.url();
  await member.getByRole('link', { name: 'Newest comments' }).waitFor();
  assert.ok(await member.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await member.setViewportSize({ width: 1200, height: 900 });
  assert.ok(await member.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const firstComment = member.getByRole('listitem').filter({ hasText: 'A browser comment from an invited reader.' });
  await firstComment.getByRole('button', { name: 'Remove comment' }).click();
  await firstComment.waitFor({ state: 'detached' });
  assert.equal(member.url(), olderDiscussion);
  await member.getByRole('link', { name: 'Newest comments' }).click();
  await member.waitForURL(memberPost + '#discussion');
  await member.goto('/account');
  await member.getByRole('link', { name: 'Manage novels' }).click();
  await member.getByLabel('Novel URL slug').fill('member-story');
  await member.getByLabel('Novel title').fill('Synthetic Member Novel');
  await member.getByRole('button', { name: 'Create novel' }).click();
  await member.waitForURL('/account/novels/member-story');
  await member.getByLabel('Chapter number').fill('1');
  await member.getByLabel('Chapter URL slug').fill('second');
  await member.getByLabel('Title').fill('Member’s Opening');
  await member.getByLabel('Chapter text').fill('Synthetic member novel prose.');
  await member.getByRole('button', { name: 'Publish chapter', exact: true }).click();
  await member.waitForURL('/account/novels/member-story?chapter=second&status=publish');
  await member.getByRole('link', { name: 'View published chapter' }).click();
  await member.waitForURL('/novels/member-story/read/second');
  await member.getByRole('heading', { name: 'Member’s Opening' }).waitFor();
  const postSettings = '/account/profile/posts/' + memberPost.split('/').at(-1);
  await member.goto(postSettings);
  await member.getByLabel('Related novel (optional)').selectOption('/novels/member-story');
  const postRevision = await member.locator('input[name="revision"]').inputValue();
  const savedPost = await member.request.post(postSettings, {
    form: { revision: postRevision, body: 'The corrected member caption', alt: 'Corrected member test tile' },
    headers: { origin }, maxRedirects: 0
  });
  assert.equal(savedPost.status(), 303);
  await member.getByRole('button', { name: 'Save post' }).click();
  const submittedNovel = member.getByRole('link', { name: 'Synthetic Member Novel', exact: true });
  await submittedNovel.waitFor();
  assert.equal(await submittedNovel.getAttribute('href'), '/novels/member-story');
  assert.equal(await member.getByRole('button', { name: 'Save post' }).count(), 0);
  assert.ok(await member.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await member.setViewportSize({ width: 1200, height: 900 });
  assert.ok(await member.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await member.setViewportSize({ width: 320, height: 840 });
  const settingsPath = '/account/novels/member-story/settings';
  await member.goto(settingsPath);
  await member.getByLabel('Cover artwork (optional)').selectOption(memberPost.split('/').at(-1));
  const staleRevision = await member.locator('input[name="revision"]').inputValue();
  const concurrentEdit = await member.request.post(settingsPath, {
    form: { revision: staleRevision, title: 'Synthetic Member Novel', synopsis: 'A newer saved synopsis.' },
    headers: { origin }, maxRedirects: 0
  });
  assert.equal(concurrentEdit.status(), 303);
  await member.getByRole('button', { name: 'Save novel details' }).click();
  const savedArtwork = member.getByRole('link', { name: 'Corrected member test tile' });
  await savedArtwork.waitFor();
  assert.equal(await savedArtwork.getAttribute('href'), memberPost);
  assert.equal(await member.getByRole('button', { name: 'Save novel details' }).count(), 0);
  assert.ok(await member.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await member.setViewportSize({ width: 1200, height: 900 });
  assert.ok(await member.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await member.goto('/people/test-reader');
  await member.getByRole('link', { name: 'Synthetic Member Novel' }).click();
  assert.equal(await member.getByRole('link', { name: 'Synthetic Reader' }).getAttribute('href'), '/people/test-reader');
  await page.setViewportSize({ width: 320, height: 840 });
  await page.goto('/studio/accounts');
  await page.getByLabel('Member handle').fill('test-reader');
  await page.getByRole('button', { name: 'Suspend account' }).click();
  await page.getByRole('status').filter({ hasText: 'Account suspended.' }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.equal((await member.goto('/people/test-reader')).status(), 404);
  await page.getByLabel('Member handle').fill('test-reader');
  await page.getByRole('button', { name: 'Restore account' }).click();
  await page.getByRole('status').filter({ hasText: 'Account restored.' }).waitFor();
  assert.equal((await member.goto('/people/test-reader')).status(), 200);
  await member.goto('/account');
  await member.getByRole('button', { name: 'Sign in' }).waitFor();
  await member.close();
});

test('authored cover and chapter layouts stay distinct and usable on narrow screens', { timeout: 15000 }, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const sheet = execFileSync(process.execPath, ['review-cover.mjs'], { encoding: 'utf8' });
  await page.setViewportSize({ width: 320, height: 840 });
  await page.setContent(sheet);
  const phone = page.locator('iframe[title="folio on phone"]');
  const desktopPreview = page.locator('iframe[title="folio on desktop"]');
  const phoneBox = await phone.boundingBox();
  const desktopBox = await desktopPreview.boundingBox();
  assert.ok(phoneBox.x >= 0 && phoneBox.x + phoneBox.width <= 320, 'Phone preview is visible without horizontal scrolling');
  assert.ok(desktopBox.y >= phoneBox.y + phoneBox.height, 'Desktop preview follows the phone preview on narrow screens');
  assert.equal(await phone.contentFrame().locator('html').evaluate(() => innerWidth), 320);
  assert.equal(await desktopPreview.contentFrame().locator('html').evaluate(() => innerWidth), 1120);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.setContent(sheet);
  assert.equal((await phone.boundingBox()).y, (await desktopPreview.boundingBox()).y);
  for (const width of ['desktop', 'phone']) {
    for (const cover of ['folio', 'scroll', 'colophon']) {
      const frame = page.frameLocator(`iframe[title="${cover} on ${width}"]`);
      const link = frame.getByRole('link', { name: 'Start reading' });
      assert.equal(await link.getAttribute('href'), '/read/preview');
      const layout = await frame.locator('.hero').evaluate(hero => {
        const text = hero.querySelector('.hero-text');
        const title = text.querySelector('h1').getBoundingClientRect();
        const split = getComputedStyle(text).display === 'contents';
        const copy = split ? hero.getBoundingClientRect() : text.getBoundingClientRect();
        const art = hero.querySelector('.art').getBoundingClientRect();
        const paper = hero.querySelector('.paper').getBoundingClientRect();
        const well = hero.querySelector('.art-well').getBoundingClientRect();
        const seal = hero.querySelector('.cover-seal').getBoundingClientRect();
        const start = hero.querySelector('.primary').getBoundingClientRect();
        return {
          fits: document.documentElement.scrollWidth <= innerWidth && start.right <= copy.right + 1 &&
            start.bottom <= innerHeight && copy.height > 0 && paper.height > 0 && paper.right <= art.right + 1,
          artworkRoom: well.width > paper.width / 2 && well.height > paper.height / 2,
          sealFits: seal.width > 0 && seal.left >= well.left - 1 && seal.right <= well.right + 1 &&
            seal.top >= well.top - 1 && seal.bottom <= well.bottom + 1,
          sealEdge: seal.top <= well.top + 1 ? 'upper left' :
            Math.abs((seal.left + seal.right) / 2 - (well.left + well.right) / 2) <= 1 ? 'lower center' : 'lower right',
          compact: art.right <= title.left && paper.height <= 260 && (!split || start.top >= art.bottom),
          arrangement: art.top >= copy.bottom ? 'below' : art.left >= copy.right ? 'right' : 'left',
          landscape: paper.width > paper.height
        };
      });
      assert.ok(layout.fits, `${cover} must fit and show its start link on ${width}`);
      assert.ok(layout.artworkRoom && layout.sealFits, `${cover} must reserve space for artwork on ${width}`);
      assert.equal(layout.sealEdge, { folio: 'lower right', scroll: 'lower center', colophon: 'upper left' }[cover]);
      const recent = frame.locator('.recent a[href="/read/preview"]');
      assert.match(await recent.innerText(), /Synthetic chapter for layout review/);
      assert.equal(await recent.locator('.folio-mark').getAttribute('data-opening'), 'inscription');
      if (cover === 'folio') assert.ok(layout.compact, 'Cover must stay left of the title and clear the reading control');
      assert.equal(layout.arrangement, {
        folio: 'left',
        scroll: 'below',
        colophon: width === 'phone' ? 'right' : 'left'
      }[cover]);
      if (cover === 'scroll' || width === 'phone') assert.equal(layout.landscape, cover === 'scroll');
    }
  }
  const desktop = new Set();
  const shapes = new Set();
  for (const opening of ['margin', 'inscription', 'register']) {
    for (const width of ['desktop', 'phone']) {
      const frame = page.frameLocator(`iframe[title="${opening} on ${width}"]`);
      const layout = await frame.locator('.chapter-opening').evaluate(header => {
        const box = header.getBoundingClientRect();
        const title = header.querySelector('h1').getBoundingClientRect();
        const label = header.querySelector('.edition').getBoundingClientRect();
        return {
          fits: document.documentElement.scrollWidth <= innerWidth && title.right <= box.right + 1,
          signature: [title.x - box.x, title.y - box.y, label.x - box.x].map(Math.round).join(',')
        };
      });
      assert.ok(layout.fits, `${opening} must fit on ${width}`);
      assert.equal(await frame.locator('.chapter-illustration .folio-mark').getAttribute('data-opening'), opening);
      const shape = await dividerShape(divider(frame));
      assert.deepEqual(shape.slice(0, 2), {
        margin: ['none', '2px'], inscription: ['solid', '1px'], register: ['double', '3px']
      }[opening]);
      await page.emulateMedia({ forcedColors: 'active' });
      assert.deepEqual(await dividerShape(divider(frame)), shape);
      const scenes = frame.locator('.scene-index');
      await scenes.locator('summary').click();
      assert.equal(await scenes.getByRole('link', {name: 'Scene 2'}).locator('.folio-mark').getAttribute('data-opening'), opening);
      assert.ok(await scenes.evaluate(node => document.documentElement.scrollWidth <= innerWidth));
      await page.emulateMedia({ forcedColors: 'none' });
      if (width === 'desktop') shapes.add(shape.join(','));
      if (width === 'desktop') desktop.add(layout.signature);
    }
  }
  assert.equal(desktop.size, 3);
  assert.equal(shapes.size, 3);
  for (const width of ['desktop', 'phone']) {
    const frame = page.frameLocator(`iframe[title="Chapter index on ${width}"]`);
    const marks = await frame.locator('[data-chapter-index] .folio-mark').evaluateAll(nodes =>
      nodes.map(node => node.dataset.opening));
    assert.deepEqual(new Set(marks), new Set(['margin', 'inscription', 'register']));
  }
});

test('design review pins each palette and preserves legibility across all variants', { timeout: 15000 }, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  for (const [palette, scheme, device] of [['paper', 'light', 'dark'], ['ink', 'dark', 'light']]) {
    await page.emulateMedia({ colorScheme: device });
    await page.setContent(execFileSync(process.execPath, ['review-cover.mjs', palette], { encoding: 'utf8' }));
    const frames = await page.locator('iframe').all();
    assert.equal(frames.length, 14);
    await Promise.all(frames.map(async frame => {
      const colors = await frame.contentFrame().locator('main').evaluate(async main => {
        const faces = await document.fonts.load('400 24px Newsreader');
        const luminance = color => {
          const channels = color.match(/[0-9.]+/g).map(channel => Number(channel) / 255);
          const linear = channels.map(channel => channel <= 0.04045
            ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
          return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
        };
        const background = node => {
          for (let element = node; element; element = element.parentElement) {
            const color = getComputedStyle(element).backgroundColor;
            if (color !== 'rgba(0, 0, 0, 0)') return color;
          }
        };
        const contrasts = Array.from(main.querySelectorAll('h1, .edition, .prose p'), node => {
          const text = luminance(getComputedStyle(node).color);
          const surface = luminance(background(node));
          return (Math.max(text, surface) + 0.05) / (Math.min(text, surface) + 0.05);
        });
        return {
          scheme: getComputedStyle(document.documentElement).colorScheme,
          bundledFont: getComputedStyle(main.querySelector('h1')).fontFamily.startsWith('Newsreader,') &&
            faces.some(face => face.family === 'Newsreader' && face.status === 'loaded'),
          minimum: Math.min(...contrasts),
          textCount: contrasts.length
        };
      });
      const title = await frame.getAttribute('title');
      assert.equal(colors.scheme, scheme, title);
      assert.ok(colors.bundledFont, `${title} must load the bundled font offline`);
      assert.ok(colors.textCount > 0 && colors.minimum >= 4.5, `${title} in ${palette}: ${colors.minimum}`);
    }));
  }
});
test('download verification alerts are private, recoverable and scoped to the current file', async t => {
  const {page} = await openChapterStudio(t);
  for (const width of [1200, 360]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/install');
    const input = page.locator('#preview-zip');
    const panel = page.locator('[data-install-error][role=alert]');
    const sample = { name: 'private-example.zip', mimeType: 'application/zip', buffer: Buffer.from('abc') };
    const check = async stage => {
      await input.setInputFiles(sample);
      await panel.waitFor({timeout: 2000});
      const log = await page.evaluate(() => JSON.parse(sessionStorage.getItem('booksite-last-install-error')));
      assert.equal(log.action, 'verify-preview');
      assert.equal(log.stage, stage);
      assert.ok((await panel.textContent()).includes(log.id));
      assert.doesNotMatch(JSON.stringify(log), /private-example|\.zip/);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    };
    await check('size');
    await panel.getByRole('button').press('Enter');
    assert.ok(await input.evaluate(el => el === document.activeElement));
    await input.evaluate(el => { el.dataset.archiveBytes = '3'; });
    await check('digest');
    await page.evaluate(() => {
      const read = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = function () {
        File.prototype.arrayBuffer = read;
        throw new DOMException(this.name, 'NotReadableError');
      };
    });
    await check('read');
    await page.evaluate(() => {
      const digest = crypto.subtle.digest;
      crypto.subtle.digest = function () {
        crypto.subtle.digest = digest;
        throw new TypeError('private-example');
      };
    });
    await check('hash');
    await page.evaluate(() => {
      const read = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = function () {
        File.prototype.arrayBuffer = read;
        return new Promise((_, reject) => { window.failPreviousRead = reject; });
      };
    });
    await input.setInputFiles(sample);
    await page.getByText('Checking ZIP…').waitFor();
    await page.locator('#preview-digest').evaluate(el => {
      el.textContent = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    });
    await input.setInputFiles(sample);
    await page.getByText(/ZIP verified/i).waitFor();
    await page.evaluate(() => window.failPreviousRead(new Error('private-example')));
    assert.match(await page.locator('#preview-result').textContent(), /ZIP verified/);
    assert.equal(await panel.count(), 0);
  }
});

test('browser install failures have a recovery path while dismissal stays quiet', async t => {
  const {page} = await openChapterStudio(t);
  await page.goto('/install');
  const errors = [];
  page.on('console', item => {
    if (item.text().startsWith('Booksite install ')) errors.push(JSON.parse(item.text().slice(17)));
  });
  const prompt = async fail => {
    await page.evaluate(fail => {
      const event = new Event('beforeinstallprompt', { cancelable: true });
      event.prompt = async () => {
        if (fail) throw new TypeError('private-example');
        return { outcome: 'dismissed' };
      };
      window.dispatchEvent(event);
    }, fail);
    await page.locator('[data-install-app]').press('Enter');
  };
  await prompt(false);
  const alert = page.locator('[data-install-error][role=alert]');
  assert.equal(await alert.count(), 0);
  assert.equal(errors.length, 0);
  await page.evaluate(() => { Storage.prototype.setItem = () => {}; });
  await prompt(true);
  await alert.waitFor({ timeout: 3000 });
  const message = await alert.innerText();
  assert.match(message, /ERROR.*browser menu/s);
  assert.equal(errors.length, 1);
  assert.ok(message.includes(errors[0].id));
  assert.equal(errors[0].logFailure, 'readback');
  assert.equal(errors[0].postcondition, 'unconfirmed');
  assert.deepEqual(errors[0].causes, ['TypeError']);
  assert.match(errors[0].build, /^[a-f0-9]{16}$/);
  assert.doesNotMatch(JSON.stringify(errors), /private-example|127\.0\.0\.1/);
  assert.equal(await alert.getByRole('button').evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('Escape');
  assert.equal(await alert.count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Install from your browser');
  await prompt(false);
  assert.equal(errors.length, 1);
  assert.equal(await alert.count(), 0);
});

test('silent position loss is reported, rearmed after recovery and private on reload', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const width of [360, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 760 } });
    const script = await readFile(new URL('../site.js', import.meta.url), 'utf8');
    const errors = [];
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    await page.route('http://localhost/**', route => route.request().url().endsWith('/site.js')
      ? route.fulfill({ contentType: 'application/javascript', body: script })
      : route.fulfill({ contentType: 'text/html', body: `
        <main data-reader data-chapter="private-book/secret">
          <select data-text-size><option>regular</option><option>large</option></select>
          <div class="prose"><p id="first" data-passage="private">excerpt</p></div>
        </main><script src="/site.js"></script>` }));
    await page.addInitScript(() => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (window.drop && this === localStorage) return;
        set.call(this, key, value);
      };
      window.drop = !sessionStorage.getItem('restored');
    });
    await page.goto('http://localhost/read#first');
    const alert = page.locator('[data-storage-error]');
    assert.equal(await alert.count(), 1);
    assert.equal(errors.length, 1);
    const first = await page.evaluate(() => JSON.parse(sessionStorage.getItem('booksite-last-storage-error')));
    assert.ok((await alert.innerText()).includes(first.id));
    assert.equal(first.cause, 'readback');
    assert.equal(first.logFailure, undefined);
    assert.doesNotMatch(errors.join(' '), /private|secret|excerpt/);
    await page.keyboard.press('Escape');
    assert.equal(await alert.count(), 0);
    await page.evaluate(() => {
      window.drop = false;
      sessionStorage.setItem('restored', '1');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    assert.match(await page.evaluate(() => localStorage.getItem('sdh-reading-position')), /#first#/);
    await page.locator('select').selectOption('large');
    await page.evaluate(() => { window.drop = true; });
    await page.locator('select').selectOption('regular');
    assert.equal(await alert.count(), 1);
    assert.ok(!(await alert.innerText()).includes(first.id));
    await page.reload();
    assert.equal(await page.locator('select').inputValue(), 'large');
    assert.equal(await alert.count(), 0);
    await page.close();
  }
});

test('fresh local library offers registration, sign-out and return after restart', { timeout: 60000 }, async t => {
  const { startLocal } = await import('../local-app/local.mjs');
  const root = await mkdtemp(join(tmpdir(), 'booksite-registration-'));
  const key = randomBytes(32).toString('hex');
  let site = await startLocal(root, key);
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await new Promise(resolve => site.server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const password = randomBytes(18).toString('hex') + '!';
  for (const [width, colorScheme] of [[360, 'light'], [1280, 'dark'], [360, 'dark'], [1280, 'light']]) {
    const page = await browser.newPage({ viewport: { width, height: 750 }, colorScheme,
      extraHTTPHeaders: { 'x-booksite-device': key } });
    page.setDefaultTimeout(5000);
    await page.goto(site.origin + '/local');
    await page.getByRole('link', { name: 'Account', exact: true }).click();
    await page.getByRole('link', { name: 'Create account' }).press('Enter');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const name = 'Writer-' + width + colorScheme;
    await page.getByLabel('Username').fill(name);
    await page.getByLabel('Password (').fill(password);
    await page.getByLabel('Confirm password').fill(password);
    await page.getByRole('button', { name: 'Create account' }).click();
    await page.getByText('Signed in as', { exact: false }).waitFor();
    await page.getByRole('link', { name: 'Manage novels' }).click();
    assert.equal(new URL(page.url()).pathname, '/account/novels');
    await page.goto(site.origin + '/account');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('button', { name: 'Sign in' }).waitFor();
    await new Promise(resolve => site.server.close(resolve));
    site = await startLocal(root, key);
    await page.goto(site.origin + '/account');
    await page.getByLabel('Username').fill(name.toUpperCase());
    await page.getByLabel('Password or access key').fill(password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('link', { name, exact: true }).waitFor();
    // A member's private chapters are separate from the device owner's shelf.
    await page.goto(site.origin + '/local');
    await page.getByRole('link', { name: 'Account drafts' }).press('Enter');
    assert.equal(new URL(page.url()).pathname, '/account/novels');
    await page.getByLabel('Novel URL slug').fill(name.toLowerCase());
    await page.getByLabel('Novel title').fill('Private sunrise');
    await page.getByRole('button', { name: 'Create novel' }).click();
    await page.getByLabel('Chapter URL slug').fill('first');
    await page.getByLabel('Chapter number').fill('1');
    await page.getByLabel('Title', { exact: true }).fill('Daybreak');
    await page.getByLabel('Chapter text').fill('Morning light ' + name);
    await page.getByLabel('Reserve space for a chapter illustration').check();
    await page.getByRole('button', { name: 'Save draft', exact: true }).click();
    await page.waitForURL(/chapter=first/);
    const draft = new URL(page.url());
    await page.context().clearCookies();
    await new Promise(resolve => site.server.close(resolve));
    site = await startLocal(root, key);
    await page.goto(site.origin + '/local');
    const denied = await page.request.get(site.origin + draft.pathname + draft.search);
    assert.equal(denied.status(), 401);
    assert.doesNotMatch(await denied.text(), /Private sunrise|Daybreak|Morning light/);
    assert.doesNotMatch(await page.locator('body').innerText(), /Private sunrise|Daybreak|Morning light/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByRole('link', { name: 'Account drafts' }).press('Enter');
    await page.getByLabel('Username').fill(name);
    await page.getByLabel('Password or access key').fill(password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('link', { name: 'Private sunrise' }).click();
    await page.getByRole('link', { name: 'Daybreak' }).click();
    assert.equal(await page.getByLabel('Chapter text').inputValue(), 'Morning light ' + name);
    assert.ok(await page.getByLabel('Reserve space for a chapter illustration').isChecked());
    await page.close();
  }
});
