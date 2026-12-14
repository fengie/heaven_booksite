import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { managedImageArchive } from '../scripts/managed-image-cache.mjs';

const oldSha = 'a'.repeat(40);
const newSha = 'b'.repeat(40);
const retiredSha = 'c'.repeat(40);
const localOrigin = 'https://localhost:14443';
const candidateOrigin = 'https://rollout.example.test';
const command = fileURLToPath(new URL('../scripts/rollout-compose.sh', import.meta.url));

function fixture(t, { initial = false, stopped = false, verifyHttps = false, changeOrigin = false, verifyCurrent = false, backup = false, managedCache = false,
  managedScope = 'fixture:fixture-chapters',
  installedOrigin = changeOrigin || verifyCurrent || backup ? localOrigin : candidateOrigin } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'booksite-compose-rollout-'));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const operations = join(directory, 'operations');
  const httpsChecks = join(directory, 'https-checks');
  const state = join(directory, 'state');
  const configuredOrigin = join(directory, 'origin');
  const appliedOrigins = join(directory, 'applied-origins');
  const lockDir = join(directory, 'heaven-booksite');
  const backupDirectory = join(directory, 'backups');
  const backupPath = join(backupDirectory, 'chapters.tar.gz');
  const restartState = join(directory, 'stopped');
  const cache = join(directory, 'managed-images');
  const retiredArchive = join(directory, 'booksite-image-' + retiredSha + '.tar.gz');
  const previousArchive = join(directory, 'booksite-image-' + oldSha + '.tar.gz');
  if (managedCache) {
    mkdirSync(cache, { mode: 0o700 });
    writeFileSync(previousArchive, 'previous synthetic image');
    const previousEnrollment = managedImageArchive(cache, oldSha);
    mkdirSync(dirname(previousEnrollment), { mode: 0o700 });
    linkSync(previousArchive, previousEnrollment);
    writeFileSync(retiredArchive, 'retired synthetic image');
    const enrollment = managedImageArchive(cache, retiredSha);
    mkdirSync(dirname(enrollment), { mode: 0o700 });
    linkSync(retiredArchive, enrollment);
    const stat = statSync(retiredArchive, { bigint: true });
    const identity = ['v3', stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
    writeFileSync(join(cache, '.deployment'), managedScope, { mode: 0o600 });
    writeFileSync(join(cache, retiredSha + '.served'), identity, { mode: 0o600 });
  }
  mkdirSync(lockDir);
  mkdirSync(backupDirectory, {mode: 0o700});
  writeFileSync(join(directory, 'synthetic-record'), 'fixture');
  writeFileSync(state, !initial || stopped ? 'heaven-booksite:sha-' + oldSha : '');
  writeFileSync(configuredOrigin, installedOrigin);
  writeFileSync(appliedOrigins, '');
  writeFileSync(operations, '');
  writeFileSync(httpsChecks, '');
  const stub = (name, body) => writeFileSync(join(directory, name), '#!/bin/bash\nset -euo pipefail\n' + body, { mode: 0o700 });
  stub('node', `
case "$1" in
  */import-verified-image.mjs) printf 'heaven-booksite:sha-%s\\n' "$3";;
  */managed-image-cache.mjs)
    for lock in fixture.lock volume.fixture-chapters.lock; do
      if flock -n "$XDG_STATE_HOME/heaven-booksite/$lock" true; then exit 2; fi
    done
    exec "$FIXTURE_NODE" "$@";;
  */check-deployed-revision.mjs)
    test "$(cat "$FIXTURE_STATE")" = "heaven-booksite:sha-$3"
    if [[ "$2" == https://* ]]; then
      test "$2" = "$BOOKSITE_ORIGIN"
      if [[ "$#" = 4 && "$4" == --check-canonical ]]; then
        test "$2" = "$(cat "$FIXTURE_ORIGIN")"
        test "$2" != "$FIXTURE_BAD_CANONICAL_ORIGIN"
      else
        test "$#" = 3
      fi
      test -z "$BOOKSITE_OWNER_TOKEN"
      printf '%s\\n' "$3" >> "$FIXTURE_HTTPS_CHECKS"
      test "$2" != "$FIXTURE_UNREACHABLE_ORIGIN"
      test "$2" != "$FIXTURE_BAD_APPLIED_ORIGIN" || test "$2" != "$(cat "$FIXTURE_ORIGIN")"
      test "$3" != "$FIXTURE_UNHEALTHY_HTTPS_SHA"
    else
      test "$#" = 4
      test "$4" = --check-backend
    fi;;
  *) exit 2;;
esac
`);
  stub('docker', `
fixture_identity() {
  case "$1" in
    heaven-booksite:sha-${oldSha}) echo sha256:${'1'.repeat(64)};;
    heaven-booksite:sha-${newSha}) echo sha256:${'2'.repeat(64)};;
    *) echo "$1";;
  esac
}
case "$1 $2" in
  "compose -f")
    if [[ "\${BOOKSITE_DIRECT_INGRESS:-false}" == true ]]; then
      test "$4" = -f
      test "$5" = "$(dirname "$3")/deploy/compose.direct-ipv4.yaml"
      set -- "$1" "$2" "$3" "\${@:6}"
    else
      test "$4" = -p
    fi
    case "$6" in
      ps)
          if [[ -s "$FIXTURE_STATE" && ( ( "$FIXTURE_STOPPED" != true && ! -e "$FIXTURE_BACKUP_STOPPED" ) || "$7" == --all ) ]]; then
            printf 'aaaaaaaaaaaa\\n'
          fi;;
      up) printf '%s\\n' "$BOOKSITE_IMAGE" >> "$FIXTURE_OPERATIONS"
          printf '%s' "$BOOKSITE_IMAGE" > "$FIXTURE_STATE"
          printf '%s\\n' "$BOOKSITE_ORIGIN" >> "$FIXTURE_APPLIED_ORIGINS"
          printf '%s' "$BOOKSITE_ORIGIN" > "$FIXTURE_ORIGIN";;
      exec)
          test "$7 $8 $9" = '-T booksite node'
          test "\${10}" = --input-type=module
          test "\${11}" = -e
          "$FIXTURE_NODE" --input-type=module --check <<< "\${12}"
          test "$BOOKSITE_IMAGE" != "\${FIXTURE_NO_LISTENER:-}"
          printf '%s' "$BOOKSITE_IMAGE" > "$FIXTURE_DIRECTORY/listening";;
      stop) printf 'stop\\n' >> "$FIXTURE_OPERATIONS"; touch "$FIXTURE_BACKUP_STOPPED";;
      start) printf 'start\\n' >> "$FIXTURE_OPERATIONS"; rm "$FIXTURE_BACKUP_STOPPED";;
      *) exit 2;;
    esac;;
  "image inspect") fixture_identity "${"$"}{!#}";;
  "volume inspect") test "$3" = "$BOOKSITE_CHAPTER_VOLUME" && [[ "$FIXTURE_VOLUME_EXISTS" == true ]];;
  "ps --no-trunc")
    test "$5" = "volume=$BOOKSITE_CHAPTER_VOLUME"
    if [[ -s "$FIXTURE_STATE" && "$FIXTURE_STOPPED" != true && ! -e "$FIXTURE_BACKUP_STOPPED" ]]; then printf 'aaaaaaaaaaaa\\n'; fi
    if [[ "$FIXTURE_OTHER_MOUNT" == true ]]; then printf 'bbbbbbbbbbbb\\n'; fi;;
  "run --rm")
    test -e "$FIXTURE_BACKUP_STOPPED"
    printf 'archive\\n' >> "$FIXTURE_OPERATIONS"
    test "$FIXTURE_BACKUP_FAIL" != true
    tar -czf - -C "$FIXTURE_DIRECTORY" synthetic-record;;
  "inspect --format")
    case "$3" in
      '{{.Image}}') fixture_identity "$(cat "$FIXTURE_STATE")";;
      *BOOKSITE_DIRECT_INGRESS*) printf 'BOOKSITE_DIRECT_INGRESS=%s\\n' "\${FIXTURE_INSTALLED_DIRECT-\${BOOKSITE_DIRECT_INGRESS:-false}}";;
      *BOOKSITE_OWNER_ORIGIN*) printf 'BOOKSITE_OWNER_ORIGIN=%s\\n' "\${FIXTURE_INSTALLED_OWNER-\${BOOKSITE_OWNER_ORIGIN:-}}";;
      *BOOKSITE_ACCESS_MODE*) printf 'BOOKSITE_ACCESS_MODE=%s\\n' "\${FIXTURE_INSTALLED_ACCESS-\${BOOKSITE_ACCESS_MODE:-public}}";;
      *NetworkSettings.Ports*)
        if [[ "\${FIXTURE_INSTALLED_DIRECT-\${BOOKSITE_DIRECT_INGRESS:-false}}" != true ]]; then exit; fi
        if [[ "$(cat "$FIXTURE_STATE")" == 'heaven-booksite:sha-${newSha}' ]]; then
          printf '%s\\n' "\${FIXTURE_DIRECT_BINDING:-127.0.0.1:14174}"
        else printf '127.0.0.1:14174\\n'; fi;;
      *Config.Env*) printf 'BOOKSITE_ORIGIN=%s\\n' "$(cat "$FIXTURE_ORIGIN")";;
      *) printf '%s\\n' "$FIXTURE_MOUNT";;
    esac;;
  *) exit 2;;
esac
`);
  stub('curl', `
test "$(cat "$FIXTURE_STATE")" = "$(cat "$FIXTURE_DIRECTORY/listening")"
test "$(cat "$FIXTURE_STATE")" != "$FIXTURE_UNHEALTHY_IMAGE"
`);
  return {
    run(overrides = {}, heldLock = null, previousOrigin = localOrigin) {
      const args = ['bash', command, ...(verifyHttps ? ['--verify-https'] : []),
        ...(managedCache ? ['--managed-cache', cache] : []),
        ...(backup ? ['--backup', 'previous.tar.gz', oldSha, backupPath] :
        verifyCurrent ? ['--verify-current', 'previous.tar.gz', oldSha] :
        changeOrigin ? ['--change-origin', 'previous.tar.gz', oldSha, previousOrigin] : initial ? ['--initial', 'next.tar.gz', newSha] :
        managedCache ? [join(directory, 'next.tar.gz'), newSha, previousArchive, oldSha] :
        ['next.tar.gz', newSha, 'previous.tar.gz', oldSha])];
      const invocation = heldLock ? ['flock', join(lockDir, heldLock), ...args] : args;
      return spawnSync(invocation[0], invocation.slice(1), {
        encoding: 'utf8', timeout: 10000,
        env: {
          ...process.env, PATH: directory + ':' + process.env.PATH,
          BOOKSITE_ORIGIN: candidateOrigin, BOOKSITE_OWNER_TOKEN: 'x'.repeat(32),
          BOOKSITE_CHAPTER_VOLUME: 'fixture-chapters', BOOKSITE_COMPOSE_PROJECT: 'fixture',
          XDG_STATE_HOME: directory, FIXTURE_NODE: process.execPath,
          BOOKSITE_PORT: '4173', FIXTURE_STATE: state, FIXTURE_OPERATIONS: operations,
          FIXTURE_ORIGIN: configuredOrigin, FIXTURE_APPLIED_ORIGINS: appliedOrigins,
          FIXTURE_BAD_APPLIED_ORIGIN: '', FIXTURE_UNREACHABLE_ORIGIN: '', FIXTURE_BAD_CANONICAL_ORIGIN: '',
          FIXTURE_DIRECTORY: directory, FIXTURE_BACKUP_STOPPED: restartState, FIXTURE_BACKUP_FAIL: 'false',
          FIXTURE_HTTPS_CHECKS: httpsChecks, FIXTURE_UNHEALTHY_HTTPS_SHA: '',
          FIXTURE_MOUNT: 'volume:fixture-chapters', FIXTURE_UNHEALTHY_IMAGE: '',
          FIXTURE_STOPPED: String(stopped), FIXTURE_VOLUME_EXISTS: 'true', FIXTURE_OTHER_MOUNT: 'false', ...overrides
        }
      });
    },
    operations: () => readFileSync(operations, 'utf8').trim().split('\n').filter(Boolean),
    appliedOrigins: () => readFileSync(appliedOrigins, 'utf8').trim().split('\n').filter(Boolean),
    httpsChecks: () => readFileSync(httpsChecks, 'utf8').trim().split('\n').filter(Boolean),
    backupPath, retiredArchive, previousMarker: join(cache, oldSha + '.served')
  };
}

