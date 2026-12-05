import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const runtime = fileURLToPath(new URL('../scripts/h1-runtime.sh', import.meta.url));
const linux = { skip: process.platform !== 'linux' };

test('H1 runtime refuses unknown modes and unpinned revisions before reading the host', linux, () => {
  for (const args of [[], ['status', 'a'.repeat(40)], ['apply', 'main'], ['verify', 'b'.repeat(39)]]) {
    const result = spawnSync('/bin/bash', [runtime, ...args], { encoding: 'utf8' });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
  }
});
