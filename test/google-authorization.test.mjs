import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createDriveAuthorization, DRIVE_READONLY } from '../document-sources/google-authorization.mjs';

const base = { clientId: 'fixture-client', clientSecret: 'fixture-secret', origin: 'https://booksite.example' };
const cookieHeader = response => response.cookie.split(';')[0];
const callback = (start, extra = { code: 'fixture-code' }) => new URLSearchParams({
  state: new URL(start.location).searchParams.get('state'), ...extra,
});
const token = (overrides = {}) => new Response(JSON.stringify({
  access_token: 'fixture-access', token_type: 'Bearer', expires_in: 3600,
  scope: DRIVE_READONLY, ...overrides,
}));

test('OAuth start uses fixed HTTPS callback, read-only scope, state and PKCE; completion rotates session', async () => {
  let request;
  const auth = createDriveAuthorization({ ...base, fetchImpl: async (url, options) => {
    request = { url, options }; return token();
  } });
  const start = auth.start('');
  const url = new URL(start.location);
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://booksite.example/studio/novels?view=drive-callback');
  assert.equal(url.searchParams.get('scope'), DRIVE_READONLY);
  assert.equal(url.searchParams.get('access_type'), 'online');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.match(start.cookie, /HttpOnly; Secure; SameSite=Lax/);
  assert.equal(auth.accessToken(cookieHeader(start)), null);
  const finish = await auth.complete(callback(start), cookieHeader(start));
  assert.equal(request.url, 'https://oauth2.googleapis.com/token');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.redirect, 'error');
  const verifier = request.options.body.get('code_verifier');
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), url.searchParams.get('code_challenge'));
  assert.equal(request.options.body.get('client_secret'), base.clientSecret);
  assert.equal(auth.accessToken(cookieHeader(start)), null);
  assert.notEqual(cookieHeader(start), cookieHeader(finish));
  assert.equal(auth.accessToken(cookieHeader(finish)), 'fixture-access');
  assert.ok(!finish.cookie.includes('fixture-access'));
  assert.match(auth.disconnect(cookieHeader(finish)), /Max-Age=0/);
  assert.equal(auth.accessToken(cookieHeader(finish)), null);
});

test('state is bound to the initiating browser and consumed exactly once', async () => {
  let exchanges = 0;
  const auth = createDriveAuthorization({ ...base, fetchImpl: async () => { exchanges++; return token(); } });
  const first = auth.start('');
  const second = auth.start('');
  await assert.rejects(auth.complete(callback(first), cookieHeader(second)), { code: 'DRIVE_STATE_INVALID' });
  await auth.complete(callback(first), cookieHeader(first));
  await assert.rejects(auth.complete(callback(first), cookieHeader(first)), { code: 'DRIVE_STATE_INVALID' });
  assert.equal(exchanges, 1);
});

test('disconnect or reconnect invalidates an in-progress authorization for that browser', async () => {
  for (const replace of [false, true]) {
    const delayed = Promise.withResolvers();
    const auth = createDriveAuthorization({ ...base, fetchImpl: async (_url, options) =>
      options.body.get('code') === 'delayed' ? delayed.promise : token() });
    const first = auth.start('');
    const header = cookieHeader(first);
    const completion = auth.complete(callback(first, { code: 'delayed' }), header);
    const rejected = assert.rejects(completion, { code: 'DRIVE_STATE_INVALID' });
    await assert.rejects(auth.complete(callback(first), header), { code: 'DRIVE_STATE_INVALID' });
    const other = replace ? auth.start(header) : auth.start('');
    if (!replace) assert.match(auth.disconnect(header), /Max-Age=0/);
    const granted = await auth.complete(callback(other), cookieHeader(other));
    delayed.resolve(token());
    await rejected;
    assert.equal(auth.accessToken(header), null);
    assert.equal(auth.accessToken(cookieHeader(granted)), 'fixture-access');
  }
});

test('disconnect with the original cookie also invalidates a completed authorization', async () => {
  const auth = createDriveAuthorization({ ...base, fetchImpl: async () => token() });
  const first = auth.start('');
  const other = auth.start('');
  const completed = await auth.complete(callback(first), cookieHeader(first));
  const unrelated = await auth.complete(callback(other), cookieHeader(other));
  assert.equal(auth.accessToken(cookieHeader(completed)), 'fixture-access');

  // The disconnect arrived before the browser received the rotated cookie.
  assert.match(auth.disconnect(cookieHeader(first)), /Max-Age=0/);
  assert.equal(auth.accessToken(cookieHeader(completed)), null);
  assert.equal(auth.accessToken(cookieHeader(unrelated)), 'fixture-access');
});

test('denied consent, expired state, duplicate callback parameters and missing configuration fail closed', async () => {
  let clock = 0;
  const auth = createDriveAuthorization({ ...base, now: () => clock, fetchImpl: async () => assert.fail('Unexpected exchange') });
  const denied = auth.start('');
  await assert.rejects(auth.complete(callback(denied, { error: 'access_denied' }), cookieHeader(denied)),
    { code: 'DRIVE_CONSENT_DENIED' });
  await assert.rejects(auth.complete(callback(denied), cookieHeader(denied)), { code: 'DRIVE_STATE_INVALID' });
  const duplicate = auth.start('');
  const p = callback(duplicate); p.append('state', p.get('state'));
  await assert.rejects(auth.complete(p, cookieHeader(duplicate)), { code: 'DRIVE_STATE_INVALID' });
  const expired = auth.start('');
  clock += 600001;
  await assert.rejects(auth.complete(callback(expired), cookieHeader(expired)), { code: 'DRIVE_STATE_INVALID' });
  assert.throws(() => createDriveAuthorization().start(''), { code: 'DRIVE_NOT_CONFIGURED' });
  assert.throws(() => createDriveAuthorization({ ...base, origin: 'http://booksite.example' }), { code: 'DRIVE_CONFIG_INVALID' });
});

test('rejects broader or missing token scopes and sanitizes provider failures', async () => {
  for (const scope of [DRIVE_READONLY + ' https://www.googleapis.com/auth/drive', undefined]) {
    const auth = createDriveAuthorization({ ...base, fetchImpl: async () => token({ scope }) });
    const started = auth.start('');
    await assert.rejects(auth.complete(callback(started), cookieHeader(started)), { code: 'DRIVE_SCOPE_MISMATCH' });
    assert.equal(auth.accessToken(cookieHeader(started)), null);
  }
  const auth = createDriveAuthorization({ ...base, fetchImpl: async () =>
    new Response('private provider diagnostic', { status: 400 }) });
  const started = auth.start('');
  await assert.rejects(auth.complete(callback(started), cookieHeader(started)), error =>
    error.code === 'DRIVE_TOKEN_EXCHANGE_FAILED' && !error.message.includes('private'));
});

test('access token expiry removes the cached grant', async () => {
  let clock = 0;
  const auth = createDriveAuthorization({ ...base, now: () => clock,
    fetchImpl: async () => token({ expires_in: 30 }) });
  const started = auth.start('');
  const finished = await auth.complete(callback(started), cookieHeader(started));
  assert.equal(auth.accessToken(cookieHeader(finished)), 'fixture-access');
  clock += 30001;
  assert.equal(auth.accessToken(cookieHeader(finished)), null);
});