test('managed retirement runs under both locks only after the candidate is healthy', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t, { verifyHttps: true, managedCache: true });
  const failed = rollout.run({ FIXTURE_UNHEALTHY_HTTPS_SHA: newSha });
  assert.equal(failed.status, 1);
  assert.equal(existsSync(rollout.retiredArchive), true);
  assert.equal(existsSync(rollout.previousMarker), false);
  const verified = rollout.run();
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(readFileSync(rollout.previousMarker, 'utf8').split('\n')[1], 'sha256:' + '1'.repeat(64));
  assert.equal(existsSync(rollout.retiredArchive), false);
});

test('direct ingress overlay survives update and recovery, and refuses a public backend binding', { skip: process.platform !== 'linux' }, t => {
  const direct = { BOOKSITE_DIRECT_INGRESS: 'true', BOOKSITE_OWNER_ORIGIN: localOrigin, BOOKSITE_ACCESS_MODE: 'guest' };
  const updated = fixture(t);
  const success = updated.run(direct);
  assert.equal(success.status, 0, success.stderr);
  assert.deepEqual(updated.operations(), ['heaven-booksite:sha-' + newSha]);
  for (const failure of [
    { FIXTURE_DIRECT_BINDING: '0.0.0.0:14174' },
    { FIXTURE_UNHEALTHY_IMAGE: 'heaven-booksite:sha-' + newSha }
  ]) {
    const recovery = fixture(t);
    const result = recovery.run({ ...direct, ...failure });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Restored and verified Booksite release/);
    assert.deepEqual(recovery.operations(), [newSha, oldSha].map(sha => 'heaven-booksite:sha-' + sha));
  }
  for (const invalid of [ { BOOKSITE_DIRECT_INGRESS: 'unexpected' },
    { ...direct, BOOKSITE_ACCESS_MODE: 'public' }, { ...direct, BOOKSITE_OWNER_ORIGIN: '' } ]) {
    const rejected = fixture(t);
    assert.notEqual(rejected.run(invalid).status, 0);
    assert.deepEqual(rejected.operations(), []);
  }
  for (const stale of [
    { BOOKSITE_ACCESS_MODE: 'guest', FIXTURE_INSTALLED_DIRECT: 'true', FIXTURE_INSTALLED_OWNER: localOrigin },
    { ...direct, FIXTURE_INSTALLED_ACCESS: 'public' },
    { ...direct, FIXTURE_INSTALLED_OWNER: 'https://other.example.test' },
    { BOOKSITE_DIRECT_INGRESS: 'false', FIXTURE_INSTALLED_DIRECT: 'true' }
  ]) {
    const rejected = fixture(t);
    assert.equal(rejected.run(stale).status, 1);
    assert.deepEqual(rejected.operations(), []);
  }
});

