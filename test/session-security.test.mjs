import assert from 'node:assert/strict';
import { cp, mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCommunity } from '../community.mjs';
import { createSignInLimit } from '../sign-in-limit.mjs';

test('opaque sessions rotate, expire, revoke, and survive an ordinary process restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-session-security-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let time = 1_800_000_000_000;
  const minute = 60_000;
  const start = () => createCommunity(directory, 'synthetic-owner-key-only-for-this-test', true, { now: () => time });
  let community = start();
  const handle = 'reader-one';
  const key = await community.invite(handle, 'Reader');
  const first = (await community.authenticate(handle, key)).split(';')[0];
  assert.match(first, /^__Host-booksite-member=[A-Za-z0-9_-]{43}$/);
  const sessionDirectory = join(directory, '.community', 'sessions');
  const [record] = await readdir(sessionDirectory);
  assert.match(record, /^[a-f0-9]{64}\.json$/);
  assert.ok(!(await readFile(join(sessionDirectory, record), 'utf8')).includes(first.split('=')[1]));
  assert.equal(await community.session(first + '; ' + first), null);
  const rotated = (await community.authenticate(handle, key, first)).split(';')[0];
  assert.notEqual(rotated, first);
  assert.equal(await community.session(first), null);
  community = start();
  assert.equal((await community.session(rotated)).handle, handle);
  time += 29 * minute;
  assert.equal((await community.session(rotated)).handle, handle);
  time += 30 * minute;
  assert.equal(await community.session(rotated), null);

  const active = (await community.authenticate(handle, key)).split(';')[0];
  for (let step = 0; step < 24; step++) {
    time += 29 * minute;
    assert.equal((await community.session(active)).handle, handle);
  }
  time += 24 * minute;
  assert.equal(await community.session(active), null);
  const signedOut = (await community.authenticate(handle, key)).split(';')[0];
  assert.match(await community.endSession(signedOut), /Max-Age=0/);
  assert.equal(await start().session(signedOut), null);
  const beforeReset = (await community.authenticate(handle, key)).split(';')[0];
  const replacement = await community.reset(handle);
  assert.equal(await community.session(beforeReset), null);
  assert.equal(await community.authenticate(handle, key), null);
  assert.ok(await community.authenticate(handle, replacement));
});

test('rotating the owner key after restoring a snapshot invalidates sessions present in the backup', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-session-restore-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const live = join(directory, 'live');
  const backup = join(directory, 'backup');
  const oldOwnerKey = 'synthetic-owner-key-before-restoring';
  const newOwnerKey = 'synthetic-owner-key-after-restoring';
  const now = () => 1_800_000_000_000;
  const community = createCommunity(live, oldOwnerKey, true, { now });
  const handle = 'reader-one';
  const memberKey = await community.invite(handle, 'Reader');
  const cookie = (await community.authenticate(handle, memberKey)).split(';')[0];
  await cp(live, backup, { recursive: true });
  await community.endSession(cookie);
  assert.equal(await community.session(cookie), null);
  assert.equal((await createCommunity(backup, oldOwnerKey, true, { now }).session(cookie)).handle, handle);
  const restored = createCommunity(backup, newOwnerKey, true, { now });
  assert.equal(await restored.session(cookie), null);
  assert.ok(await restored.authenticate(handle, memberKey));
});

test('sign-in throttling bounds per-handle attempts and memory for distinct anonymous handles', () => {
  let time = 100_000;
  const limit = createSignInLimit({ now: () => time });
  for (let attempt = 0; attempt < 10; attempt++) assert.equal(limit.attempt('reader'), 0);
  assert.equal(limit.attempt('reader'), 300);
  assert.equal(limit.attempt('different'), 0);
  for (let attempt = 0; attempt < 289; attempt++) assert.equal(limit.attempt('unknown-' + attempt), 0);
  assert.equal(limit.attempt('fresh'), 300);
  time += 5 * 60_000;
  assert.equal(limit.attempt('reader'), 0);
});
