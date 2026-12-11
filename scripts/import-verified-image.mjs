import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const repository = 'fengie/heaven_booksite';
const exec = promisify(execFile);

export function verifyImageArchive(archive, revision, run) {
  return run('gh', ['attestation', 'verify', archive, '--repo', repository,
    '--signer-workflow', repository + '/.github/workflows/booksite.yml',
    '--source-ref', 'refs/heads/main', '--source-digest', revision, '--deny-self-hosted-runners']);
}

export async function importVerifiedImage(archive, revision, run = exec) {
  if (!archive || !/^[a-f0-9]{40}$/.test(revision ?? '')) {
    throw new Error('Usage: node scripts/import-verified-image.mjs ARCHIVE SOURCE_SHA');
  }
  const staging = await mkdtemp(join(tmpdir(), 'booksite-image-import-'));
  const snapshot = join(staging, 'booksite-image.tar.gz');
  const image = 'heaven-booksite:sha-' + revision;
  try {
    await copyFile(archive, snapshot);
    await verifyImageArchive(snapshot, revision, run);
    await run('docker', ['image', 'load', '--input', snapshot]);
    const { stdout } = await run('docker', ['image', 'inspect', '--format', '{{json .Config.Labels}}', image]);
    const labels = JSON.parse(stdout);
    if (labels?.['org.opencontainers.image.revision'] !== revision ||
        labels?.['org.opencontainers.image.source'] !== 'https://github.com/' + repository) {
      throw new Error('The imported image labels do not match the requested source.');
    }
    return image;
  } finally {
    await rm(snapshot, { force: true });
    await rmdir(staging);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [archive, revision, ...extra] = process.argv.slice(2);
    if (extra.length) throw new Error('Usage: node scripts/import-verified-image.mjs ARCHIVE SOURCE_SHA');
    const image = await importVerifiedImage(archive, revision, async (command, args) => {
      try {
        return await exec(command, args, { windowsHide: true });
      } catch {
        if (command === 'gh') throw new Error('Archive attestation verification failed.');
        throw new Error(`Docker image ${args[1]} failed.`);
      }
    });
    console.log(image);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