test('direct Compose rollout refuses another deployment’s archive directory', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t, { verifyHttps: true, managedCache: true, managedScope: 'foreign:fixture-chapters' });
  const result = rollout.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /managed archive verification or retirement did not complete/);
  assert.deepEqual(rollout.operations(), []);
  assert.equal(existsSync(rollout.retiredArchive), true);
});

test('origin changes keep the verified release and refuse mismatched or unavailable routes before replacing it', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t, { changeOrigin: true });
  assert.equal(rollout.run({}, null, candidateOrigin).status, 2);
  const wrongOrigin = rollout.run({}, null, 'https://other.example.test');
  assert.equal(wrongOrigin.status, 1);
  assert.match(wrongOrigin.stderr, /previous-release verification/);
  assert.equal(rollout.run({ FIXTURE_UNREACHABLE_ORIGIN: candidateOrigin }).status, 1);
  assert.deepEqual(rollout.operations(), []);
  const applied = rollout.run();
  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(rollout.operations(), ['heaven-booksite:sha-' + oldSha]);
  assert.deepEqual(rollout.appliedOrigins(), [candidateOrigin]);
});

test('origin changes restore the previous origin when HTTPS fails after replacement', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t, { changeOrigin: true });
  const failed = rollout.run({ FIXTURE_BAD_APPLIED_ORIGIN: candidateOrigin });
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /Restored and verified Booksite release/);
  assert.deepEqual(rollout.operations(), Array(2).fill('heaven-booksite:sha-' + oldSha));
  assert.deepEqual(rollout.appliedOrigins(), [candidateOrigin, localOrigin]);
  assert.deepEqual(rollout.httpsChecks(), Array(4).fill(oldSha));
});

