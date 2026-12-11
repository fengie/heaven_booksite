import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readOwnerToken } from '../server.mjs';

test('Booksite reads exactly one bounded owner credential without reporting its path or contents', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-deployment-secret-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'owner-key');
  const token = 'synthetic-owner-credential-for-file-tests';
  for (const ending of ['', '\n', '\r\n']) {
    await writeFile(file, token + ending, { mode: 0o600 });
    assert.equal(await readOwnerToken({ BOOKSITE_OWNER_TOKEN_FILE: file }), token);
  }
  assert.equal(await readOwnerToken({ BOOKSITE_OWNER_TOKEN: token }), token);
  await assert.rejects(readOwnerToken({ BOOKSITE_REQUIRE_OWNER_TOKEN: 'true' }), /credential is required/);
  if (process.platform !== 'win32') {
    await chmod(file, 0o644);
    await assert.rejects(readOwnerToken({ BOOKSITE_OWNER_TOKEN_FILE: file }), /unreadable or invalid/);
    await chmod(file, 0o600);
  }
  await assert.rejects(readOwnerToken({ BOOKSITE_OWNER_TOKEN_FILE: file, BOOKSITE_OWNER_TOKEN: token }), /only one/);
  await assert.rejects(readOwnerToken({ BOOKSITE_OWNER_TOKEN_FILE: 'owner-key' }), /absolute path/);
  await writeFile(file, token + '\n' + 'z'.repeat(130));
  for (const invalid of [directory, join(directory, 'missing'), file]) {
    await assert.rejects(readOwnerToken({ BOOKSITE_OWNER_TOKEN_FILE: invalid }), {
      message: 'The Booksite owner credential file is unreadable or invalid.',
    });
  }
  for (const invalid of [token + '\n\n', ' ' + token, 'short']) {
    await writeFile(file, invalid);
    await assert.rejects(readOwnerToken({ BOOKSITE_OWNER_TOKEN_FILE: file }), /unreadable or invalid/);
  }
});
