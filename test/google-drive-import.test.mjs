import test from 'node:test';
import assert from 'node:assert/strict';
import { createGoogleDriveSource } from '../document-sources/google-drive.mjs';

const folderType = 'application/vnd.google-apps.folder';
const docsType = 'application/vnd.google-apps.document';
const shortcutType = 'application/vnd.google-apps.shortcut';
const file = (id, mimeType = 'text/plain', extras = {}) => ({ id, name: id, mimeType, version: '1', ...extras });
const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'content-type': 'application/json' },
});
function client(handler, limits = {}) {
  return createGoogleDriveSource({ accessToken: 'synthetic-token', ...limits,
    fetchImpl: async (url, options) => {
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, 'Bearer synthetic-token');
      assert.ok(['https://www.googleapis.com', 'https://docs.googleapis.com'].includes(url.origin));
      return handler(url);
    },
  });
}

test('inventories all selected folder pages and nested paths without following shortcuts', async () => {
  const drive = client(url => {
    if (url.pathname.endsWith('/root-id')) return json(file('root-id', folderType));
    if (url.pathname.endsWith('/single')) return json(file('single'));
    const query = url.searchParams.get('q');
    if (query === "'root-id' in parents and trashed = false") {
      if (!url.searchParams.has('pageToken')) return json({
        files: [file('nested', folderType), file('shortcut', shortcutType)], nextPageToken: 'p2',
      });
      assert.equal(url.searchParams.get('pageToken'), 'p2');
      return json({ files: [file('single')] });
    }
    if (query === "'nested' in parents and trashed = false")
      return json({ files: [file('pdf', 'application/pdf')] });
    assert.fail('Unexpected provider request');
  });
  const entries = await drive.inventory(['root-id', 'single']);
  assert.deepEqual(entries.map(x => [x.path.join('/'), x.kind, x.duplicate]), [
    ['root-id', 'folder', false], ['root-id/nested', 'folder', false],
    ['root-id/nested/pdf', 'file', false], ['root-id/shortcut', 'unsupported-shortcut', false],
    ['root-id/single', 'file', false], ['single', 'file', true],
  ]);
});

test('keeps every Google Docs tab and nested tab in the private snapshot', async () => {
  const document = { documentId: 'doc', tabs: [
    { tabProperties: { title: 'First' }, documentTab: { body: { content: [] } },
      childTabs: [{ tabProperties: { title: 'Nested' }, documentTab: { body: { content: [] } } }] },
    { tabProperties: { title: 'Second' }, documentTab: { body: { content: [] } } },
  ] };
  const drive = client(url => {
    if (url.origin === 'https://docs.googleapis.com') {
      assert.equal(url.searchParams.get('includeTabsContent'), 'true');
      return json(document);
    }
    return json(file('doc', docsType));
  });
  const result = await drive.readSource('doc');
  assert.equal(result.kind, 'google-docs');
  assert.equal(result.metadata.version, '1');
  assert.deepEqual(result.document, document);
});

test('retrieves original PDF bytes without decoding them as text', async () => {
  const bytes = Buffer.from([37, 80, 68, 70, 255, 0]);
  const drive = client(url => url.searchParams.get('alt') === 'media'
    ? new Response(bytes) : json(file('pdf', 'application/pdf', { size: String(bytes.length) })));
  const result = await drive.readSource('pdf');
  assert.equal(result.kind, 'binary');
  assert.deepEqual(result.bytes, bytes);
});

test('rejects changing revisions instead of returning a stale preview source', async () => {
  let reads = 0;
  const drive = client(url => url.searchParams.get('alt') === 'media'
    ? new Response('text') : json(file('chapter', 'text/plain', { version: String(++reads) })));
  await assert.rejects(drive.readSource('chapter'), { code: 'DRIVE_SOURCE_CHANGED' });
});

test('fails on incomplete searches and never returns a partial successful inventory', async () => {
  const drive = client(url => url.pathname.endsWith('/root-id')
    ? json(file('root-id', folderType)) : json({ files: [], incompleteSearch: true }));
  await assert.rejects(drive.inventory(['root-id']), { code: 'INCOMPLETE_DRIVE_INVENTORY' });
});

test('bounds folder traversal and rejects repeated page tokens', async () => {
  const drive = client(url => url.pathname.endsWith('/root-id')
    ? json(file('root-id', folderType)) : json({ files: [], nextPageToken: 'repeat' }));
  await assert.rejects(drive.inventory(['root-id']), { code: 'INVALID_DRIVE_PAGINATION' });
  const limited = client(url => url.pathname.endsWith('/root-id')
    ? json(file('root-id', folderType)) : json({ files: [file('a'), file('b')] }), { maxEntries: 2 });
  await assert.rejects(limited.inventory(['root-id']), { code: 'DRIVE_ENTRY_LIMIT' });
});

test('rejects revoked access without exposing provider error text', async () => {
  const drive = client(() => json({ error: 'private document name' }, 401));
  await assert.rejects(drive.inventory(['private-id']), error =>
    error.code === 'DRIVE_AUTH_REQUIRED' && !error.message.includes('private'));
});

test('rejects invalid IDs, unexpected content size and streaming over-limit responses', async () => {
  const drive = client(() => assert.fail('Invalid IDs must not be sent'));
  await assert.rejects(drive.inventory(["a' or 'b"]), { code: 'INVALID_DRIVE_ID' });
  const short = client(url => url.searchParams.get('alt') === 'media'
    ? new Response('short') : json(file('doc', 'text/plain', { size: '10' })));
  await assert.rejects(short.readSource('doc'), { code: 'INCOMPLETE_DRIVE_SOURCE' });
  const large = client(url => url.searchParams.get('alt') === 'media'
    ? new Response('x'.repeat(1025)) : json(file('doc')), { maxBytes: 1024 });
  await assert.rejects(large.readSource('doc'), { code: 'DRIVE_RESPONSE_TOO_LARGE' });
});