test('origin changes roll back a healthy site that advertises the wrong hostname', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t, { changeOrigin: true });
  const failed = rollout.run({ FIXTURE_BAD_CANONICAL_ORIGIN: candidateOrigin });
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /Restored and verified Booksite release/);
  assert.deepEqual(rollout.appliedOrigins(), [candidateOrigin, localOrigin]);
});

test('an already installed release must prove the configured origin, HTTPS health and volume without replacing it', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t, { verifyCurrent: true });
  assert.equal(rollout.run().status, 1, 'a different configured origin is not current');
  assert.equal(rollout.run({ BOOKSITE_ORIGIN: localOrigin, FIXTURE_UNHEALTHY_HTTPS_SHA: oldSha }).status, 1);
  assert.equal(rollout.run({ BOOKSITE_ORIGIN: localOrigin, FIXTURE_OTHER_MOUNT: 'true' }).status, 1);
  assert.equal(rollout.run({ BOOKSITE_ORIGIN: localOrigin, FIXTURE_MOUNT: 'volume:other' }).status, 1);
  const current = rollout.run({ BOOKSITE_ORIGIN: localOrigin });
  assert.equal(current.status, 0, current.stderr);
  assert.match(current.stdout, /is current and verified/);
  assert.deepEqual(rollout.operations(), []);
});

