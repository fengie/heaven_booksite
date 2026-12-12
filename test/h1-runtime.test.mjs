import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

test('H1 apply prints one Toolbox receipt for a pending release, replacement, or unchanged repeat', linux, t => {
  const directory = mkdtempSync(join(tmpdir(), 'booksite-h1-receipt-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const script = join(directory, 'runtime.sh');
  const production = readFileSync(runtime, 'utf8');
  const fixture = production.replace('host=/var/lib/heaven-booksite', 'host="$FIXTURE_HOST"');
  assert.notEqual(fixture, production);
  writeFileSync(script, fixture);
  mkdirSync(join(directory, 'deploy'));
  mkdirSync(join(directory, 'bin'));
  writeFileSync(join(directory, 'Caddyfile'), 'fixture');
  copyFileSync(join(directory, 'Caddyfile'), join(directory, 'deploy/Caddyfile.local'));
  writeFileSync(join(directory, 'local-ca.crt'), 'fixture');
  writeFileSync(join(directory, 'owner-token'), 'x'.repeat(40), { mode: 0o600 });
  const previous = 'a'.repeat(40);
  const revision = 'b'.repeat(40);
  writeFileSync(join(directory, 'installed'), previous);
  const stub = (name, content) => writeFileSync(join(directory, 'bin', name), '#!/bin/bash\nset -euo pipefail\n' + content, { mode: 0o700 });
  stub('docker', `
if [[ "\${FIXTURE_CANONICAL_AFTER:-false}" == true && "$(cat installed)" == '${revision}' ]]; then
  export FIXTURE_ACCESS_SETTING=BOOKSITE_ACCESS_MODE=public
  export FIXTURE_OWNER_SETTING=BOOKSITE_OWNER_ORIGIN=
  export FIXTURE_DIRECT_SETTING=
fi
case "$5" in
  *BOOKSITE_ACCESS_MODE*) printf '%s\\n' "\${FIXTURE_ACCESS_SETTING:-}";;
  *BOOKSITE_DIRECT_INGRESS*) printf '%s\\n' "\${FIXTURE_DIRECT_SETTING:-}";;
  *BOOKSITE_OWNER_ORIGIN*) printf '%s\\n' "\${FIXTURE_OWNER_SETTING:-}";;
  *NetworkSettings.Ports*) printf '%s\\n' "\${FIXTURE_BINDING:-}";;
  *Config.Env*) printf 'BOOKSITE_ORIGIN=%s\\n' "\${FIXTURE_ORIGIN:-https://localhost:14443}";;
  *)
    id='${'2'.repeat(64)}'
    mount='volume:heaven-booksite-local-chapters'
    case "\${FIXTURE_VOLUME:-valid}" in
      wrong) mount='volume:other-chapters';;
      readonly)
        if [[ "$5" == *'.RW'* ]]; then mount=readonly; fi;;
      replaced)
        if [[ -f probed ]]; then id='${'3'.repeat(64)}'; fi;;
    esac
    printf 'true sha256:%s %s %s\\n' '${'1'.repeat(64)}' "$id" "$mount";;
esac
`);
  stub('node', `
case "$1" in
  --input-type=module)
    if [[ "$3" == *observeBackendRevision* ]]; then cat installed; fi;;
  scripts/rollout-main.mjs)

    test "$6" = --managed-cache
    test "$BOOKSITE_ACCESS_MODE" = "\${FIXTURE_EXPECT_ACCESS_MODE:-public}"
    test "\${BOOKSITE_DIRECT_INGRESS:-false}" = "\${FIXTURE_EXPECT_DIRECT:-false}"
    test "\${BOOKSITE_OWNER_ORIGIN:-}" = "\${FIXTURE_EXPECT_OWNER:-}"
    if [[ "$FIXTURE_PENDING" == true ]]; then exit 75; fi
    if [[ "$3" == --expected-main ]]; then
      printf '%s' "$4" > installed
    else
      test "$3" = "$(cat installed)"
      test "$4" = --expected-main
      printf '%s' "$5" > installed
    fi
    printf 'old revision verified\\nnew revision verified\\n';;
  scripts/check-deployed-revision.mjs)
    if [[ "$FIXTURE_READBACK_FAIL" == true ]]; then exit 1; fi
    test "$3" = "$(cat installed)"
    touch probed
    printf '{"origin":"https://localhost:14443","revision":"%s"}\\n' "$3";;
  *) exit 2;;
esac
`);
  for (const volume of ['valid', 'wrong', 'readonly', 'replaced']) {
    rmSync(join(directory, 'probed'), { force: true });
    const verified = spawnSync('/bin/bash', [script, 'verify', previous], {
      cwd: directory, encoding: 'utf8', env: { ...process.env, FIXTURE_HOST: directory,
        FIXTURE_VOLUME: volume, FIXTURE_READBACK_FAIL: 'false' }
    });
    assert.equal(verified.status, volume === 'valid' ? 0 : 1, volume);
    if (volume === 'valid') assert.equal(JSON.parse(verified.stdout).revision, previous);
    else assert.equal(verified.stdout, '', volume);
  }
  for (const status of ['RELEASE_PENDING', 'DEPLOYED', 'CURRENT']) {
    const result = spawnSync('/bin/bash', [script, 'apply', revision], {
      cwd: directory, encoding: 'utf8', env: { ...process.env, FIXTURE_HOST: directory,
        FIXTURE_PENDING: String(status === 'RELEASE_PENDING'), FIXTURE_READBACK_FAIL: 'false' }
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { host: 'HEAVEN', status, source_sha: revision,
      installed_sha: status === 'RELEASE_PENDING' ? previous : revision });
  }
  const invalidMode = spawnSync('/bin/bash', [script, 'verify', revision], {
    cwd: directory, encoding: 'utf8', env: { ...process.env, FIXTURE_HOST: directory,
      FIXTURE_ACCESS_SETTING: 'BOOKSITE_ACCESS_MODE=unexpected' }
  });
  assert.equal(invalidMode.status, 1);
  assert.match(invalidMode.stderr, /invalid access mode/);
  writeFileSync(join(directory, 'installed'), previous);
  const privateRollout = spawnSync('/bin/bash', [script, 'apply', revision], {
    cwd: directory, encoding: 'utf8', env: { ...process.env, FIXTURE_HOST: directory,
      FIXTURE_ACCESS_SETTING: 'BOOKSITE_ACCESS_MODE=invite-only', FIXTURE_EXPECT_ACCESS_MODE: 'invite-only',
      FIXTURE_PENDING: 'true', FIXTURE_READBACK_FAIL: 'false' }
  });
  assert.equal(privateRollout.status, 0, privateRollout.stderr);
  assert.equal(JSON.parse(privateRollout.stdout).status, 'RELEASE_PENDING');
  for (const legacyDirect of ['', 'BOOKSITE_DIRECT_INGRESS=false']) {
    writeFileSync(join(directory, 'installed'), previous);
    const canonical = spawnSync('/bin/bash', [script, 'apply', revision], {
      cwd: directory, encoding: 'utf8', env: { ...process.env, FIXTURE_HOST: directory,
        FIXTURE_DIRECT_SETTING: legacyDirect, FIXTURE_CANONICAL_AFTER: 'true',
        FIXTURE_PENDING: 'false', FIXTURE_READBACK_FAIL: 'false' }
    });
    assert.equal(canonical.status, 0, canonical.stderr);
    assert.equal(JSON.parse(canonical.stdout).status, 'DEPLOYED');
  }
  for (const pending of ['true', 'false']) {
    writeFileSync(join(directory, 'installed'), previous);
    const direct = spawnSync('/bin/bash', [script, 'apply', revision], {
      cwd: directory, encoding: 'utf8', env: { ...process.env, FIXTURE_HOST: directory,
        FIXTURE_PENDING: pending, FIXTURE_READBACK_FAIL: 'false', FIXTURE_ORIGIN: 'https://203.0.113.1',
        FIXTURE_ACCESS_SETTING: 'BOOKSITE_ACCESS_MODE=guest', FIXTURE_EXPECT_ACCESS_MODE: 'guest',
        FIXTURE_DIRECT_SETTING: 'BOOKSITE_DIRECT_INGRESS=true', FIXTURE_EXPECT_DIRECT: 'true',
        FIXTURE_BINDING: '127.0.0.1:14174',
        FIXTURE_OWNER_SETTING: 'BOOKSITE_OWNER_ORIGIN=https://localhost:14443',
        FIXTURE_EXPECT_OWNER: 'https://localhost:14443' }
    });
    assert.equal(direct.status, 0, direct.stderr);
    assert.equal(JSON.parse(direct.stdout).status, pending === 'true' ? 'RELEASE_PENDING' : 'DEPLOYED');
  }
  for (const binding of ['0.0.0.0:14174', '127.0.0.1:14174\n0.0.0.0:14174', '']) {
    const rejected = spawnSync('/bin/bash', [script, 'verify', revision], {
      cwd: directory, encoding: 'utf8', env: { ...process.env, FIXTURE_HOST: directory,
        FIXTURE_ORIGIN: 'https://203.0.113.1', FIXTURE_BINDING: binding,
        FIXTURE_ACCESS_SETTING: 'BOOKSITE_ACCESS_MODE=guest', FIXTURE_DIRECT_SETTING: 'BOOKSITE_DIRECT_INGRESS=true',
        FIXTURE_OWNER_SETTING: 'BOOKSITE_OWNER_ORIGIN=https://localhost:14443' }
    });
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.equal(rejected.stdout, '');
  }
  for (const overrides of [
    { FIXTURE_DIRECT_SETTING: 'BOOKSITE_DIRECT_INGRESS=unexpected' },
    { FIXTURE_DIRECT_SETTING: 'BOOKSITE_DIRECT_INGRESS=true' },
    { FIXTURE_DIRECT_SETTING: 'BOOKSITE_DIRECT_INGRESS=true',
      FIXTURE_OWNER_SETTING: 'BOOKSITE_OWNER_ORIGIN=https://remote.example.test' },
    { FIXTURE_OWNER_SETTING: 'BOOKSITE_OWNER_ORIGIN=https://localhost:14443' },
    { FIXTURE_DIRECT_SETTING: 'BOOKSITE_DIRECT_INGRESS=true\nBOOKSITE_DIRECT_INGRESS=true' }
  ]) {
    const rejected = spawnSync('/bin/bash', [script, 'apply', revision], {
      cwd: directory, encoding: 'utf8', env: { ...process.env, FIXTURE_HOST: directory, ...overrides }
    });
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.equal(rejected.stdout, '');
  }
  writeFileSync(join(directory, 'installed'), previous);
  const unhealthy = spawnSync('/bin/bash', [script, 'apply', revision], {
    cwd: directory, encoding: 'utf8', env: { ...process.env, FIXTURE_HOST: directory,
      FIXTURE_PENDING: 'true', FIXTURE_READBACK_FAIL: 'true' }
  });
  assert.equal(unhealthy.status, 1);
  assert.equal(unhealthy.stdout, '');
});
