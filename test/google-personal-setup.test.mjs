import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBooksite } from '../server.mjs';
import { DRIVE_READONLY, googleCallbackUri, parseGoogleWebClient } from '../document-sources/google-authorization.mjs';

const origin = 'https://migration.example.test';
const callback = origin + '/studio/novels?view=drive-callback';
const clientId = '123-fixture.apps.googleusercontent.com';
const clientSecret = 'synthetic-secret-not-a-real-credential';
const base = '/studio/novels?view=';
const credentials = {
  web: { client_id: clientId, client_secret: clientSecret, redirect_uris: [callback],
    auth_uri: 'https://accounts.google.com/o/oauth2/auth', token_uri: 'https://oauth2.googleapis.com/token' }
};

test('downloaded Google web client requires exact trusted callback and never controls provider endpoints', () => {
  assert.equal(googleCallbackUri(origin), callback);
  for (const bad of ['http://migration.example.test', origin + '/path', origin + '?x=1', 'https://user@migration.example.test'])
    assert.equal(googleCallbackUri(bad), null);
  assert.deepEqual(parseGoogleWebClient(JSON.stringify(credentials), origin), { clientId, clientSecret });
  const malicious = structuredClone(credentials);
  malicious.web.token_uri = 'https://untrusted.example.test/collect';
  assert.deepEqual(parseGoogleWebClient(JSON.stringify(malicious), origin), { clientId, clientSecret });
  assert.throws(() => parseGoogleWebClient(JSON.stringify({ installed: credentials.web }), origin),
    { code: 'DRIVE_CONFIG_INVALID' });
  assert.throws(() => parseGoogleWebClient(JSON.stringify(credentials), 'https://other.example.test'),
    { code: 'DRIVE_REDIRECT_MISMATCH' });
  assert.throws(() => parseGoogleWebClient('x'.repeat(32769), origin), { code: 'DRIVE_CONFIG_INVALID' });
});

async function fixture(t, googleDrive) {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-personal-oauth-'));
  const ownerToken = 'synthetic-owner-token-for-personal-setup-test';
  const authorization = 'Basic ' + Buffer.from('owner:' + ownerToken).toString('base64');
  const server = createBooksite({ directory, ownerToken, origin, googleDrive });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const address = 'http://127.0.0.1:' + server.address().port;
  const get = (view, headers = { authorization }) => fetch(address + base + view, { headers, redirect: 'manual' });
  const post = (view, body, headers = { authorization, origin }) => fetch(address + base + view, {
    method: 'POST', body: body instanceof FormData ? body : new URLSearchParams(body),
    headers, redirect: 'manual',
  });
  const upload = (data = credentials) => {
    const form = new FormData();
    form.append('oauth', new Blob([JSON.stringify(data)], { type: 'application/json' }), 'client.json');
    return form;
  };
  return { directory, authorization, get, post, upload };
}

test('owner can load a temporary client, authorize with fixed endpoints, and remove it without persisting secrets', async t => {
  let clock = 0, exchanges = 0;
  const f = await fixture(t, { now: () => clock, fetchImpl: async (url, options) => {
    assert.equal(String(url), 'https://oauth2.googleapis.com/token');
    assert.equal(options.body.get('client_id'), clientId);
    assert.equal(options.body.get('client_secret'), clientSecret);
    assert.equal(options.body.get('redirect_uri'), callback);
    exchanges++;
    return new Response(JSON.stringify({ access_token: 'synthetic-token', expires_in: 3600,
      token_type: 'Bearer', scope: DRIVE_READONLY }));
  } });
  const start = await f.get('bulk-sources');
  assert.equal(start.status, 200);
  const html = await start.text();
  assert.match(html, /Open Google Personal mode setup/);
  assert.ok(html.includes(callback));
  assert.equal((await f.get('drive-setup')).status, 405);
  assert.equal((await f.post('drive-setup', f.upload(), { origin })).status, 401);
  assert.equal((await f.post('drive-setup', f.upload(), { authorization: f.authorization, origin: 'https://other.example.test' })).status, 403);
  const wrong = { web: { ...credentials.web, redirect_uris: ['https://other.example.test/callback'] } };
  assert.equal((await f.post('drive-setup', f.upload(wrong))).status, 400);
  const loaded = await f.post('drive-setup', f.upload());
  assert.equal(loaded.status, 200);
  assert.equal(loaded.headers.get('cache-control'), 'no-store');
  const cookie = loaded.headers.get('set-cookie').split(';')[0];
  const page = await loaded.text();
  assert.ok(!page.includes(clientSecret));
  const link = page.match(/href="(https:\/\/accounts\.google\.com[^"]+)"/)?.[1];
  assert.ok(link);
  const state = new URL(link.replaceAll('&amp;', '&')).searchParams.get('state');
  assert.equal((await f.post('drive-setup', f.upload())).status, 409);
  const finish = await f.get('drive-callback&state=' + state + '&code=fixture-code', { authorization: f.authorization, cookie });
  assert.equal(finish.status, 303);
  assert.equal(exchanges, 1);
  const session = finish.headers.get('set-cookie').split(';')[0];
  const headers = { authorization: f.authorization, cookie: session };
  assert.match(await (await f.get('bulk-sources', headers)).text(), /Connected for this short-lived browser session/);
  assert.equal((await f.post('drive-clear-setup', {}, { ...headers, origin })).status, 303);
  const cleared = await f.get('bulk-sources', headers);
  assert.match(await cleared.text(), /Open Google Personal mode setup/);
  assert.equal((await f.post('drive-connect', {}, { ...headers, origin })).status, 400);
  assert.equal(exchanges, 1);
  assert.deepEqual(await readdir(f.directory), []);
  const next = await f.post('drive-setup', f.upload());
  assert.equal(next.status, 200);
  clock += 2 * 60 * 60 * 1000 + 1;
  assert.match(await (await f.get('bulk-sources')).text(), /Open Google Personal mode setup/);
});

test('temporary setup cannot override an existing host-managed client', async t => {
  const f = await fixture(t, { clientId: 'host-client', clientSecret: 'host-secret' });
  assert.doesNotMatch(await (await f.get('bulk-sources')).text(), /Open Google Personal mode setup/);
  assert.equal((await f.post('drive-setup', f.upload())).status, 409);
  assert.equal((await f.post('drive-clear-setup', {})).status, 409);
  const started = await f.post('drive-connect', {});
  assert.equal(started.status, 200);
  assert.match(await started.text(), /client_id=host-client/);
});