test('a private backup stops the writer, resumes the same release and never overwrites an archive', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t, { backup: true });
  const env = { BOOKSITE_ORIGIN: localOrigin };
  const backedUp = rollout.run(env);
  assert.equal(backedUp.status, 0, backedUp.stderr);
  assert.deepEqual(rollout.operations(), ['stop', 'archive', 'start']);
  assert.deepEqual(rollout.httpsChecks(), [oldSha, oldSha]);
  const original = readFileSync(rollout.backupPath);
  assert.ok(original.length > 0);
  assert.equal(rollout.run(env).status, 2);
  assert.deepEqual(readFileSync(rollout.backupPath), original);
  assert.deepEqual(rollout.operations(), ['stop', 'archive', 'start']);
});

test('a failed archive leaves no target file and resumes the service', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t, { backup: true });
  assert.equal(rollout.run({ BOOKSITE_ORIGIN: localOrigin, FIXTURE_BACKUP_FAIL: 'true' }).status, 1);
  assert.deepEqual(rollout.operations(), ['stop', 'archive', 'start']);
  assert.deepEqual(rollout.httpsChecks(), [oldSha, oldSha]);
  assert.throws(() => readFileSync(rollout.backupPath), { code: 'ENOENT' });
});

test('another rollout for the same Compose project stops before replacing the service', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t);
  const rejected = rollout.run({}, 'fixture.lock');
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /already running for Compose project fixture/);
  assert.deepEqual(rollout.operations(), []);
});

test('another project using the same volume lock prevents startup', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t, { initial: true });
  const rejected = rollout.run({ BOOKSITE_COMPOSE_PROJECT: 'different-project' }, 'volume.fixture-chapters.lock');
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /already using the private chapter volume/);
  assert.deepEqual(rollout.operations(), []);
});

