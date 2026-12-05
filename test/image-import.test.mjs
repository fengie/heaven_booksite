import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { importVerifiedImage } from '../scripts/import-verified-image.mjs';

const revision = 'a'.repeat(40);
const repository = 'fengie/heaven_booksite';
const image = 'heaven-booksite:sha-' + revision;

async function archiveFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-image-test-'));
  const archive = join(directory, 'download.tar.gz');
  t.after(async () => {
    await rm(archive, { force: true });
    await rmdir(directory);
  });
  await writeFile(archive, 'signed fixture');
  return archive;
}

test('imports exactly the private file verified for the main workflow and checks source labels', async t => {
  const archive = await archiveFixture(t);
  let snapshot;
  const calls = [];
  const run = async (command, args) => {
    calls.push(command + ' ' + args.slice(0, 2).join(' '));
    if (command === 'gh') {
      snapshot = args[2];
      assert.notEqual(snapshot, archive);
      assert.equal(await readFile(snapshot, 'utf8'), 'signed fixture');
      assert.deepEqual(args.slice(3), [
        '--repo', repository, '--signer-workflow', repository + '/.github/workflows/booksite.yml',
        '--source-ref', 'refs/heads/main', '--source-digest', revision, '--deny-self-hosted-runners'
      ]);
      await writeFile(archive, 'replacement fixture');
    } else if (args[1] === 'load') {
      assert.deepEqual(args, ['image', 'load', '--input', snapshot]);
      assert.equal(await readFile(snapshot, 'utf8'), 'signed fixture');
    } else {
      assert.equal(args.at(-1), image);
      return { stdout: JSON.stringify({
        'org.opencontainers.image.revision': revision,
        'org.opencontainers.image.source': 'https://github.com/' + repository
      }) };
    }
  };
  assert.equal(await importVerifiedImage(archive, revision, run), image);
  assert.deepEqual(calls, ['gh attestation verify', 'docker image load', 'docker image inspect']);
  await assert.rejects(readFile(snapshot), { code: 'ENOENT' });
});

test('failed attestation prevents all Docker calls and removes the staged archive', async t => {
  const archive = await archiveFixture(t);
  let snapshot;
  await assert.rejects(importVerifiedImage(archive, revision, async (command, args) => {
    assert.equal(command, 'gh');
    snapshot = args[2];
    throw new Error('Signature rejected');
  }), /Signature rejected/);
  await assert.rejects(readFile(snapshot), { code: 'ENOENT' });
  await assert.rejects(rmdir(dirname(snapshot)), { code: 'ENOENT' });
});

test('refuses invalid revision or imported image identity', async t => {
  const archive = await archiveFixture(t);
  await assert.rejects(importVerifiedImage(archive, 'main', () => assert.fail('No command expected')), /Usage/);
  await assert.rejects(importVerifiedImage(archive, revision, async (command, args) => {
    if (command === 'docker' && args[1] === 'inspect') return { stdout: '{}' };
  }), /image labels do not match/);
});
