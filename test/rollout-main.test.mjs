import assert from 'node:assert/strict';
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { rolloutMain } from '../scripts/rollout-main.mjs';
import { imageArchive, managedImageArchive, managedArchiveIdentity, openManagedImageCache, retireSupersededImages } from '../scripts/managed-image-cache.mjs';

const candidate = 'b'.repeat(40);
const previous = 'a'.repeat(40);
const archive = revision => `booksite-image-${revision}.tar.gz`;
const build = { databaseId: 1234, headSha: candidate, headBranch: 'main', event: 'push', conclusion: 'success' };
const linux = { skip: process.platform !== 'linux' };
const env = { BOOKSITE_COMPOSE_PROJECT: 'fixture', BOOKSITE_CHAPTER_VOLUME: 'chapters' };
const scope = 'fixture:chapters';

async function fixture(t, { builds = [build], observedBuilds = [], moveMain = false, relation = 'ahead', downloadFails = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-rollout-main-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const calls = [];
  let reads = 0;
  const run = async (command, args) => {
    calls.push([command, ...args]);
    let stdout = '';
    if (command === 'bash') {
      assert.ok(args[0].endsWith('rollout-compose.sh'));
      assert.ok(['--verify-https', '--verify-current'].includes(args[1]));
    } else {
      assert.equal(command, 'gh');
      if (args[0] === 'api' && args[1].endsWith('/git/ref/heads/main')) {
        stdout = moveMain && ++reads > 1 ? 'c'.repeat(40) : candidate;
      } else if (args[0] === 'api' && args[1].endsWith(`/compare/${previous}...${candidate}`)) {
        stdout = relation;
      } else if (args[0] === 'run' && args[1] === 'list') {
        assert.deepEqual(args.slice(2, 12), ['--repo', 'fengie/heaven_booksite', '--workflow', 'booksite.yml',
          '--branch', 'main', '--commit', candidate, '--event', 'push']);
        stdout = JSON.stringify(args.includes('--status') ? builds : observedBuilds);
      } else if (args[0] === 'attestation') {
        assert.equal(args[1], 'verify');
        assert.ok(args[2].startsWith(join(directory, '.download-')) ||
          args[2] === managedImageArchive(join(directory, 'managed-images'), candidate) ||
          args[2] === managedImageArchive(join(directory, 'managed-images'), candidate, true));
        assert.equal(await readFile(args[2], 'utf8'), 'synthetic image');
        assert.deepEqual(args.slice(3), ['--repo', 'fengie/heaven_booksite',
          '--signer-workflow', 'fengie/heaven_booksite/.github/workflows/booksite.yml',
          '--source-ref', 'refs/heads/main', '--source-digest', candidate, '--deny-self-hosted-runners']);
      } else {
        assert.deepEqual(args.slice(0, -1), ['run', 'download', '1234', '--repo', 'fengie/heaven_booksite',
          '--name', `booksite-image-${candidate}`, '--dir']);
        await writeFile(join(args.at(-1), 'booksite-image.tar.gz'), 'synthetic image');
        if (downloadFails) throw new Error('Download interrupted.');
      }
    }
    return { stdout, stderr: '' };
  };
  return { directory, calls, run };
}

test('stages an exact successful main build and reuses its private archive on retry', linux, async t => {
  const { directory, calls, run } = await fixture(t);
  await rolloutMain(directory, '--initial', run);
  assert.deepEqual(calls.at(-1).slice(2), ['--verify-https', '--initial', join(directory, archive(candidate)), candidate]);
  assert.equal(await readFile(join(directory, archive(candidate)), 'utf8'), 'synthetic image');
  assert.deepEqual(await readdir(directory), [archive(candidate)]);
  await writeFile(join(directory, archive(previous)), 'previous release');
  await rolloutMain(directory, previous, run);
  assert.deepEqual(calls.at(-1).slice(2), ['--verify-https', join(directory, archive(candidate)), candidate,
    join(directory, archive(previous)), previous]);
  assert.equal(calls.filter(call => call[1] === 'run' && call[2] === 'download').length, 1);
  assert.equal(calls.filter(call => call[1] === 'attestation').length, 1);
  assert.equal(await readFile(join(directory, archive(previous)), 'utf8'), 'previous release');
});

test('a rejected download leaves only the rollback image and can be retried', linux, async t => {
  const { directory, calls, run } = await fixture(t);
  const rollbackPath = join(directory, archive(previous));
  await writeFile(rollbackPath, 'rollback image');
  const reject = async (command, args, options) => {
    const result = await run(command, args, options);
    if (command === 'gh' && args[0] === 'attestation') throw new Error('Signature rejected');
    return result;
  };
  await assert.rejects(rolloutMain(directory, previous, reject), /attestation verification failed/);
  assert.deepEqual(await readdir(directory), [archive(previous)]);
  assert.equal(calls.some(call => call[0] === 'bash'), false);

  await rolloutMain(directory, previous, run);
  assert.equal(calls.filter(call => call[1] === 'run' && call[2] === 'download').length, 2);
  assert.equal(calls.at(-1)[0], 'bash');
  assert.equal(await readFile(rollbackPath, 'utf8'), 'rollback image');
});

test('managed rollout keeps one archive readable by older updaters', linux, async t => {
  const { directory, calls, run } = await fixture(t);
  const historical = imageArchive(directory, previous);
  const cache = join(directory, 'managed-images');
  await writeFile(historical, 'historical rollback');
  await rolloutMain(directory, previous, run, undefined, { expectedMain: candidate, managedCache: true, env });
  const candidatePath = imageArchive(directory, candidate);
  const cachePath = managedImageArchive(cache, candidate);
  assert.deepEqual(calls.at(-1).slice(2), ['--verify-https', '--managed-cache', cache,
    candidatePath, candidate, historical, previous]);
  assert.deepEqual(new Set(await readdir(cache)), new Set([candidate, '.deployment']));
  assert.equal(await readFile(candidatePath, 'utf8'), 'synthetic image');
  const retained = await lstat(candidatePath, { bigint: true });
  const enrollment = await lstat(cachePath, { bigint: true });
  assert.equal(retained.dev, enrollment.dev);
  assert.equal(retained.ino, enrollment.ino);
  assert.equal(retained.nlink, 2n);
  assert.equal(await readFile(historical, 'utf8'), 'historical rollback');
  await rolloutMain(directory, candidate, run, undefined, { env });
  assert.deepEqual(calls.at(-1).slice(2), ['--verify-current', candidatePath, candidate]);
});

test('an archive directory bound to another project cannot be shared by either updater mode', linux, async t => {
  const { directory, calls, run } = await fixture(t);
  await openManagedImageCache(directory, { scope });
  await writeFile(imageArchive(directory, previous), 'original rollback');
  for (const managedCache of [false, true]) {
    await assert.rejects(rolloutMain(directory, previous, run, undefined, {
      expectedMain: candidate, managedCache, env: { ...env, BOOKSITE_CHAPTER_VOLUME: 'foreign' }
    }), /belongs to another deployment/);
  }
  assert.equal(calls.some(call => call[0] === 'bash' || call[2] === 'download'), false);
  assert.equal(await readFile(imageArchive(directory, previous), 'utf8'), 'original rollback');
});

test('first cache setup publishes one complete scope despite interrupted or competing initialization', linux, async t => {
  const { directory } = await fixture(t);
  const interrupted = await mkdtemp(join(directory, '.managed-init-'));
  await writeFile(join(interrupted, '.deployment'), 'fixture:', { mode: 0o600 });
  assert.equal(await openManagedImageCache(directory, { scope, create: false }), null);
  const scopes = [scope, 'foreign:chapters'];
  const results = await Promise.allSettled(scopes.map(value => openManagedImageCache(directory, { scope: value })));
  const binding = await readFile(join(directory, 'managed-images', '.deployment'), 'utf8');
  assert.ok(scopes.includes(binding));
  assert.equal(results[scopes.indexOf(binding)].status, 'fulfilled');
  const other = results[1 - scopes.indexOf(binding)];
  assert.equal(other.status, 'rejected');
  assert.match(other.reason.message, /belongs to another deployment/);
  assert.equal(await readFile(join(interrupted, '.deployment'), 'utf8'), 'fixture:');
});

test('a managed rollout resumes an attested archive interrupted before publication', linux, async t => {
  const { directory, calls, run } = await fixture(t, { builds: [] });
  const cache = await openManagedImageCache(directory, { scope });
  const retained = imageArchive(directory, candidate);
  const staged = managedImageArchive(cache, candidate);
  await mkdir(dirname(staged), { mode: 0o700 });
  await writeFile(staged, 'synthetic image');
  await writeFile(imageArchive(directory, previous), 'original rollback');
  const options = { expectedMain: candidate, managedCache: true, env };
  const reject = async (command, args, settings) => {
    if (command === 'gh' && args[0] === 'attestation') throw new Error('Rejected resumed archive');
    return run(command, args, settings);
  };
  await assert.rejects(rolloutMain(directory, previous, reject, undefined, options), /attestation verification failed/);
  await assert.rejects(lstat(retained), { code: 'ENOENT' });
  assert.equal(calls.some(call => call[0] === 'bash'), false);
  await rolloutMain(directory, previous, run, undefined, options);
  const [root, enrollment] = await Promise.all([lstat(retained, { bigint: true }), lstat(staged, { bigint: true })]);
  assert.equal(root.ino, enrollment.ino);
  assert.equal(root.nlink, 2n);
  assert.equal(calls.some(call => call[1] === 'run' && call[2] === 'download'), false);
  assert.equal(calls.at(-1)[0], 'bash');
});

test('a corrupt pending archive is preserved and replaced by an independently attested download', linux, async t => {
  const { directory, calls, run } = await fixture(t);
  const cache = await openManagedImageCache(directory, { scope });
  const bad = managedImageArchive(cache, candidate);
  const recovered = managedImageArchive(cache, candidate, true);
  await mkdir(dirname(bad), { mode: 0o700 });
  await writeFile(bad, 'corrupt pending bytes');
  await writeFile(imageArchive(directory, previous), 'original rollback');
  const options = { expectedMain: candidate, managedCache: true, env };
  const attest = async (command, args, settings) => {
    if (command === 'gh' && args[0] === 'attestation' && args[2] === bad)
      throw new Error('Rejected corrupt pending bytes');
    return run(command, args, settings);
  };
  const retained = imageArchive(directory, candidate);
  const rejectBoth = async (command, args, settings) => {
    if (command === 'gh' && args[0] === 'attestation') throw new Error('Attestation unavailable');
    return run(command, args, settings);
  };
  await assert.rejects(rolloutMain(directory, previous, rejectBoth, undefined, options), /attestation verification failed/);
  await assert.rejects(lstat(retained), { code: 'ENOENT' });
  await assert.rejects(lstat(recovered), { code: 'ENOENT' });
  await rolloutMain(directory, previous, attest, undefined, options);
  assert.equal(await readFile(retained, 'utf8'), 'synthetic image');
  assert.equal(await readFile(bad, 'utf8'), 'corrupt pending bytes');
  assert.equal(await readFile(imageArchive(directory, previous), 'utf8'), 'original rollback');
  assert.equal((await lstat(retained, { bigint: true })).ino, (await lstat(recovered, { bigint: true })).ino);
  await rm(retained);
  await rolloutMain(directory, previous, attest, undefined, options);
  assert.equal(await readFile(retained, 'utf8'), 'synthetic image');
  const identity = await managedArchiveIdentity(cache, retained, candidate);
  assert.ok(identity);
  await retireSupersededImages(cache, 'c'.repeat(40), candidate, scope, identity);
  await retireSupersededImages(cache, 'd'.repeat(40), 'c'.repeat(40), scope, '');
  await assert.rejects(readFile(retained), { code: 'ENOENT' });
  assert.equal(await readFile(bad, 'utf8'), 'corrupt pending bytes');
  assert.equal(calls.filter(call => call[1] === 'run' && call[2] === 'download').length, 2);
});

test('a concurrent verified download retains its archive slot and is reverified', linux, async t => {
  const { directory, calls, run } = await fixture(t);
  const cache = await openManagedImageCache(directory, { scope });
  const staged = managedImageArchive(cache, candidate);
  await writeFile(imageArchive(directory, previous), 'original rollback');
  let winner;
  const concurrent = async (command, args, settings) => {
    const response = await run(command, args, settings);
    if (command === 'gh' && args[0] === 'attestation' && args[2] !== staged) {
      await mkdir(dirname(staged), { mode: 0o700 });
      await writeFile(staged, 'synthetic image');
      winner = await lstat(staged, { bigint: true });
    }
    return response;
  };
  await rolloutMain(directory, previous, concurrent, undefined, { expectedMain: candidate, managedCache: true, env });
  const root = await lstat(imageArchive(directory, candidate), { bigint: true });
  assert.equal(root.ino, winner.ino);
  assert.equal(root.nlink, 2n);
  assert.ok(calls.some(call => call[1] === 'attestation' && call[3] === staged));
});

test('a rejected recovery copy cannot hide an attested primary archive', linux, async t => {
  const { directory, calls, run } = await fixture(t, { builds: [] });
  const cache = await openManagedImageCache(directory, { scope });
  const primary = managedImageArchive(cache, candidate);
  const recovered = managedImageArchive(cache, candidate, true);
  for (const file of [primary, recovered]) await mkdir(dirname(file), { mode: 0o700 });
  await writeFile(primary, 'synthetic image');
  await writeFile(recovered, 'rejected recovery bytes');
  const rollback = imageArchive(directory, previous);
  await writeFile(rollback, 'original rollback');
  const attest = async (command, args, settings) => {
    if (command === 'gh' && args[0] === 'attestation' && args[2] === recovered)
      throw new Error('Recovery attestation rejected');
    return run(command, args, settings);
  };
  const options = { expectedMain: candidate, managedCache: true, env };
  const rejectBoth = (command, args, settings) => {
    if (command === 'gh' && args[0] === 'attestation') throw new Error('Attestation unavailable');
    return run(command, args, settings);
  };
  await assert.rejects(rolloutMain(directory, previous, rejectBoth, undefined, options), /attestation verification failed/);
  const retained = imageArchive(directory, candidate);
  await assert.rejects(lstat(retained), { code: 'ENOENT' });
  assert.equal(calls.some(call => call[0] === 'bash' || call[2] === 'download'), false);
  await rolloutMain(directory, previous, attest, undefined, options);
  assert.equal((await lstat(retained, { bigint: true })).ino, (await lstat(primary, { bigint: true })).ino);
  assert.equal(await readFile(recovered, 'utf8'), 'rejected recovery bytes');
  assert.equal(await readFile(rollback, 'utf8'), 'original rollback');
  assert.equal(calls.some(call => call[1] === 'run' && call[2] === 'download'), false);
  assert.equal(calls.at(-1)[0], 'bash');
});

test('a failed download sync cannot publish an archive or reach Compose', linux, async t => {
  const { directory, calls, run } = await fixture(t);
  await writeFile(imageArchive(directory, previous), 'original rollback');
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (path, ...options) => {
    const handle = await open(path, ...options);
    if (typeof path !== 'string' || !path.startsWith(join(directory, '.download-')) ||
        !path.endsWith('/booksite-image.tar.gz')) return handle;
    return {
      sync: async () => { throw new Error('Synthetic archive sync failure.'); },
      close: () => handle.close()
    };
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  await assert.rejects(rolloutMain(directory, previous, run, undefined,
    { expectedMain: candidate, managedCache: true, env }), /archive sync failure/);
  await assert.rejects(lstat(imageArchive(directory, candidate)), { code: 'ENOENT' });
  assert.equal(calls.some(call => call[0] === 'bash'), false);
  assert.equal(await readFile(imageArchive(directory, previous), 'utf8'), 'original rollback');
});

test('retry syncs an existing compatibility link before Compose after a root sync failure', linux, async t => {
  const { directory, calls, run } = await fixture(t);
  const retained = imageArchive(directory, candidate);
  await writeFile(imageArchive(directory, previous), 'original rollback');
  const open = fs.promises.open;
  let fail = true;
  let syncedAfterOpeningCandidate = false;
  let openedCandidate = false;
  t.mock.method(fs.promises, 'open', async (path, ...options) => {
    const handle = await open(path, ...options);
    if (path === retained) openedCandidate = true;
    if (path !== directory || !fs.existsSync(retained)) return handle;
    return {
      sync: async () => {
        if (fail) throw new Error('Synthetic root sync failure after link.');
        await handle.sync();
        syncedAfterOpeningCandidate ||= openedCandidate;
      },
      close: () => handle.close()
    };
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const options = { expectedMain: candidate, managedCache: true, env };
  await assert.rejects(rolloutMain(directory, previous, run, undefined, options), /root sync failure/);
  assert.equal(await readFile(retained, 'utf8'), 'synthetic image');
  assert.equal(calls.some(call => call[0] === 'bash'), false);
  fail = false;
  openedCandidate = false;
  await rolloutMain(directory, previous, async (command, args, settings) => {
    if (command === 'bash') assert.ok(syncedAfterOpeningCandidate);
    return run(command, args, settings);
  }, undefined, options);
  assert.equal(calls.filter(call => call[1] === 'run' && call[2] === 'download').length, 1);
});

test('the installed revision can restore its missing compatibility pathname without another download', linux, async t => {
  const { directory, calls, run } = await fixture(t, { builds: [] });
  const cache = await openManagedImageCache(directory, { scope });
  const managed = managedImageArchive(cache, candidate);
  const retained = imageArchive(directory, candidate);
  await mkdir(dirname(managed), { mode: 0o700 });
  await writeFile(managed, 'synthetic image');
  const options = { expectedMain: candidate, managedCache: true, env };
  await rolloutMain(directory, candidate, run, undefined, options);
  assert.deepEqual(calls.at(-1).slice(2), ['--verify-current', retained, candidate]);
  assert.equal((await lstat(retained, { bigint: true })).ino, (await lstat(managed, { bigint: true })).ino);
  assert.ok(calls.some(call => call[1] === 'attestation' && call[3] === managed));
  assert.equal(calls.some(call => call[1] === 'run'), false);
});

test('managed retirement removes only the recorded, unused Docker image by tag and digest together', linux, async t => {
  const { directory } = await fixture(t);
  const cache = await openManagedImageCache(directory, { scope });
  const oldest = 'c'.repeat(40);
  const tag = 'heaven-booksite:sha-' + oldest;
  const id = 'sha256:' + '1'.repeat(64);
  const file = imageArchive(directory, oldest);
  const enrolled = managedImageArchive(cache, oldest);
  await writeFile(file, oldest);
  await mkdir(dirname(enrolled), { mode: 0o700 });
  await link(file, enrolled);
  const identity = await managedArchiveIdentity(cache, file, oldest);
  const removed = [], attempts = [];
  let observed = id, tags = [tag], busy = true, refuse = true;
  const docker = async args => {
    if (args[0] === 'container') return busy ? 'stopped-container' : '';
    if (args[1] === 'ls') return observed;
    if (args[1] === 'inspect') return JSON.stringify(tags);
    attempts.push(args);
    if (refuse) throw new Error('image became busy');
    removed.push(args.at(-1));
  };
  const retire = () => retireSupersededImages(cache, candidate, previous, scope, '', '', docker);
  await retireSupersededImages(cache, previous, oldest, scope, identity, id, docker);
  await retire();
  assert.equal(await readFile(file, 'utf8'), oldest);
  busy = false;
  observed = 'sha256:' + '2'.repeat(64);
  await retire();
  observed = id;
  tags.push('other:latest');
  await retire();
  assert.deepEqual(attempts, []);
  assert.deepEqual(removed, []);
  tags.pop();
  await retire();
  assert.equal(await readFile(file, 'utf8'), oldest);
  refuse = false;
  await retire();
  await retire();
  assert.deepEqual(removed, [tag + '@' + id]);
  assert.deepEqual(attempts, Array(2).fill(['image', 'rm', '--no-prune', tag + '@' + id]));
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('managed retirement keeps the verified pair, preparation files and legacy images', linux, async t => {
  const { directory } = await fixture(t);
  const cache = await openManagedImageCache(directory, { scope });
  const oldest = 'c'.repeat(40);
  const pending = 'd'.repeat(40);
  for (const revision of [oldest, previous, candidate, pending]) {
    const retained = imageArchive(directory, revision);
    const enrollment = managedImageArchive(cache, revision);
    await writeFile(retained, revision);
    await mkdir(dirname(enrollment), { mode: 0o700 });
    await link(retained, enrollment);
  }
  const legacy = 'f'.repeat(40);
  await writeFile(imageArchive(directory, legacy), 'separate historical archive');
  const suspect = 'e'.repeat(40);
  await symlink(directory, join(cache, suspect));
  await writeFile(join(cache, suspect + '.served'), '');
  const identity = revision => managedArchiveIdentity(cache, imageArchive(directory, revision), revision);
  await retireSupersededImages(cache, previous, oldest, scope, await identity(oldest));
  assert.equal(await readFile(managedImageArchive(cache, oldest), 'utf8'), oldest);
  await assert.rejects(retireSupersededImages(cache, candidate, previous, 'foreign:volume', await identity(previous)),
    /belongs to another deployment/);
  assert.equal(await readFile(managedImageArchive(cache, oldest), 'utf8'), oldest);
  await retireSupersededImages(cache, candidate, previous, scope, await identity(previous));
  await retireSupersededImages(cache, candidate, previous, scope, await identity(previous));
  assert.deepEqual(new Set(await readdir(cache)), new Set([
    candidate, previous, pending, suspect,
    previous + '.served', suspect + '.served', '.deployment'
  ]));
  await assert.rejects(readFile(imageArchive(directory, oldest)), { code: 'ENOENT' });
  assert.equal(await readFile(imageArchive(directory, legacy), 'utf8'), 'separate historical archive');
  await assert.rejects(retireSupersededImages(directory, candidate, previous, scope, ''), /private Booksite managed image cache/);
});

test('retirement preserves unrelated copies, replacements, and archives with extra links', linux, async t => {
  const { directory } = await fixture(t);
  const cache = await openManagedImageCache(directory, { scope });
  const older = 'c'.repeat(40);
  const enrollment = managedImageArchive(cache, older);
  const retained = imageArchive(directory, older);
  await mkdir(dirname(enrollment), { mode: 0o700 });
  await writeFile(enrollment, 'unverified cache copy');
  await writeFile(retained, 'verified historical copy');
  const historicalIdentity = await managedArchiveIdentity(cache, retained, older);
  assert.equal(historicalIdentity, '');
  await retireSupersededImages(cache, previous, older, scope, historicalIdentity);
  await retireSupersededImages(cache, candidate, previous, scope, '');
  assert.equal(await readFile(enrollment, 'utf8'), 'unverified cache copy');
  await rm(enrollment);
  await link(retained, enrollment);
  const verifiedIdentity = await managedArchiveIdentity(cache, retained, older);
  assert.ok(verifiedIdentity);
  await retireSupersededImages(cache, previous, older, scope, verifiedIdentity);
  const third = join(directory, 'external-alias');
  await link(retained, third);
  assert.equal(await managedArchiveIdentity(cache, retained, older), '');
  await retireSupersededImages(cache, candidate, previous, scope, '');
  assert.equal(await readFile(retained, 'utf8'), 'verified historical copy');
  await rm(third);
  await rm(retained);
  await writeFile(retained, 'replacement copy');
  await retireSupersededImages(cache, candidate, previous, scope, '');
  assert.equal(await readFile(retained, 'utf8'), 'replacement copy');
  assert.equal(await readFile(enrollment, 'utf8'), 'verified historical copy');
});

test('retirement finishes an interrupted unlink without deleting a replacement enrollment', linux, async t => {
  const { directory } = await fixture(t);
  const cache = await openManagedImageCache(directory, { scope });
  const interrupted = 'c'.repeat(40), replaced = 'd'.repeat(40);
  for (const revision of [interrupted, replaced]) {
    const retained = imageArchive(directory, revision);
    const enrollment = managedImageArchive(cache, revision);
    await writeFile(retained, revision);
    await mkdir(dirname(enrollment), { mode: 0o700 });
    await link(retained, enrollment);
    const identity = await managedArchiveIdentity(cache, retained, revision);
    await writeFile(join(cache, revision + '.served'), identity, { mode: 0o600 });
  }
  await rm(imageArchive(directory, interrupted));
  await rm(imageArchive(directory, replaced));
  await rm(managedImageArchive(cache, replaced));
  await writeFile(managedImageArchive(cache, replaced), 'unrelated bytes');
  await retireSupersededImages(cache, candidate, previous, scope, '');
  await assert.rejects(readFile(managedImageArchive(cache, interrupted)), { code: 'ENOENT' });
  assert.equal(await readFile(managedImageArchive(cache, replaced), 'utf8'), 'unrelated bytes');
});

test('an unrelated build or a changed main does not reach Compose', linux, async t => {
  const unrelated = await fixture(t, { builds: [{...build, headBranch: 'topic'}] });
  await assert.rejects(rolloutMain(unrelated.directory, '--initial', unrelated.run), /no successful release build/);
  assert.equal(unrelated.calls.some(call => call[0] === 'bash' || call[2] === 'download'), false);
  const moved = await fixture(t, { moveMain: true });
  await assert.rejects(rolloutMain(moved.directory, '--initial', moved.run), /main changed/);
  assert.equal(moved.calls.some(call => call[0] === 'bash'), false);
});

test('a deployment selected by the host accepts only its exact main revision', linux, async t => {
  const { directory, calls, run } = await fixture(t);
  await assert.rejects(rolloutMain(directory, '--initial', run, undefined,
    { expectedMain: 'latest' }), /full main revision/);
  assert.deepEqual(calls, []);
  await assert.rejects(rolloutMain(directory, '--initial', run, undefined,
    { expectedMain: previous }), /does not match the host-selected revision/);
  assert.equal(calls.length, 1);
  assert.deepEqual(await readdir(directory), []);
  await rolloutMain(directory, '--initial', run, undefined, { expectedMain: candidate });
  assert.deepEqual(calls.at(-1).slice(2), ['--verify-https', '--initial', join(directory, archive(candidate)), candidate]);
});

test('host-selected rollout distinguishes an exact active release build from failure or absence', linux, async t => {
  const building = { ...build, status: 'in_progress', conclusion: '' };
  const options = { expectedMain: candidate };
  for (const observed of [building, { ...building, status: 'queued' }]) {
    const fixtureRun = await fixture(t, { builds: [], observedBuilds: [observed] });
    await writeFile(join(fixtureRun.directory, archive(previous)), 'rollback image');
    await assert.rejects(rolloutMain(fixtureRun.directory, previous, fixtureRun.run, undefined, options),
      { code: 'BOOKSITE_RELEASE_PENDING' });
    assert.equal(fixtureRun.calls.some(call => call[0] === 'bash' || call[2] === 'download'), false);
  }
  for (const observedBuilds of [[], [{ ...building, headSha: previous }], [{ ...building, status: 'completed', conclusion: 'failure' }]]) {
    const fixtureRun = await fixture(t, { builds: [], observedBuilds });
    await writeFile(join(fixtureRun.directory, archive(previous)), 'rollback image');
    await assert.rejects(rolloutMain(fixtureRun.directory, previous, fixtureRun.run, undefined, options), /no successful release build/);
  }
});

test('an unchanged main verifies the retained release without downloading or replacing it', linux, async t => {
  const { directory, calls, run } = await fixture(t);
  await assert.rejects(rolloutMain(directory, candidate, run), /previous verified archive is missing/);
  assert.equal(calls.length, 1);
  calls.length = 0;
  const retained = join(directory, archive(candidate));
  await writeFile(retained, 'retained release');
  await rolloutMain(directory, candidate, run);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.at(-1).slice(2), ['--verify-current', retained, candidate]);
  assert.equal(await readFile(retained, 'utf8'), 'retained release');
});

test('missing rollback archive, divergent source, and interrupted downloads stop before replacement', linux, async t => {
  const missing = await fixture(t);
  await assert.rejects(rolloutMain(missing.directory, previous, missing.run), /previous verified archive is missing/);
  assert.equal(missing.calls.some(call => call[1] === 'run' || call[0] === 'bash'), false);
  const diverged = await fixture(t, { relation: 'diverged' });
  await assert.rejects(rolloutMain(diverged.directory, previous, diverged.run), /must be ahead/);
  const interrupted = await fixture(t, { downloadFails: true });
  await assert.rejects(rolloutMain(interrupted.directory, '--initial', interrupted.run), /interrupted/);
  assert.deepEqual(await readdir(interrupted.directory), []);
  assert.equal(interrupted.calls.some(call => call[0] === 'bash'), false);
});

test('takes the rollback revision from the fixed loopback backend when it is omitted', linux, async t => {
  const { directory, calls, run } = await fixture(t);
  await writeFile(join(directory, archive(previous)), 'previous release');
  await rolloutMain(directory, undefined, run, async (url, options) => {
    assert.equal(url.href, `http://127.0.0.1:${process.env.BOOKSITE_PORT || '4173'}/version.json`);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers, undefined);
    return Response.json({ repository: 'fengie/heaven_booksite', sha: previous }, {
      headers: { 'Cache-Control': 'no-store' }
    });
  });
  assert.deepEqual(calls.at(-1).slice(2), ['--verify-https', join(directory, archive(candidate)), candidate,
    join(directory, archive(previous)), previous]);
});

test('cached, malformed, and unrelated backend versions stop before GitHub or Compose', linux, async t => {
  const { directory, calls, run } = await fixture(t);
  for (const [payload, cache] of [
    [{ repository: 'fengie/heaven_booksite', sha: previous }, 'max-age=60'],
    [{ repository: 'fengie/heaven_booksite', sha: [previous] }, 'no-store'],
    [{ repository: 'fengie/unrelated', sha: previous }, 'no-store']
  ]) {
    await assert.rejects(rolloutMain(directory, undefined, run, async () =>
      Response.json(payload, { headers: { 'Cache-Control': cache } })), /installed Booksite revision|Booksite source revision/);
  }
  assert.deepEqual(calls, []);
});