test('initial and replacement rollouts refuse a volume mounted elsewhere', { skip: process.platform !== 'linux' }, t => {
  for (const initial of [true, false]) {
    const rollout = fixture(t, { initial });
    const rejected = rollout.run({ FIXTURE_OTHER_MOUNT: 'true' });
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.match(rejected.stderr, /mounted by another running container/);
    assert.deepEqual(rollout.operations(), []);
  }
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

test('a normal replacement cannot undo an origin cutover completed before its lock', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t, { installedOrigin: localOrigin });
  const rejected = rollout.run();
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /previous-release verification/);
  assert.deepEqual(rollout.operations(), []);
});

test('a missing listener prevents the host probe and verifies rollback readiness', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t);
  const failed = rollout.run({ FIXTURE_NO_LISTENER: 'heaven-booksite:sha-' + newSha });
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /Booksite listener unavailable/);
  assert.match(failed.stderr, /Restored and verified Booksite release/);
  assert.deepEqual(rollout.operations(), ['heaven-booksite:sha-' + newSha, 'heaven-booksite:sha-' + oldSha]);
});

test('a failed candidate check restores the verified previous release and returns failure', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t);
  const failed = rollout.run({ FIXTURE_UNHEALTHY_IMAGE: 'heaven-booksite:sha-' + newSha });
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /Restored and verified Booksite release/);
  assert.deepEqual(rollout.operations(), ['heaven-booksite:sha-' + newSha, 'heaven-booksite:sha-' + oldSha]);
});

test('public verification refuses an already-broken route before replacing the service', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t, { verifyHttps: true });
  const failed = rollout.run({ FIXTURE_UNHEALTHY_HTTPS_SHA: oldSha });
  assert.equal(failed.status, 1, failed.stderr);
  assert.deepEqual(rollout.operations(), []);
  assert.deepEqual(rollout.httpsChecks(), [oldSha]);
});

test('public HTTPS failure rolls back an otherwise healthy backend and rechecks the restored route', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t, { verifyHttps: true });
  const failed = rollout.run({ FIXTURE_UNHEALTHY_HTTPS_SHA: newSha });
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /Restored and verified Booksite release/);
  assert.deepEqual(rollout.operations(), ['heaven-booksite:sha-' + newSha, 'heaven-booksite:sha-' + oldSha]);
  assert.deepEqual(rollout.httpsChecks(), [oldSha, newSha, oldSha]);
});

test('initial rollout with a healthy backend still fails if the public route is unhealthy', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t, { initial: true, verifyHttps: true });
  const failed = rollout.run({ FIXTURE_UNHEALTHY_HTTPS_SHA: newSha });
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /Initial Booksite verification failed/);
  assert.deepEqual(rollout.operations(), ['heaven-booksite:sha-' + newSha]);
  assert.deepEqual(rollout.httpsChecks(), [newSha]);
});

test('initial rollout verifies a fresh service on a prepared private chapter volume', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t, { initial: true });
  const missingVolume = rollout.run({ FIXTURE_VOLUME_EXISTS: 'false' });
  assert.equal(missingVolume.status, 1, missingVolume.stderr);
  assert.match(missingVolume.stderr, /Prepare the private chapter volume/);
  assert.deepEqual(rollout.operations(), []);
  const applied = rollout.run();
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, new RegExp(`Verified initial Booksite release ${newSha}`));
  assert.deepEqual(rollout.operations(), ['heaven-booksite:sha-' + newSha]);
});

test('initial rollout leaves an existing stopped Booksite untouched', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t, { initial: true, stopped: true });
  const refused = rollout.run();
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /already has a Booksite container/);
  assert.deepEqual(rollout.operations(), []);
});

test('initial rollout reports a failed backend check without replacing the candidate', { skip: process.platform !== 'linux' }, t => {
  const rollout = fixture(t, { initial: true });
  const rejected = rollout.run({ FIXTURE_UNHEALTHY_IMAGE: 'heaven-booksite:sha-' + newSha });
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /Initial Booksite verification failed/);
  assert.deepEqual(rollout.operations(), ['heaven-booksite:sha-' + newSha]);
});
