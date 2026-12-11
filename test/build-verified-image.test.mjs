import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/build-verified-image.sh', import.meta.url));
const revision = 'a'.repeat(40);

test('image verification removes its own archive, while release retains the tested bytes', {
  skip: process.platform !== 'linux'
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-verify-archive-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = join(directory, 'bin');
  const archives = join(directory, 'archives');
  const trace = join(directory, 'docker-trace');
  await mkdir(bin);
  await mkdir(archives);
  const fixture = (name, script) => writeFile(join(bin, name), '#!/bin/sh\n' + script, { mode: 0o700 });
  await Promise.all([
    fixture('git', 'printf "%s\\n" "$GITHUB_SHA"\n'),
    fixture('docker', 'printf "%s\\n" "$*" >> "$BOOKSITE_DOCKER_TRACE"\ncase "$1:$2" in\nimage:save) printf "image-fixture" ;;\nimage:load) gzip -t "$4" ;;\nimage:inspect) printf "sha256:fixture" ;;\nesac\n'),
    fixture('node', 'exit "${BOOKSITE_TEST_SMOKE_STATUS:-0}"\n'),
    fixture('bash', 'exit 0\n')
  ]);
  await writeFile(join(archives, 'unrelated.tar.gz'), 'keep');
  const run = (args = [], smokeStatus = '0') => spawnSync('/bin/bash', [script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: bin + ':' + process.env.PATH, GITHUB_SHA: revision,
      RUNNER_TEMP: archives, BOOKSITE_TEST_SMOKE_STATUS: smokeStatus, BOOKSITE_DOCKER_TRACE: trace }
  });
  assert.equal(run().status, 0);
  assert.deepEqual(await readdir(archives), ['unrelated.tar.gz']);
  assert.equal(run([], '7').status, 7);
  assert.deepEqual(await readdir(archives), ['unrelated.tar.gz']);
  const verification = (await readFile(trace, 'utf8')).trim().split('\n');
  const tags = verification.filter(line => line.startsWith('build ')).map(line => line.split(' -t ')[1].split(' ')[0]);
  assert.equal(tags.length, 2);
  assert.notEqual(tags[0], tags[1]);
  for (const tag of tags) {
    assert.ok(tag.startsWith('heaven-booksite:verify-' + revision + '-'));
    assert.equal(verification.filter(line => line === 'image rm --no-prune ' + tag).length, 2);
  }
  assert.equal(verification.some(line => line.includes('heaven-booksite:sha-' + revision)), false);
  assert.equal(run(['--invalid']).status, 2);
  assert.equal(run(['--retain-archive']).status, 0);
  assert.equal(gunzipSync(await readFile(join(archives, 'booksite-image.tar.gz'))).toString(), 'image-fixture');
  assert.equal(await readFile(join(archives, 'unrelated.tar.gz'), 'utf8'), 'keep');
});
