import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { createProfile } from '../profile.mjs';
import { createBooksite } from '../server.mjs';

test('the owner publishes and withdraws a profile photo with public metadata removed', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-profile-'));
  const ownerToken = 'synthetic-owner-token-for-test-only-1234';
  const authorization = 'Basic ' + Buffer.from('owner:' + ownerToken).toString('base64');
  const origin = 'https://profile.example.test';
  let server, url;
  async function start() {
    server = createBooksite({ directory, origin, ownerToken });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    url = 'http://127.0.0.1:' + server.address().port;
  }
  const stop = () => new Promise(resolve => server.close(resolve));
  t.after(async () => {
    if (server?.listening) await stop();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const post = (path, body, headers = { authorization, origin }) =>
    fetch(url + '/studio/profile/' + path, { method: 'POST', redirect: 'manual', body, headers });
  const upload = (file, alt = 'A synthetic tile') => {
    const form = new FormData();
    form.set('body', 'Gallery <caption>');
    form.set('alt', alt);
    form.set('image', file);
    return form;
  };
  await start();
  const jpeg = await sharp({ create: { width: 1800, height: 900, channels: 3, background: '#873d33' } })
    .withExif({ IFD0: { Copyright: 'Synthetic private metadata' } }).jpeg().toBuffer();
  const file = new File([jpeg], 'sample.jpg', { type: 'image/jpeg' });
  const spoof = new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], 'fake.jpg', { type: 'image/jpeg' });
  assert.equal((await post('posts', upload(file), { origin })).status, 401);
  assert.equal((await post('posts', upload(file), { authorization, origin: 'https://elsewhere.test' })).status, 403);
  assert.equal((await post('posts', upload(file, ''))).status, 400);
  assert.equal((await post('posts', upload(spoof))).status, 400);
  assert.equal((await post('bio', new URLSearchParams({ body: 'A <synthetic> profile.' }))).status, 303);
  assert.equal((await post('posts', upload(file))).status, 303);
  await stop();
  await start();
  const profile = await (await fetch(url + '/profile')).text();
  assert.match(profile, /A &lt;synthetic&gt; profile/);
  const path = profile.match(/href="(\/profile\/posts\/[^"]+)"/)[1];
  const gallery = await (await fetch(url + '/profile?view=photos')).text();
  assert.match(gallery, /href="\/profile\?view=photos" aria-current="page"/);
  assert.ok(gallery.includes(path));
  const rendered = await (await fetch(url + path)).text();
  assert.match(rendered, /Gallery &lt;caption&gt;/);
  assert.match(rendered, /alt="A synthetic tile"/);
  const response = await fetch(url + path + '/image.webp');
  assert.equal(response.headers.get('content-type'), 'image/webp');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const bytes = Buffer.from(await response.arrayBuffer());
  const image = await sharp(bytes).metadata();
  assert.deepEqual([image.format, image.width, image.height], ['webp', 1600, 800]);
  assert.equal(image.exif, undefined);
  const id = path.split('/').at(-1);
  const edit = url + '/studio/profile/posts/' + id;
  assert.equal((await fetch(edit)).status, 401);
  assert.match(await (await fetch(edit, { headers: { authorization } })).text(), /Gallery &lt;caption&gt;/);
  const changes = new URLSearchParams({ body: 'Corrected caption', alt: 'Updated image description', revision: '' });
  assert.equal((await post('posts/' + id, changes, { authorization, origin: 'https://elsewhere.test' })).status, 403);
  const [one, two] = await Promise.all([post('posts/' + id, changes), post('posts/' + id, changes)]);
  assert.deepEqual([one.status, two.status].sort(), [303, 409]);
  assert.match(await (one.status === 409 ? one : two).text(), /Corrected caption/);
  const edited = await (await fetch(url + path)).text();
  assert.match(edited, /Corrected caption/);
  assert.match(edited, /alt="Updated image description"/);
  assert.deepEqual(Buffer.from(await (await fetch(url + path + '/image.webp')).arrayBuffer()), bytes);
  assert.equal((await post('withdraw', new URLSearchParams({ id }))).status, 303);
  assert.equal((await post('posts/' + id, changes)).status, 404);
  assert.equal((await fetch(url + path)).status, 404);
  assert.equal((await fetch(url + path + '/image.webp')).status, 404);
  const textOnly = upload(new File([], ''), '');
  textOnly.set('body', 'A text-only post.');
  assert.equal((await post('posts', textOnly)).status, 303);
  assert.match(await (await fetch(url + '/profile')).text(), /A text-only post/);
  const filtered = await (await fetch(url + '/profile?view=photos')).text();
  assert.match(filtered, /No photos published yet/);
  assert.doesNotMatch(filtered, /A text-only post|Corrected caption/);
});

