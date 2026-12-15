import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { createBooksite } from '../server.mjs';
import { checkDeployedRevision } from '../scripts/check-deployed-revision.mjs';

test('direct hosting keeps owner access on the private HTTPS origin', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-private-studio-'));
  const ownerToken = 'synthetic-private-studio-owner-token';
  const origin = 'https://192.0.2.15';
  const ownerOrigin = 'https://localhost:14443';
  const authorization = 'Basic ' + Buffer.from('owner:' + ownerToken).toString('base64');
  const options = { directory, ownerToken, origin, accessMode: 'guest',
    googleDrive: { clientId: '123-fixture.apps.googleusercontent.com', clientSecret: 'synthetic-secret-not-a-real-credential' } };
  assert.throws(() => createBooksite({ ...options, ownerOrigin: origin }), /distinct loopback/);
  assert.throws(() => createBooksite({ ...options, directIngress: true }), /requires an HTTPS app mode/);
  assert.equal(createBooksite({ ...options, ownerOrigin }).directListener, undefined);
  const server = createBooksite({ ...options, ownerOrigin, directIngress: true });
  const direct = server.directListener;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await new Promise(resolve => direct.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => direct.close(resolve));
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  const local = { host: 'localhost:14443', origin: ownerOrigin };
  const remote = { host: '192.0.2.15', origin };
  const send = (path, headers, fields, listener = server) => new Promise((resolve, reject) => {
    const req = request((listener === server ? url : 'http://127.0.0.1:' + listener.address().port) + path, {
      method: fields ? 'POST' : 'GET',
      headers: fields ? { ...headers, 'content-type': 'application/x-www-form-urlencoded' } : headers,
    }, async response => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        const resultHeaders = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (value !== undefined) resultHeaders.set(name, Array.isArray(value) ? value[0] : value);
        }
        resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: resultHeaders }));
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.end(fields ? new URLSearchParams(fields).toString() : undefined);
  });
  const get = (path, headers) => send(path, headers);
  const post = (path, fields, headers) => send(path, headers, fields);
  assert.equal((await get('/studio', { ...remote, authorization })).status, 401);
  assert.equal((await get('/studio', { ...local, authorization })).status, 200);
  assert.equal((await send('/studio', { ...local, authorization }, undefined, direct)).status, 401);
  const connectPath = '/studio/novels?view=drive-connect';
  const connect = await post(connectPath, {}, { ...local, authorization });
  assert.equal(connect.status, 200);
  const consentPage = await connect.text();
  const callback = '/studio/novels?view=drive-callback';
  assert.ok(consentPage.includes('redirect_uri=' + encodeURIComponent(ownerOrigin + callback)));
  assert.ok(!consentPage.includes('redirect_uri=' + encodeURIComponent(origin + callback)));
  assert.equal((await send(connectPath, { ...local, authorization }, {}, direct)).status, 401);
  const chapter = { slug: 'direct-fixture', number: '1', title: 'Direct hosting fixture',
    body: 'Synthetic chapter.', revision: '', intent: 'publish' };
  assert.equal((await post('/studio', chapter, { ...local, authorization, origin })).status, 403);
  assert.equal((await post('/studio', chapter, { ...local, authorization })).status, 303);
  assert.equal((await send('/read/direct-fixture', remote, undefined, direct)).status, 200);
  assert.doesNotMatch(await (await send('/account', remote, null, direct)).text(), /account\/create/);
  assert.equal((await send('/account/create', remote, {}, direct)).status, 404);
  const ownerLogin = { handle: 'owner', key: ownerToken };
  assert.equal((await send('/account', remote, ownerLogin, direct)).status, 401);
  assert.equal((await send('/account', local, ownerLogin, direct)).status, 403);
  const session = await post('/account', ownerLogin, local);
  assert.equal(session.status, 303);
  const cookie = session.headers.get('set-cookie').split(';')[0];
  assert.equal((await send('/read/direct-fixture', { ...remote, cookie },
    { intent: 'comment', body: 'Private owner session' }, direct)).status, 401);
  const invite = await post('/studio/accounts', { handle: 'local-reader', name: 'Test Reader' },
    { ...local, authorization });
  assert.equal(invite.status, 201);
  const key = (await invite.text()).match(/<code>([a-zA-Z0-9_-]{32})<\/code>/)?.[1];
  assert.ok(key);
  assert.equal((await send('/account', remote, { handle: 'local-reader', key }, direct)).status, 303);
});

