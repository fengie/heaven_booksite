import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBooksite } from '../server.mjs';
import { createNovelCatalog, editionDigest } from '../store.mjs';
import { createHash } from 'node:crypto';
import { DRIVE_READONLY } from '../document-sources/google-authorization.mjs';

const origin = 'https://bulk.example.test';
const ownerToken = 'synthetic-owner-token-only-for-tests-12345';
const authorization = 'Basic ' + Buffer.from('owner:' + ownerToken).toString('base64');
const route = '/studio/novels?view=bulk-sources';
const stageLocal = route + '&action=stage-local';
const stageDrive = route + '&action=stage-drive';
const review = route + '&action=review';
const readToken = (html, name, pattern = '[a-f0-9]+') => {
  const match = new RegExp('name="' + name + '" value="(' + pattern + ')"').exec(html);
  assert.ok(match, 'Missing ' + name);
  return match[1];
};
function fixtureFile(form, name, text, mime = 'text/plain') {
  form.append('files', new Blob([text], { type: mime }), name);
}
async function fixture(t, googleDrive = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-bulk-'));
  let site, base;
  async function start() {
    site = createBooksite({ directory, origin, ownerToken, googleDrive });
    await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + site.address().port;
  }
  const stop = () => new Promise(resolve => site.close(resolve));
  t.after(async () => {
    if (site?.listening) await stop();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  await start();
  return {
    directory, start, stop,
    get: (path, headers = { authorization }) => fetch(base + path, { headers, redirect: 'manual' }),
    post: (path, body, headers = { authorization, origin }) => fetch(base + path, {
      method: 'POST', redirect: 'manual', headers,
      body: body instanceof FormData ? body : new URLSearchParams(body),
    }),
  };
}
test('bulk local import preserves originals, notes and draft isolation across restart', async t => {
  const f = await fixture(t);
  assert.equal((await f.get(route, {})).status, 401);
  assert.equal((await f.get(route)).status, 200);
  const first = '# Chapter 2: River\n\nPrivate second.';
  const second = '# Chapter 1: Opening\n\nPrivate first.';
  const notes = 'Unclassified story idea, not canon.';
  const broken = 'This is not a PDF.';
  const upload = () => {
    const form = new FormData();
    fixtureFile(form, 'two.md', first, 'text/markdown');
    fixtureFile(form, 'one.txt', second);
    fixtureFile(form, 'notes.txt', notes);
    fixtureFile(form, 'bad.pdf', broken, 'application/pdf');
    return form;
  };
  assert.equal((await f.post(stageLocal, upload(), { origin })).status, 401);
  assert.equal((await f.post(stageLocal, upload(), { authorization, origin: 'https://other.example' })).status, 403);
  const staged = await f.post(stageLocal, upload());
  assert.equal(staged.status, 200);
  const html = await staged.text();
  assert.match(html, /Sources \(4\)/);
  assert.match(html, /Unclassified story idea/);
  assert.match(html, /DOCUMENT_TYPE_MISMATCH/);
  const batch = readToken(html, 'batch');
  const fields = {
    batch, slug: 'private-bulk', title: 'Private bulk edition', synopsis: '',
    'use-source-1-0': 'yes', 'use-source-2-0': 'yes',
  };
  const privatePath = '/studio/novels/private-bulk';
  assert.equal((await f.get(privatePath)).status, 404);
  const preview = await f.post(review, { ...fields, action: 'preview' });
  assert.equal(preview.status, 200);
  const previewHtml = await preview.text();
  assert.match(previewHtml, /Proposed chapters \(2\)/);
  const proof = readToken(previewHtml, 'proof');
  assert.equal((await f.post(review, { ...fields, proof, title: 'Changed', action: 'commit', acknowledge: 'yes' })).status, 409);
  assert.equal((await f.post(review, { ...fields, proof, action: 'commit' })).status, 400);
  const committed = await f.post(review, { ...fields, proof, action: 'commit', acknowledge: 'yes' });
  assert.equal(committed.status, 303);
  assert.equal(committed.headers.get('location'), privatePath);
  const replay = { ...fields, proof, action: 'commit', acknowledge: 'yes' };
  assert.equal((await f.post(review, replay)).headers.get('location'), privatePath);
  assert.equal((await f.get('/novels/private-bulk', {})).status, 404);
  await f.stop();
  await f.start();
  const restartedReplay = await f.post(review, replay);
  assert.equal(restartedReplay.status, 303);
  assert.equal(restartedReplay.headers.get('location'), privatePath);
  assert.equal((await f.post(review, { ...replay, title: 'Changed' })).status, 409);
  assert.equal((await f.post(review, { ...replay, 'use-source-1-0': 'no' })).status, 409);
  assert.equal((await f.post(review, { ...replay, batch: '9'.repeat(48) })).status, 409);
  assert.equal((await f.post(review, { ...replay, slug: 'duplicate-edition' })).status, 409);
  assert.equal((await f.post(review, replay, { origin })).status, 401);
  assert.equal((await f.get('/studio/novels/duplicate-edition')).status, 404);
  const studio = await (await f.get(privatePath)).text();
  assert.match(studio, /Imported documents and references/);
  assert.match(await (await f.get(privatePath + '?chapter=chapter-1')).text(), /Private first/);
  const archivePath = privatePath + '?view=bulk-import-sources';
  assert.equal((await f.get(archivePath, {})).status, 401);
  const archive = await f.get(archivePath);
  assert.equal(archive.status, 200);
  assert.equal(archive.headers.get('cache-control'), 'no-store');
  assert.match(await archive.text(), /Unclassified story idea, not canon/);
  const original = await f.get(privatePath + '?view=bulk-import-original&source=source-1');
  assert.equal(original.status, 200);
  assert.equal(await original.text(), first);
  assert.equal((await f.get(privatePath + '?view=bulk-import-original&source=source-1', {})).status, 401);
  assert.equal((await f.get(privatePath + '?view=bulk-import-original&source=../../novel.json')).status, 404);
  const manifest = JSON.parse(await readFile(join(f.directory, '.novels', 'private-bulk', 'manuscript.json'), 'utf8'));
  assert.deepEqual(manifest.chapters.map(c => [c.slug, c.source.file]), [
    ['chapter-1', 'source-2'], ['chapter-2', 'source-1'],
  ]);
  assert.equal(await (await f.get(privatePath + '?view=bulk-import-original&source=source-4')).text(), broken);
});

test('reference-only import and duplicate sources preserve snapshots without inventing chapters', async t => {
  const f = await fixture(t);
  const upload = new FormData();
  fixtureFile(upload, 'idea-a.txt', 'Same unclassified note.');
  fixtureFile(upload, 'idea-b.txt', 'Same unclassified note.');
  const staged = await f.post(stageLocal, upload);
  assert.equal(staged.status, 200);
  const html = await staged.text();
  assert.match(html, /Duplicate of source-1/);
  const batch = readToken(html, 'batch');
  const fields = { batch, slug: 'references-only', title: 'References only', synopsis: '' };
  const preview = await f.post(review, { ...fields, action: 'preview' });
  assert.equal(preview.status, 200);
  const result = await preview.text();
  assert.match(result, /Proposed chapters \(0\)/);
  const proof = readToken(result, 'proof');
  assert.equal((await f.post(review, { ...fields, proof, action: 'commit' })).status, 303);
  const archive = await f.get('/studio/novels/references-only?view=bulk-import-sources');
  assert.equal(archive.status, 200);
  assert.match(await archive.text(), /Same unclassified note/);
  assert.equal((await f.get('/novels/references-only', {})).status, 404);
});

test('Google OAuth, folder picker, nested Docs extraction and import use the same owner-only transaction', async t => {
  const file = (id, name, mimeType, more = {}) => ({ id, name, mimeType, version: '1', ...more });
  const folder = 'application/vnd.google-apps.folder';
  const docs = 'application/vnd.google-apps.document';
  const rootFile = file('folder-id', 'Synthetic archive folder', folder);
  const doc = file('doc-id', 'Synthetic chapters', docs);
  const plain = file('note-id', 'Research note.txt', 'text/plain');
  const largeDocIds = ['left-doc', 'right-doc'];
  const json = value => new Response(JSON.stringify(value));
  const googleDocument = { documentId: 'doc-id', tabs: [{
    tabProperties: { tabId: 'main', title: 'Draft' },
    documentTab: { body: { content: [
      { paragraph: { elements: [{ textRun: { content: '# Chapter 1\n\nPrivate Drive text.\n' } }] } },
    ] } },
    childTabs: [{ tabProperties: { tabId: 'nested', title: 'Ideas' },
      documentTab: { body: { content: [{ paragraph: { elements: [{ textRun: { content: 'Private alternative idea.\n' } }] } }] } } }],
  }] };
  let exchanges = 0;
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    if (url.href === 'https://oauth2.googleapis.com/token') {
      exchanges++;
      assert.equal(options.method, 'POST');
      return json({ access_token: 'synthetic-read-only', token_type: 'Bearer', expires_in: 3600, scope: DRIVE_READONLY });
    }
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer synthetic-read-only');
    if (url.origin === 'https://docs.googleapis.com') {
      assert.equal(url.searchParams.get('includeTabsContent'), 'true');
      const documentId = url.pathname.split('/').at(-1);
      if (largeDocIds.includes(documentId)) return json({
        documentId,
        tabs: Array.from({ length: 128 }, (_, index) => ({
          tabProperties: { tabId: 'tab-' + index, title: 'Part ' + index },
          documentTab: { body: { content: [
            { paragraph: { elements: [{ textRun: { content: documentId + ' passage ' + index + '\n' } }] } },
          ] } },
        })),
      });
      return json(googleDocument);
    }
    assert.equal(url.origin, 'https://www.googleapis.com');
    if (url.pathname.endsWith('/folder-id')) return json(rootFile);
    if (url.pathname.endsWith('/doc-id')) return json(doc);
    const id = url.pathname.split('/').at(-1);
    if (largeDocIds.includes(id)) return json(file(id, 'Synthetic large document', docs));
    if (url.pathname.endsWith('/note-id')) return url.searchParams.get('alt') === 'media' ? new Response('Private note.') : json(plain);
    if (url.searchParams.get('q') === "'root' in parents and trashed = false") return json({ files: [rootFile] });
    if (url.searchParams.get('q') === "'folder-id' in parents and trashed = false") return json({ files: [doc, plain] });
    assert.fail('Unexpected provider request');
  };
  const f = await fixture(t, { clientId: 'synthetic-client', clientSecret: 'synthetic-secret', fetchImpl });
  const start = '/studio/novels?view=drive-connect';
  assert.equal((await f.post(start, {}, { origin })).status, 401);
  const initiated = await f.post(start, {});
  assert.equal(initiated.status, 200);
  const cookie = initiated.headers.get('set-cookie').split(';')[0];
  const page = await initiated.text();
  const link = page.match(/href="(https:\/\/accounts\.google\.com[^"]+)"/)?.[1];
  assert.ok(link);
  const state = new URL(link.replaceAll('&amp;', '&')).searchParams.get('state');
  const callback = '/studio/novels?view=drive-callback&state=' + state + '&code=synthetic-code';
  assert.equal((await f.get(callback, { cookie })).status, 401);
  const connected = await f.get(callback, { cookie, authorization });
  assert.equal(connected.status, 303);
  const sessionCookie = connected.headers.get('set-cookie').split(';')[0];
  assert.equal(exchanges, 1);
  const headers = { authorization, origin, cookie: sessionCookie };
  const browse = await f.get(route + '&folder=root', { authorization, cookie: sessionCookie });
  assert.equal(browse.status, 200);
  assert.match(await browse.text(), /Synthetic archive folder/);
  const staged = await f.post(stageDrive, { roots: 'https://drive.google.com/drive/folders/folder-id' }, headers);
  assert.equal(staged.status, 200);
  const html = await staged.text();
  assert.match(html, /Sources \(2\)/);
  assert.match(html, /Private alternative idea/);
  assert.match(html, /Private note/);
  const batch = readToken(html, 'batch');
  const fields = { batch, slug: 'drive-edition', title: 'Drive edition', synopsis: '', 'use-source-1-0': 'yes' };
  const preview = await f.post(review, { ...fields, action: 'preview' }, headers);
  assert.equal(preview.status, 200);
  const proof = readToken(await preview.text(), 'proof');
  assert.equal((await f.post(review, { ...fields, proof, action: 'commit' }, headers)).status, 303);
  const original = await f.get('/studio/novels/drive-edition?view=bulk-import-original&source=source-1');
  assert.deepEqual(await original.json(), googleDocument);
  assert.equal((await f.get('/novels/drive-edition', {})).status, 404);

  const large = await f.post(stageDrive, { roots: largeDocIds.join('\n') }, headers);
  assert.equal(large.status, 200);
  const largeHtml = await large.text();
  const longTitle = '\u7ae0'.repeat(160);
  const largeForm = {
    batch: readToken(largeHtml, 'batch'), slug: 'large-drive-edition',
    title: 'Large multilingual edition', synopsis: '', action: 'preview',
  };
  for (let document = 1; document <= 2; document++) {
    for (let index = 0; index < 128; index++) {
      const id = 'source-' + document + '-' + index;
      assert.match(largeHtml, new RegExp('name="title-' + id + '"'));
      largeForm['number-' + id] = String(index + 1);
      largeForm['title-' + id] = longTitle;
      if (document === 1) largeForm['use-' + id] = 'yes';
    }
  }
  assert.ok(new URLSearchParams(largeForm).toString().length > 256 * 1024);
  const overLimit = await f.post(review, { ...largeForm, synopsis: 'x'.repeat(512 * 1024) }, headers);
  assert.equal(overLimit.status, 400);
  assert.match(await overLimit.text(), /import review form is invalid or too large/);
  const largePreview = await f.post(review, largeForm, headers);
  assert.equal(largePreview.status, 200);
  const largePreviewHtml = await largePreview.text();
  assert.match(largePreviewHtml, /Proposed chapters \(128\)/);
  assert.ok(largePreviewHtml.includes(longTitle));
  const largeProof = readToken(largePreviewHtml, 'proof');
  assert.equal((await f.post(review, { ...largeForm, proof: largeProof, action: 'commit' }, headers)).status, 303);
  assert.equal((await f.get('/novels/large-drive-edition', {})).status, 404);
  const saved = await f.get('/studio/novels/large-drive-edition?chapter=chapter-128');
  assert.equal(saved.status, 200);
  assert.ok((await saved.text()).includes(longTitle));

  assert.equal((await f.post('/studio/novels?view=drive-disconnect', {}, headers)).status, 303);
  assert.equal((await f.post(stageDrive, { roots: 'folder-id' }, headers)).status, 400);
});

test('a post-rename sync failure can only resume the same visible private import', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-import-recovery-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const novel = { slug: 'recover-import', title: 'Recover import', synopsis: '' };
  const plan = { source: 'Synthetic reference', chapters: [] };
  const raw = Buffer.from(plan.source);
  const sources = [{ id: 'source-1', raw, sourceDigest: createHash('sha256').update(raw).digest('hex'),
    sections: [], warnings: [] }];
  const proof = editionDigest(['synthetic import', novel, plan]);
  const catalog = createNovelCatalog(directory, { syncManuscriptDirectory: async path => {
    if (path === directory) throw new Error('Synthetic directory sync fault');
  } });

  await assert.rejects(catalog.importManuscript(novel, plan, sources, proof),
    { code: 'IMPORT_DURABILITY_UNVERIFIED' });
  const recovered = createNovelCatalog(directory);
  assert.equal((await recovered.read(novel.slug)).title, novel.title);
  assert.equal(await recovered.importManuscript(novel, plan, sources, editionDigest('different import')), false);
  assert.equal(await recovered.importManuscript(novel, plan, sources, proof), true);
  assert.equal(await recovered.importedManuscript(await recovered.read(novel.slug)), plan.source);
  assert.equal((await recovered.list()).length, 1);
});