test('photo pagination filters withdrawn and text posts before choosing a cursor', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-gallery-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const store = createProfile(directory, 'synthetic-member');
  const media = { bytes: 'synthetic', width: 6, height: 4 };
  for (let index = 0; index < 25; index++) {
    await store.publish(`Photo ${index}`, 'A test tile', media);
  }
  const withdrawn = await store.publish('Withdrawn photo', 'A test tile', media);
  assert.equal(await store.withdraw(withdrawn), true);
  await store.publish('Text only', '', null);
  const first = await store.list({ photosOnly: true });
  assert.equal(first.items.length, 24);
  assert.equal(first.next, first.items.at(-1).id);
  const last = await store.list({ photosOnly: true, before: first.next });
  assert.equal(last.items.length, 1);
  assert.equal(last.next, null);
  const posts = [...first.items, ...last.items];
  assert.equal(new Set(posts.map(post => post.id)).size, 25);
  assert.ok(posts.every(post => /^Photo \d+$/.test(post.body) && post.media.bytes === undefined));
});

test('a competing edit cannot republish a withdrawn member post', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-post-edit-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const first = createProfile(directory, 'synthetic-member');
  const second = createProfile(directory, 'synthetic-member');
  const id = await first.publish('Original caption', '', null);
  const withdrawal = first.withdraw(id);
  const edit = second.edit(id, { body: 'Competing edit', alt: '', revision: '' });
  assert.deepEqual(await Promise.all([withdrawal, edit]), [true, 'missing']);
  assert.equal((await second.get(id)).published, false);
  assert.deepEqual((await second.list()).items, []);
});

test('warm photo listings pick up edits and withdrawals from another profile instance', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-gallery-refresh-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const reader = createProfile(directory, 'synthetic-member');
  const writer = createProfile(directory, 'synthetic-member');
  const media = { bytes: 'synthetic', width: 6, height: 4 };
  const id = await writer.publish('First caption', 'A test tile', media);
  const first = (await reader.list({ photosOnly: true })).items[0];
  first.media.width = 999;
  assert.equal((await reader.list({ photosOnly: true })).items[0].media.width, media.width);
  assert.equal(await writer.edit(id, { body: 'Fresh caption', alt: 'A test tile', revision: '' }), 'saved');
  assert.equal((await reader.list({ photosOnly: true })).items[0].body, 'Fresh caption');
  assert.deepEqual((await reader.get(id)).media, media);
  assert.equal(await writer.withdraw(id), true);
  assert.deepEqual((await reader.list({ photosOnly: true })).items, []);
  assert.equal((await reader.list({ includeWithdrawn: true })).items[0].published, false);
});

test('profile upload capacity rejects extra uploads and releases a disconnected slot', { timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-upload-capacity-'));
  const ownerToken = 'synthetic-owner-capacity-test-12345';
  const authorization = 'Basic ' + Buffer.from('owner:' + ownerToken).toString('base64');
  const origin = 'https://profile.example.test';
  const server = createBooksite({ directory, origin, ownerToken });
  const pending = [];
  t.after(async () => {
    for (const client of pending) client.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const home = 'http://127.0.0.1:' + server.address().port;
  const url = home + '/studio/profile/posts';
  const holdUpload = async () => {
    const received = once(server, 'request');
    const client = request(url, { method: 'POST', headers: {
      authorization, origin, 'Content-Type': 'multipart/form-data; boundary=synthetic', 'Content-Length': '64'
    } });
    client.on('error', () => {});
    pending.push(client);
    client.flushHeaders();
    const [incoming] = await received;
    return { client, incoming };
  };
  const first = await holdUpload();
  await holdUpload();
  const publish = () => {
    const form = new FormData();
    form.set('body', 'Synthetic caption after disconnect');
    form.set('alt', '');
    form.set('image', new File([], ''));
    return fetch(url, { method: 'POST', redirect: 'manual', headers: { authorization, origin }, body: form });
  };
  const busy = await publish();
  assert.equal(busy.status, 503);
  assert.match(await busy.text(), /Uploads are busy/);
  assert.equal((await fetch(home + '/profile')).status, 200);
  const closed = new Promise(resolve => first.incoming.once('close', resolve));
  first.client.destroy();
  await closed;
  assert.equal((await publish()).status, 303);
  assert.match(await (await fetch(home + '/profile')).text(), /Synthetic caption after disconnect/);
});
