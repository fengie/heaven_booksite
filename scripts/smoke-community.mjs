import assert from 'node:assert/strict';

const [mode, address, origin] = process.argv.slice(2);
assert.ok(mode === 'seed' || mode === 'verify');
assert.match(address, /^http:\/\/127\.0\.0\.1:[0-9]+$/);
assert.match(origin, /^https:\/\/booksite-smoke\.example\.test$/);
const owner = process.env.BOOKSITE_OWNER_TOKEN;
const authorization = 'Basic ' + Buffer.from('owner:' + owner).toString('base64');
const handle = 'synthetic-reader';
const bookPath = '/novels/synthetic-reader-novel';
const chapterPath = bookPath + '/read/first';
const profilePath = '/people/' + handle;
const note = 'Synthetic discussion survives storage restore.';
const title = 'Synthetic member chapter';
const picture = 'Synthetic booksite image';

const post = (path, fields, headers = {}) => fetch(address + path, {
  method: 'POST', redirect: 'manual', headers: { origin, ...headers },
  body: fields instanceof FormData ? fields : new URLSearchParams(fields),
  signal: AbortSignal.timeout(5000)
});
const get = (path, headers = {}) => fetch(address + path, { headers, signal: AbortSignal.timeout(5000) });
const text = async (path, headers) => {
  const response = await get(path, headers);
  assert.equal(response.status, 200, path);
  return response.text();
};
async function signIn(key) {
  const response = await post('/account', { handle, key });
  assert.equal(response.status, 303);
  const cookie = response.headers.get('set-cookie') ?? '';
  assert.ok(cookie.startsWith('__Host-booksite-member=') && cookie.includes('HttpOnly') && cookie.includes('Secure'));
  return { cookie: cookie.split(';')[0] };
}

if (mode === 'seed') {
  const invited = await post('/studio/accounts', { handle, name: 'Synthetic Reader' }, { authorization });
  assert.equal(invited.status, 201);
  const key = (await invited.text()).match(/<code>([a-zA-Z0-9_-]{32})<\/code>/)?.[1];
  assert.ok(key);
  const headers = await signIn(key);
  const novel = await post('/account/novels', {
    slug: 'synthetic-reader-novel', title: 'Synthetic Reader Novel', synopsis: 'A synthetic storage fixture.'
  }, headers);
  assert.equal(novel.status, 303);
  const editor = novel.headers.get('location');
  assert.equal(editor, '/account/novels/synthetic-reader-novel');
  assert.equal((await post(editor, {
    number: '1', slug: 'first', title, body: 'Synthetic reader manuscript.', intent: 'publish', revision: ''
  }, headers)).status, 303);
  assert.equal((await post(chapterPath, { intent: 'comment', body: note }, headers)).status, 303);
  const form = new FormData();
  form.set('body', 'A synthetic photo post.');
  form.set('alt', picture);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEElEQVQImWNotzWGIAY4CwA78AXLRVMz2wAAAABJRU5ErkJggg==';
  form.set('image', new File([Buffer.from(png, 'base64')], 'synthetic.png', { type: 'image/png' }));
  assert.equal((await post('/account/profile/posts', form, headers)).status, 303);
  const photo = (await text(profilePath)).match(/href="(\/people\/synthetic-reader\/posts\/[^"]+)"/)?.[1];
  assert.ok(photo);
  assert.equal((await post(chapterPath, { intent: 'close' }, headers)).status, 303);
  assert.equal((await post('/studio/accounts', { intent: 'suspend', handle }, { authorization })).status, 200);
  // The orchestrating shell captures this ephemeral test credential, without logging it.
  process.stdout.write(JSON.stringify({ key, photo, staleCookie: headers.cookie }));
} else {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { key, photo, staleCookie } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  assert.equal((await post('/account', { handle, key })).status, 401);
  for (const path of [profilePath, bookPath, chapterPath, photo, photo + '/image.webp']) {
    assert.equal((await get(path)).status, 404, path);
  }
  assert.equal((await post('/studio/accounts', { intent: 'restore', handle }, { authorization })).status, 200);
  assert.doesNotMatch(await text('/account', { cookie: staleCookie }), /Signed in as/);
  const headers = await signIn(key);
  assert.match(await text('/account', headers), /Signed in as/);
  const profile = await text(profilePath);
  assert.match(profile, /Synthetic Reader Novel/);
  assert.ok(profile.includes(photo));
  const chapter = await text(chapterPath);
  assert.ok(chapter.includes(title) && chapter.includes(note));
  assert.match(chapter, /Comments are closed/);
  assert.ok(!chapter.includes(key) && !profile.includes(key));
  assert.equal((await post(chapterPath, { intent: 'reopen' }, headers)).status, 303);
  assert.doesNotMatch(await text(chapterPath), /Comments are closed/);
  assert.ok((await text(photo)).includes(picture));
  const asset = await get(photo + '/image.webp');
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get('content-type'), 'image/webp');
  const bytes = Buffer.from(await asset.arrayBuffer());
  assert.equal(bytes.toString('ascii', 8, 12), 'WEBP');
  console.log('Booksite restored suspension and discussion settings, along with the invited account, novel, comment and photo.');
}
