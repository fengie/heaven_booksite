import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const oldSha = 'a'.repeat(40);
const newSha = 'b'.repeat(40);
const command = fileURLToPath(new URL('../scripts/rollout-compose.sh', import.meta.url));

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'booksite-compose-rollout-'));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const operations = join(directory, 'operations');
  const state = join(directory, 'state');
  const lockDir = join(directory, 'heaven-booksite');
  mkdirSync(lockDir);
  writeFileSync(state, 'heaven-booksite:sha-' + oldSha);
  writeFileSync(operations, '');
  const stub = (name, body) => writeFileSync(join(directory, name), '#!/bin/bash\nset -euo pipefail\n' + body, { mode: 0o700 });
  stub('node', `
case "$1" in
  */import-verified-image.mjs) printf 'heaven-booksite:sha-%s\\n' "$3";;
  */check-deployed-revision.mjs) test "$(cat "$FIXTURE_STATE")" = "heaven-booksite:sha-$3";;
  *) exit 2;;
esac
`);
  stub('docker', `
case "$1 $2" in
  "compose -f")
    case "$6" in
      ps) printf 'aaaaaaaaaaaa\\n';;
      up) printf '%s\\n' "$BOOKSITE_IMAGE" >> "$FIXTURE_OPERATIONS"
          printf '%s' "$BOOKSITE_IMAGE" > "$FIXTURE_STATE";;
      *) exit 2;;
    esac;;
  "image inspect") printf '%s\\n' "${"$"}{!#}";;
  "inspect --format")
    case "$3" in
      '{{.Image}}') cat "$FIXTURE_STATE";;
      *) printf '%s\\n' "$FIXTURE_MOUNT";;
    esac;;
  *) exit 2;;
esac
`);
  stub('curl', `test "$(cat "$FIXTURE_STATE")" != "$FIXTURE_UNHEALTHY_IMAGE"\n`);
  return {
    run(overrides = {}, holdLock = false) {
      const args = ['bash', command, 'next.tar.gz', newSha, 'previous.tar.gz', oldSha];
      const invocation = holdLock ? ['flock', join(lockDir, 'fixture.lock'), ...args] : args;
      return spawnSync(invocation[0], invocation.slice(1), {
        encoding: 'utf8', timeout: 10000,
        env: {
          ...process.env, PATH: directory + ':' + process.env.PATH,
          BOOKSITE_ORIGIN: 'https://rollout.example.test', BOOKSITE_OWNER_TOKEN: 'x'.repeat(32),
          BOOKSITE_CHAPTER_VOLUME: 'fixture-chapters', BOOKSITE_COMPOSE_PROJECT: 'fixture',
          XDG_STATE_HOME: directory,
          BOOKSITE_PORT: '4173', FIXTURE_STATE: state, FIXTURE_OPERATIONS: operations,
          FIXTURE_MOUNT: 'volume:fixture-chapters', FIXTURE_UNHEALTHY_IMAGE: '', ...overrides
        }
      });
    },
    operations: () => readFileSync(operations, 'utf8').trim().split('\n').filter(Boolean)
  };
}

test('another rollout for the same Compose project stops before replacing the service', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t);
  const rejected = rollout.run({}, true);
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /already running for Compose project fixture/);
  assert.deepEqual(rollout.operations(), []);
});

test('verified rollout replaces only a matching running release and volume', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t);
  const wrongVolume = rollout.run({ FIXTURE_MOUNT: 'volume:unrelated' });
  assert.equal(wrongVolume.status, 1, wrongVolume.stderr);
  assert.deepEqual(rollout.operations(), []);
  const applied = rollout.run();
  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(rollout.operations(), ['heaven-booksite:sha-' + newSha]);
});

test('a failed candidate check restores the verified previous release and returns failure', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t);
  const failed = rollout.run({ FIXTURE_UNHEALTHY_IMAGE: 'heaven-booksite:sha-' + newSha });
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /Restored and verified Booksite release/);
  assert.deepEqual(rollout.operations(), ['heaven-booksite:sha-' + newSha, 'heaven-booksite:sha-' + oldSha]);
});
