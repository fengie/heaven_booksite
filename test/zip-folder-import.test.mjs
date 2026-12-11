import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unpackFolderExport } from '../document-sources/binary-extractors.mjs';
import { readFolderImportManifest, folderManifestName } from '../document-sources/folder-manifest.mjs';
import { createBooksite } from '../server.mjs';

const python = process.platform === 'win32' ? 'python' : 'python3';
const available = spawnSync(python, ['--version'], { stdio: 'ignore' }).status === 0;
const skip = !available && process.env.BOOKSITE_REQUIRE_NATIVE_DOCUMENT_PARSERS !== '1';
function zip(entries) {
  const result = spawnSync(python, ['-c', 'import base64,io,json,sys,zipfile\nout=io.BytesIO()\nwith zipfile.ZipFile(out,"w",zipfile.ZIP_DEFLATED) as z:\n for name,data in json.load(sys.stdin): z.writestr(name,base64.b64decode(data))\nsys.stdout.buffer.write(out.getvalue())'], {
    input: JSON.stringify(entries.map(([name, bytes]) => [name, Buffer.from(bytes).toString('base64')])),
    maxBuffer: 4 * 1024 * 1024,
  });
  assert.equal(result.status, 0);
  return result.stdout;
}

test('folder ZIP transport preserves exact member paths and bytes without disk extraction', { skip }, async () => {
  const bytes = zip([['Edition/Arc I/first.txt', 'Chapter 1\nPrivate passage.'],
    ['Edition/Arc II/second.md', '# Chapter 2\nSecond passage.'],
    ['Edition/Reference/note.bin', Buffer.from([0, 255, 17])]]);
  const result = await unpackFolderExport(bytes);
  assert.deepEqual(result.map(x => x.path), [
    ['Edition', 'Arc I', 'first.txt'], ['Edition', 'Arc II', 'second.md'], ['Edition', 'Reference', 'note.bin'],
  ]);
  assert.deepEqual(result[2].bytes, Buffer.from([0, 255, 17]));
  for (const bad of [
    zip([['../escape.txt', 'x']]),
    zip([['same.txt', 'x'], ['same.txt', 'y']]),
    zip(Array.from({ length: 128 }, (_, i) => ['folder/' + i + '.txt', 'x'])),
    Buffer.from('not an archive'),
  ]) {
    await assert.rejects(unpackFolderExport(bad));
  }
});

test('one uploaded Drive-export folder ZIP becomes private chapters and a reversible source archive', { skip }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-folder-export-'));
  const ownerToken = 'synthetic-owner-token-for-folder-test-1234';
  const authorization = 'Basic ' + Buffer.from('owner:' + ownerToken).toString('base64');
  const origin = 'https://folder.example.test';
  const server = createBooksite({ directory, origin, ownerToken });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  const base = '/studio/novels?view=bulk-sources';
  const draft = '/studio/novels/drive-folder';
  const first = '# Chapter 1: Opening\n\nPrivate opening.';
  const second = '# Chapter 2: Later\n\nPrivate ending.';
  const docx = zip([
    ['[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'],
    ['word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Chapter 3: Last</w:t></w:r></w:p><w:p><w:r><w:t>Last passage.</w:t></w:r></w:p></w:body></w:document>'],
  ]);
  const archive = zip([
    ['Draft/Arc 1/first.txt', first],
    ['Draft/Arc 2/second.md', second],
    ['Draft/Arc 3/third.docx', docx],
    ['Draft/Notes/idea.txt', 'A private reference, not a chapter.'],
  ]);
  const post = (action, body, headers = { authorization, origin }) => fetch(url + base + '&action=' + action, {
    method: 'POST', redirect: 'manual', headers,
    body: body instanceof FormData ? body : new URLSearchParams(body),
  });
  const upload = bytes => {
    const form = new FormData();
    form.append('files', new Blob([bytes], { type: 'application/zip' }), 'drive-export.zip');
    return form;
  };
  assert.equal((await post('stage-local', upload(archive), { origin })).status, 401);
  assert.equal((await post('stage-local', upload(archive), { authorization, origin: 'https://different.example' })).status, 403);
  const rejected = await post('stage-local', upload(zip([['../escape.txt', 'not imported']])));
  assert.equal(rejected.status, 400);
  const staged = await post('stage-local', upload(archive));
  assert.equal(staged.status, 200);
  const html = await staged.text();
  assert.match(html, /Sources \(5\)/);
  assert.match(html, /drive-export.zip \/ Draft \/ Arc 3 \/ third.docx/);
  assert.match(html, /FOLDER_EXPORT_ORIGINAL_RETAINED/);
  assert.match(html, /A private reference, not a chapter/);
  assert.match(html, /Last passage/);
  const batch = html.match(/name="batch" value="([a-f0-9]{48})"/)?.[1];
  assert.ok(batch);
  const fields = { batch, slug: 'drive-folder', title: 'Private migration', synopsis: '',
    'use-source-2-0': 'yes', 'use-source-3-0': 'yes', 'use-source-4-0': 'yes' };
  const preview = await post('review', { ...fields, action: 'preview' });
  assert.equal(preview.status, 200);
  const previewHtml = await preview.text();
  assert.match(previewHtml, /Proposed chapters \(3\)/);
  const proof = previewHtml.match(/name="proof" value="([a-f0-9]{64})"/)?.[1];
  assert.ok(proof);
  assert.equal((await post('review', { ...fields, proof, action: 'commit' })).status, 303);
  const get = (path, headers = { authorization }) => fetch(url + path, { headers });
  assert.equal((await get('/novels/drive-folder', {})).status, 404);
  const archivePath = draft + '?view=bulk-import-original&source=source-1';
  assert.equal((await get(archivePath, {})).status, 401);
  const original = await get(archivePath);
  assert.equal(original.status, 200);
  assert.match(original.headers.get('content-disposition'), /source-1\.zip/);
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), archive);
  const originalDocx = await get(draft + '?view=bulk-import-original&source=source-4');
  assert.deepEqual(Buffer.from(await originalDocx.arrayBuffer()), docx);
  const referencePage = await get(draft + '?view=bulk-import-sources');
  assert.match(await referencePage.text(), /A private reference, not a chapter/);
  const saved = await get(draft + '?chapter=chapter-3');
  assert.match(await saved.text(), /Last passage/);
});