test('an invite-only server starts with no anonymous library or media access', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-invite-only-'));
  const ownerToken = 'synthetic-owner-token-for-invite-mode';
  const origin = 'https://books.example.test';
  const sourceSha = 'a'.repeat(40);
  const authorization = 'Basic ' + Buffer.from('owner:' + ownerToken).toString('base64');
  assert.throws(() => createBooksite({ directory, origin, accessMode: 'invite-only' }), /requires an owner credential/);
  let server = createBooksite({ directory, ownerToken, origin, sourceSha, accessMode: 'invite-only' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  let url = 'http://127.0.0.1:' + server.address().port;
  const get = (path, headers) => fetch(url + path, { headers, redirect: 'manual' });
  const post = (path, fields, headers) => fetch(url + path, {
    method: 'POST', redirect: 'manual', headers: { origin, ...headers }, body: new URLSearchParams(fields),
  });
  for (const path of ['/healthz', '/version.json', '/install', '/app.webmanifest', '/account']) {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    await response.body?.cancel();
  }
  const proxyFetch = (target, options) => fetch(url + target.pathname, options);
  const verified = await checkDeployedRevision(origin, sourceSha, proxyFetch, undefined, undefined,
    { inviteOnly: true, canonical: true });
  assert.equal(verified.inviteOnly, 'verified');
  assert.equal(verified.canonicalOrigin, 'verified');
  await assert.rejects(checkDeployedRevision('https://wrong.example.test', sourceSha, proxyFetch, undefined, undefined,
    { inviteOnly: true, canonical: true }), /Canonical Booksite session origin/);
  assert.equal((await get('/studio')).status, 401);
  assert.equal((await get('/studio', { authorization })).status, 200);
  assert.equal((await post('/studio', {
    slug: 'fixture', title: 'Synthetic restricted chapter', number: '1', body: 'Restricted fixture text.', revision: '', intent: 'publish',
  }, { authorization })).status, 303);
  for (const path of ['/', '/read/fixture', '/profile/posts/example/image.webp', '/novels']) {
    const denied = await get(path);
    assert.equal(denied.status, 303, path);
    assert.equal(denied.headers.get('location'), '/account');
    assert.equal(denied.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(await denied.text(), /Restricted fixture text/);
  }
  assert.equal((await get('/sitemap.xml')).status, 404);
  assert.match(await (await get('/robots.txt')).text(), /Disallow: \//);

  const invite = await post('/studio/accounts', { handle: 'invited-reader', name: 'Reader' }, { authorization });
  assert.equal(invite.status, 201);
  const key = (await invite.text()).match(/<code>([a-zA-Z0-9_-]{32})<\/code>/)?.[1];
  assert.ok(key);
  const login = await post('/account', { handle: 'invited-reader', key });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const chapter = await get('/read/fixture', { cookie });
  assert.equal(chapter.status, 200);
  assert.equal(chapter.headers.get('cache-control'), 'no-store');
  assert.match(await chapter.text(), /Restricted fixture text/);
  assert.equal((await get('/studio', { cookie })).status, 401);
  assert.equal((await post('/studio/accounts', { handle: 'invited-reader', intent: 'suspend' }, { authorization })).status, 200);
  assert.equal((await get('/read/fixture', { cookie })).status, 303);

  await new Promise(resolve => server.close(resolve));
  server = createBooksite({ directory, ownerToken, origin, sourceSha, accessMode: 'guest' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = 'http://127.0.0.1:' + server.address().port;
  const guest = await get('/read/fixture');
  assert.equal(guest.status, 200);
  assert.equal(guest.headers.get('set-cookie'), null);
  assert.match(await guest.text(), /Restricted fixture text/);
  assert.match(await (await get('/account')).text(), /Browse as guest/);
  assert.equal((await get('/studio')).status, 401);
  assert.equal((await get('/account/novels')).status, 401);
  assert.equal((await post('/read/fixture', { intent: 'comment', body: 'Unauthorized fixture' })).status, 401);
  assert.equal((await get('/read/fixture-draft')).status, 404);
  const guestProof = await checkDeployedRevision(origin, sourceSha, proxyFetch, undefined, undefined,
    { guestMode: true, canonical: true });
  assert.equal(guestProof.guestBrowsing, 'verified');
  for (let attempt = 0; attempt < 10; attempt++)
    assert.equal((await post('/account', { handle: 'unknown-user', key: 'a'.repeat(32) })).status, 401);
  const limited = await post('/account', { handle: 'unknown-user', key: 'a'.repeat(32) });
  assert.equal(limited.status, 429);
  assert.match(limited.headers.get('retry-after'), /^[1-9]\d*$/);
  assert.equal((await get('/read/fixture')).status, 200);
});

test('invited accounts can discuss published chapters and posts within their own permissions', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-community-'));
  const ownerToken = 'synthetic-owner-token-for-test-only-1234';
  const origin = 'https://community.example.test';
  const authorization = 'Basic ' + Buffer.from('owner:' + ownerToken).toString('base64');
  let server, url;
  async function start() {
    server = createBooksite({ directory, ownerToken, origin });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    url = 'http://127.0.0.1:' + server.address().port;
  }
  const stop = () => new Promise(resolve => server.close(resolve));
  t.after(async () => {
    if (server?.listening) await stop();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const post = (path, fields, headers = {}) => fetch(url + path, {
    method: 'POST', redirect: 'manual', headers: { origin, ...headers },
    body: fields instanceof FormData ? fields : new URLSearchParams(fields)
  });
  const invite = async (handle, name) => {
    const response = await post('/studio/accounts', { handle, name }, { authorization });
    assert.equal(response.status, 201);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return (await response.text()).match(/<code>([a-zA-Z0-9_-]{32})<\/code>/)[1];
  };
  const login = async (handle, key) => {
    const response = await post('/account', { handle, key });
    assert.equal(response.status, 303);
    const cookie = response.headers.get('set-cookie');
    assert.match(cookie, /^__Host-booksite-member=.*; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200; Secure$/);
    return cookie.split(';')[0];
  };
  await start();
  assert.equal((await post('/studio/accounts', { handle: 'reader-one', name: 'Reader' })).status, 401);
  const key = await invite('reader-one', 'Reader <one>');
  const otherKey = await invite('reader-two', 'Reader two');
  assert.equal((await post('/studio/accounts', { handle: 'reader-one', name: 'Another name' }, { authorization })).status, 409);
  assert.equal((await post('/account', { handle: 'reader-one', key: otherKey })).status, 401);
  const cookie = await login('reader-one', key);
  const secondCookie = await login('reader-two', otherKey);
  assert.equal((await fetch(url + '/studio', { headers: { cookie } })).status, 401);

  const chapter = { slug: 'sample', title: 'Synthetic chapter', number: '1', body: 'Example.', revision: '' };
  assert.equal((await post('/studio', { ...chapter, intent: 'publish' }, { authorization })).status, 303);
  assert.equal((await post('/studio', { ...chapter, slug: 'draft', intent: 'draft' }, { authorization })).status, 303);
  const novel = { slug: 'reader-story', title: 'An invited novel', synopsis: 'Synthetic story.' };
  const novelEditor = '/account/novels/reader-story';
  const novelPage = '/novels/reader-story';
  assert.equal((await post('/account/novels', novel)).status, 401);
  assert.equal((await post('/account/novels', novel, { cookie })).headers.get('location'), novelEditor);
  assert.equal((await post(novelEditor, { ...chapter, intent: 'draft' }, { cookie })).status, 303);
  assert.equal((await fetch(url + novelPage)).status, 404);
  assert.equal((await fetch(url + novelEditor + '?chapter=sample', { headers: { cookie: secondCookie } })).status, 404);
  const memberDraft = novelEditor + '?view=draft-export';
  const memberExport = await fetch(url + memberDraft, { headers: { cookie } });
  assert.equal(memberExport.status, 200);
  assert.match(await memberExport.text(), /Synthetic chapter[\s\S]*Example\./);
  const foreignDraft = await fetch(url + memberDraft, { headers: { cookie: secondCookie } });
  assert.equal(foreignDraft.status, 404);
  assert.equal(foreignDraft.headers.get('content-disposition'), null);
  assert.doesNotMatch(await foreignDraft.text(), /Synthetic chapter|Example\./);
  assert.equal((await fetch(url + '/studio/novels/reader-story', { headers: { authorization } })).status, 404);
  const foreignEdition = '/account/novels?view=editions&left=reader-story&right=.original&leftChapter=sample';
  for (const session of [cookie, secondCookie]) {
    const denied = await fetch(url + foreignEdition, { headers: { cookie: session } });
    assert.equal(denied.status, 400);
    assert.doesNotMatch(await denied.text(), /An invited novel|Synthetic chapter/);
  }
  assert.equal((await fetch(url + foreignEdition.replace('/account/', '/studio/'),
    { headers: { authorization } })).status, 400);
  assert.equal((await post('/account/novels', { ...novel, slug: 'foreign-fork', forkFrom: 'reader-story' },
    { cookie: secondCookie })).status, 404);
  assert.equal((await post(novelEditor, { ...chapter, intent: 'publish' }, { cookie: secondCookie })).status, 404);
  const editor = await (await fetch(url + novelEditor + '?chapter=sample', { headers: { cookie } })).text();
  const revision = editor.match(/name="revision" value="([^"]+)"/)[1];
  const memberFork = await post(novelEditor + '?chapter=sample&alternative=fork',
    { revision, name: 'Member review alternative', from: 'saved' }, { cookie });
  assert.equal(memberFork.status, 303);
  const selection = new URL(memberFork.headers.get('location'), url);
  selection.searchParams.set('left', 'draft');
  const comparison = await (await fetch(selection, { headers: { cookie } })).text();
  const proof = comparison.match(/name="proof" value="([a-f0-9]{64})"/)[1];
  const download = selection.pathname + selection.search + '&alternative=review-download';
  const ownCopy = await post(download, { proof }, { cookie });
  assert.equal(ownCopy.status, 200);
  assert.equal((await ownCopy.json()).versions[1].name, 'Member review alternative');
  const foreignCopy = await post(download, { proof }, { cookie: secondCookie });
  assert.equal(foreignCopy.status, 404);
  assert.equal(foreignCopy.headers.get('content-disposition'), null);
  assert.doesNotMatch(await foreignCopy.text(), /Member review alternative/);

  assert.equal((await post(novelEditor, { ...chapter, body: 'Independent member chapter.', intent: 'publish', revision }, { cookie })).status, 303);
  assert.match(await (await fetch(url + novelPage)).text(), /href="\/people\/reader-one">Reader &lt;one&gt;/);
  assert.match(await (await fetch(url + novelPage + '/read/sample')).text(), /Independent member chapter/);
  assert.match(await (await fetch(url + '/people/reader-one')).text(), /An invited novel/);
  const details = { title: 'Revised member novel', synopsis: 'A new summary.', revision: '' };
  const settings = novelEditor + '/settings';
  assert.equal((await post(settings, details, { cookie: secondCookie })).status, 404);
  assert.equal((await post('/studio/novels/reader-story/settings', details, { authorization })).status, 404);
  assert.equal((await post(settings, details, { cookie })).status, 303);
  assert.match(await (await fetch(url + '/people/reader-one')).text(), /Revised member novel/);
  assert.match(await (await fetch(url + novelPage + '/read/sample')).text(), /Independent member chapter/);
  const path = '/read/sample';
  const comment = { intent: 'comment', body: 'A <synthetic> comment.' };
  assert.equal((await post(path, comment)).status, 401);
  assert.equal((await post(path, comment, { cookie, origin: 'https://other.test' })).status, 403);
  assert.equal((await post(path, comment, { cookie: cookie + '0' })).status, 401);
  assert.equal((await post('/read/draft', comment, { cookie })).status, 404);
  assert.equal((await post(path, comment, { cookie })).status, 303);

  const entry = new FormData();
  const tile = await sharp({ create: { width: 24, height: 30, channels: 3, background: '#873d33' } }).png().toBuffer();
  const image = new File([tile], 'tile.png', { type: 'image/png' });
  entry.set('body', 'A separate authored post.');
  entry.set('alt', 'Owner artwork');
  entry.set('image', image);
  entry.set('novelPath', '/chapters');
  assert.equal((await post('/studio/profile/posts', entry, { authorization })).status, 303);
  const profile = await (await fetch(url + '/profile')).text();
  const postPath = profile.match(/href="(\/profile\/posts\/[^"]+)"/)[1];
  const ownerPostId = postPath.split('/').at(-1);
  const frontCover = '/studio/profile/cover';
  assert.equal((await post(frontCover, { coverPostId: ownerPostId }, { cookie })).status, 401);
  assert.equal((await post('/account/profile/cover', { coverPostId: ownerPostId }, { cookie })).status, 404);
  assert.equal((await post(frontCover, { coverPostId: ownerPostId }, { authorization, origin: 'https://other.test' })).status, 403);
  assert.equal((await post(frontCover, { coverPostId: ownerPostId }, { authorization })).status, 303);
  const coveredHome = await (await fetch(url)).text();
  assert.ok(coveredHome.includes(`src="${postPath}/image.webp" alt="Owner artwork"`));
  assert.doesNotMatch(coveredHome, /Space for the author/);
  assert.match(await (await fetch(url + postPath)).text(), /Related novel <a href="\/chapters">/);
  assert.doesNotMatch(await (await fetch(url + postPath)).text(), /A &lt;synthetic&gt; comment/);
  assert.equal((await post(postPath, { intent: 'comment', body: 'A comment on a post.' }, { cookie })).status, 303);
  assert.equal((await post('/account/profile/posts', entry)).status, 401);
  entry.set('novelPath', novelPage);
  assert.equal((await post('/account/profile/posts', entry, { cookie: secondCookie })).status, 400);
  entry.set('alt', '');
  entry.set('image', new File([], ''));
  assert.equal((await post('/account/profile/posts', entry, { cookie })).status, 303);
  const memberPage = await (await fetch(url + '/people/reader-one')).text();
  const memberPost = memberPage.match(/href="(\/people\/reader-one\/posts\/[^"]+)"/)[1];
  const memberPostId = memberPost.split('/').at(-1);
  assert.match(await (await fetch(url + memberPost)).text(),
    /Related novel <a href="\/novels\/reader-story">Revised member novel/);
  const postEditor = '/account/profile/posts/' + memberPostId;
  assert.match(await (await fetch(url + postEditor, { headers: { cookie } })).text(),
    /<option value="\/novels\/reader-story" selected>/);
  assert.equal((await post(postEditor, {
    body: 'A separate authored post.', alt: '', revision: '', novelPath: 'https://other.test'
  }, { cookie })).status, 400);
  const loadedPost = await (await fetch(url + postEditor, { headers: { cookie } })).text();
  const postRevision = loadedPost.match(/name="revision" value="([^"]*)"/)[1];
  const update = { body: 'A newer saved caption.', alt: '', revision: postRevision, novelPath: novelPage };
  assert.equal((await post(postEditor, update, { cookie })).status, 303);
  const staleLink = await post(postEditor, { ...update, body: 'An unsaved caption.' }, { cookie });
  assert.equal(staleLink.status, 409);
  const postConflict = await staleLink.text();
  assert.match(postConflict, /You linked <a href="\/novels\/reader-story">Revised member novel<\/a>/);
  assert.match(postConflict, /readonly>An unsaved caption\./);
  assert.doesNotMatch(postConflict, /Save post/);
  const staleUnlink = await post(postEditor, { ...update, novelPath: '' }, { cookie });
  assert.equal(staleUnlink.status, 409);
  assert.match(await staleUnlink.text(), /You selected no related novel\./);
  const unchangedPost = await (await fetch(url + memberPost)).text();
  assert.match(unchangedPost, /A newer saved caption\./);
  assert.match(unchangedPost, /Related novel <a href="\/novels\/reader-story">Revised member novel/);
  const artwork = new FormData();
  artwork.set('body', '');
  artwork.set('alt', 'Member artwork');
  artwork.set('image', image);
  assert.equal((await post('/account/profile/posts', artwork, { cookie })).status, 303);
  const gallery = await (await fetch(url + '/people/reader-one?view=photos')).text();
  const coverPath = gallery.match(/href="(\/people\/reader-one\/posts\/[^"]+)"/)[1];
  const coverPostId = coverPath.split('/').at(-1);
  assert.equal((await post(frontCover, { coverPostId }, { authorization })).status, 400);
  const coverEditor = await (await fetch(url + settings, { headers: { cookie } })).text();
  const coverRevision = coverEditor.match(/name="revision" value="([^"]+)"/)[1];
  const changes = { ...details, revision: coverRevision };
  assert.equal((await post(settings, { ...changes, coverPostId: postPath.split('/').at(-1) }, { cookie })).status, 400);
  assert.equal((await post(settings, { ...changes, coverPostId }, { cookie })).status, 303);
  const staleCover = await post(settings, { ...changes, title: 'Unsaved title', coverPostId }, { cookie });
  assert.equal(staleCover.status, 409);
  const conflict = await staleCover.text();
  assert.ok(conflict.includes(`href="${coverPath}">Member artwork</a>`));
  assert.match(conflict, /value="Unsaved title" readonly/);
  assert.doesNotMatch(conflict, /Save novel details/);
  const staleClear = await post(settings, { ...changes, coverPostId: '' }, { cookie });
  assert.equal(staleClear.status, 409);
  assert.match(await staleClear.text(), /You selected no cover artwork\./);
  const covered = await (await fetch(url + novelPage)).text();
  assert.ok(covered.includes(`src="${coverPath}/image.webp" alt="Member artwork"`));
  assert.equal((await fetch(url + coverPath + '/image.webp')).headers.get('content-type'), 'image/webp');
  assert.equal((await post('/account/profile/withdraw', { id: coverPostId }, { cookie })).status, 303);
  const uncovered = await fetch(url + novelPage);
  assert.equal(uncovered.status, 200);
  assert.doesNotMatch(await uncovered.text(), /Member artwork/);
  assert.equal((await fetch(url + coverPath + '/image.webp')).status, 404);
  assert.equal((await post('/account/profile/withdraw', { id: memberPostId }, { cookie: secondCookie })).status, 404);
  assert.equal((await post(memberPost, comment, { cookie: secondCookie })).status, 303);
  assert.equal((await post(memberPost, { intent: 'close' }, { cookie: secondCookie })).status, 403);
  assert.equal((await post(memberPost, { intent: 'close' }, { cookie })).status, 303);
  assert.equal((await post(memberPost, { intent: 'comment', body: 'A refused reply.' }, { cookie: secondCookie })).status, 409);
  const moderated = await (await fetch(url + memberPost, { headers: { cookie } })).text();
  assert.match(moderated, /Comments are closed/);
  assert.match(moderated, /A &lt;synthetic&gt; comment/);
  assert.doesNotMatch(moderated, /A refused reply|Post comment/);
  const memberComment = moderated.match(/name="id" value="([^"]+)"/)[1];
  assert.equal((await post(memberPost, { intent: 'remove', id: memberComment }, { cookie })).status, 303);

  await stop();
  await start();
  assert.match(await (await fetch(url + memberPost)).text(), /Comments are closed/);
  assert.equal((await post(memberPost, { intent: 'reopen' }, { cookie })).status, 303);
  assert.equal((await post(memberPost, comment, { cookie: secondCookie })).status, 303);
  const page = await (await fetch(url + path, { headers: { cookie } })).text();
  assert.match(page, /A &lt;synthetic&gt; comment/);
  assert.match(page, /href="\/people\/reader-one">Reader &lt;one&gt;/);
  assert.doesNotMatch(page, new RegExp(key));
  const id = page.match(/name="id" value="([^"]+)"/)[1];
  assert.equal((await post(path, { intent: 'remove', id }, { cookie: secondCookie })).status, 404);
  assert.match(await (await fetch(url + postPath)).text(), /A comment on a post/);
  const owner = await login('owner', ownerToken);
  assert.equal((await post(path, { intent: 'remove', id }, { cookie: owner })).status, 303);
  assert.doesNotMatch(await (await fetch(url + path)).text(), /A &lt;synthetic&gt; comment/);
  for (let index = 0; index < 32; index++) {
    assert.equal((await post(path, { intent: 'comment', body: 'Pagination sample ' + index }, { cookie })).status, 303);
  }
  const latest = await (await fetch(url + path)).text();
  const olderPath = latest.match(/href="([^"]+)#discussion">Older comments/)[1];
  const olderPage = () => fetch(url + olderPath, { headers: { cookie: owner } }).then(response => response.text());
  const older = await olderPage();
  assert.ok(older.includes(`action="${olderPath}#discussion"`));
  assert.ok(older.includes(`href="${path}#discussion">Newest comments`));
  const olderIds = [...older.matchAll(/name="id" value="([^"]+)"/g)].map(match => match[1]);
  assert.equal(olderIds.length, 2);
  const removeOlder = { intent: 'remove', id: olderIds[0] };
  assert.equal((await post(olderPath, removeOlder, { cookie: secondCookie })).status, 404);
  assert.equal((await post(olderPath, removeOlder, { cookie: owner })).headers.get('location'), olderPath + '#discussion');
  assert.ok(!(await olderPage()).includes(olderIds[0]));
  assert.ok((await olderPage()).includes(olderIds[1]));
  for (const intent of ['close', 'reopen']) {
    assert.equal((await post(olderPath, { intent }, { cookie: owner })).headers.get('location'), olderPath + '#discussion');
  }
  assert.equal((await post(olderPath, comment, { cookie })).headers.get('location'), path + '#discussion');
  assert.equal((await post(path + '?beforeComment=%2F%2Fother.test', { intent: 'close' }, { cookie: owner })).headers.get('location'), path + '#discussion');
  assert.equal((await post(path, { intent: 'reopen' }, { cookie: owner })).status, 303);
  const otherSession = await login('reader-one', key);
  assert.notEqual(otherSession, cookie);
  assert.equal((await post('/account/sign-out', {}, { cookie, origin: 'https://other.test' })).status, 403);
  assert.equal((await fetch(url + '/account/profile', { headers: { cookie } })).status, 200);
  assert.match((await post('/account/sign-out', {}, { cookie })).headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await fetch(url + '/account/profile', { headers: { cookie } })).status, 401);
  await stop();
  await start();
  assert.equal((await fetch(url + '/account/profile', { headers: { cookie } })).status, 401);
  assert.equal((await fetch(url + '/account/profile', { headers: { cookie: otherSession } })).status, 200);
  const suspension = { intent: 'suspend', handle: 'reader-one' };
  assert.equal((await post('/studio/accounts', suspension, { cookie: secondCookie })).status, 401);
  assert.equal((await post('/studio/accounts', suspension, { authorization })).status, 200);
  assert.equal((await post('/account', { handle: 'reader-one', key })).status, 401);
  assert.equal((await post(path, comment, { cookie })).status, 401);
  for (const hidden of ['/people/reader-one', memberPost, novelPage, novelPage + '/read/sample']) {
    assert.equal((await fetch(url + hidden)).status, 404, hidden);
  }
  assert.doesNotMatch(await (await fetch(url + '/novels')).text(), /An invited novel/);
  assert.doesNotMatch(await (await fetch(url + '/sitemap.xml')).text(), /reader-story/);
  assert.equal((await fetch(url + postPath)).status, 200);
  assert.equal((await post('/studio/accounts', { intent: 'restore', handle: 'reader-one' }, { authorization })).status, 200);
  assert.match(await (await fetch(url + novelPage + '/read/sample')).text(), /Independent member chapter/);
  assert.equal((await fetch(url + memberPost)).status, 200);
  assert.equal((await post(path, comment, { cookie })).status, 401);
  await login('reader-one', key);
  const reset = await post('/studio/accounts', { intent: 'reset', handle: 'reader-one' }, { authorization });
  assert.equal(reset.status, 201);
  const newKey = (await reset.text()).match(/<code>([a-zA-Z0-9_-]{32})<\/code>/)[1];
  assert.equal((await post('/account', { handle: 'reader-one', key })).status, 401);
  assert.equal((await post(path, comment, { cookie })).status, 401);
  const freshCookie = await login('reader-one', newKey);
  const publishedEditor = await (await fetch(url + novelEditor + '?chapter=sample', { headers: { cookie: freshCookie } })).text();
  const publishedRevision = publishedEditor.match(/name="revision" value="([^"]+)"/)[1];
  assert.equal((await post(novelEditor, {
    ...chapter, intent: 'unpublish', revision: publishedRevision
  }, { cookie: freshCookie })).status, 303);
  const retainedPost = await fetch(url + memberPost);
  assert.equal(retainedPost.status, 200);
  assert.doesNotMatch(await retainedPost.text(), /Related novel/);
  assert.equal((await post('/account/profile/withdraw', { id: memberPostId }, { cookie: freshCookie })).status, 303);
  assert.equal((await fetch(url + memberPost)).status, 404);
  assert.equal((await post('/studio/profile/withdraw', { id: ownerPostId }, { authorization })).status, 303);
  const uncoveredHome = await (await fetch(url)).text();
  assert.doesNotMatch(uncoveredHome, /Owner artwork/);
  assert.match(uncoveredHome, /<div class="art-well"><\/div>/);
  assert.doesNotMatch(uncoveredHome, /Space for the author|A cultivation novel/);
});