test('a prepared archive binds all original files and only preselects explicitly mapped chapters', { skip }, async t => {
  const chapter = 'An unheaded opening, not a compiled manuscript.';
  const reference = '# Chapter 1: Conflicting copy\n\nRetain as reference only.';
  const entries = [['reference.txt', reference], ['chapter.txt', chapter], ['refrain.txt', chapter]];
  const sha = text => createHash('sha256').update(text).digest('hex');
  const manifest = { schema: 'heaven-booksite/folder-import/v1', files: [
    { path: 'reference.txt', sha256: sha(reference), originalPath: ['Master', 'Full copy: notes.txt'], role: 'reference' },
    { path: 'chapter.txt', sha256: sha(chapter), originalPath: ['Arc A', '0001 Opening?'], role: 'chapter', number: 1, title: 'Opening' },
    { path: 'refrain.txt', sha256: sha(chapter), originalPath: ['Arc B', '0002 Refrain.txt'], role: 'chapter', number: 2, title: 'Refrain' }
  ] };
  const pack = data => zip([[folderManifestName, JSON.stringify(data)], ...entries]);
  const archive = pack(manifest);
  const decoded = await unpackFolderExport(archive);
  assert.equal(readFolderImportManifest(decoded).get('chapter.txt').number, 1);
  const tampered = structuredClone(manifest);
  tampered.files[1].sha256 = '0'.repeat(64);
  assert.throws(() => readFolderImportManifest(decoded.map(m => m.path[0] === folderManifestName
    ? { ...m, bytes: Buffer.from(JSON.stringify(tampered)) } : m)), { code: 'INVALID_FOLDER_MANIFEST' });
  assert.throws(() => readFolderImportManifest(decoded.slice(0, -1)), { code: 'INVALID_FOLDER_MANIFEST' });
  const directory = await mkdtemp(join(tmpdir(), 'booksite-prepared-export-'));
  const ownerToken = 'synthetic-owner-token-for-prepared-import-1234';
  const authorization = 'Basic ' + Buffer.from('owner:' + ownerToken).toString('base64');
  const origin = 'https://folder.example.test';
  const server = createBooksite({ directory, origin, ownerToken });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const route = '/studio/novels?view=bulk-sources';
  const post = (action, body) => fetch(base + route + '&action=' + action, {
    method: 'POST', redirect: 'manual', headers: { authorization, origin },
    body: body instanceof FormData ? body : new URLSearchParams(body)
  });
  const upload = bytes => {
    const body = new FormData();
    body.append('files', new Blob([bytes], { type: 'application/zip' }), 'prepared.zip');
    return body;
  };
  assert.equal((await post('stage-local', upload(pack(tampered)))).status, 400);
  const staged = await post('stage-local', upload(archive));
  assert.equal(staged.status, 200);
  const html = await staged.text();
  assert.match(html, /Sources \(4\)/);
  assert.match(html, /Prepared chapter mapping/);
  assert.match(html, /Prepared reference mapping/);
  assert.match(html, /name="use-source-2-0" value="yes" checked/);
  assert.match(html, /name="use-source-3-0" value="yes" checked/);
  assert.doesNotMatch(html, /name="use-source-4-0" value="yes" checked/);
  assert.match(html, /name="number-source-2-0" value="1"/);
  assert.match(html, /name="title-source-2-0" maxlength="160" value="Opening"/);
  assert.match(html, /<legend>0001 Opening\?<\/legend>/);
  const batch = html.match(/name="batch" value="([a-f0-9]{48})"/)[1];
  const fields = { batch, slug: 'prepared', title: 'Prepared', synopsis: '',
    'use-source-2-0': 'yes', 'number-source-2-0': '1', 'title-source-2-0': 'Opening',
    'use-source-3-0': 'yes', 'number-source-3-0': '2', 'title-source-3-0': 'Refrain' };
  const preview = await post('review', { ...fields, action: 'preview' });
  assert.equal(preview.status, 200);
  const previewHtml = await preview.text();
  assert.match(previewHtml, /Proposed chapters \(2\)/);
  const proof = previewHtml.match(/name="proof" value="([a-f0-9]{64})"/)[1];
  assert.equal((await post('review', { ...fields, proof, action: 'commit' })).status, 303);
  const get = path => fetch(base + path, { headers: { authorization } });
  assert.match(await (await get('/studio/novels/prepared?chapter=chapter-1')).text(), /An unheaded opening/);
  const refrain = await (await get('/studio/novels/prepared?chapter=chapter-2')).text();
  assert.match(refrain, /Refrain/);
  assert.match(refrain, /An unheaded opening/);
  assert.match(await (await get('/studio/novels/prepared?view=bulk-import-sources')).text(), /Retain as reference only/);
  const stored = await get('/studio/novels/prepared?view=bulk-import-original&source=source-1');
  assert.deepEqual(Buffer.from(await stored.arrayBuffer()), archive);
  assert.equal((await fetch(base + '/novels/prepared')).status, 404);
});
