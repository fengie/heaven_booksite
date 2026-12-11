import { execFile } from 'node:child_process';
import { link, lstat, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { observeBackendRevision } from './check-deployed-revision.mjs';
import { verifyImageArchive } from './import-verified-image.mjs';
import { imageArchive, managedImageArchive, openManagedImageCache, pendingManagedImage, syncArchivePath } from './managed-image-cache.mjs';

const exec = promisify(execFile);
const repository = 'fengie/heaven_booksite';
const workflow = 'booksite.yml';
const sha = /^[a-f0-9]{40}$/;
const rollout = fileURLToPath(new URL('./rollout-compose.sh', import.meta.url));

async function archiveExists(path) {
  try {
    const file = await lstat(path);
    if (!file.isFile()) throw new Error('Use a regular file for each Booksite archive.');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function publishArchive(file, destination) {
  try {
    await link(file, destination);
  } catch (error) {
    if (error.code !== 'EEXIST' || !await archiveExists(destination)) throw error;
  }
}

const usage = 'Usage: node scripts/rollout-main.mjs ARCHIVE_DIRECTORY [--initial | PREVIOUS_SHA] [--expected-main SHA] [--managed-cache]';

export async function rolloutMain(archiveDirectory, previous, run = exec, fetchResponse = fetch,
  { expectedMain, managedCache = false, env = process.env } = {}) {
  if (!archiveDirectory || (previous !== undefined && previous !== '--initial' && !sha.test(previous)))
    throw new Error(usage);
  if (typeof process.getuid !== 'function') throw new Error('Run this entry point on the Linux Compose host.');
  if (expectedMain !== undefined && (typeof expectedMain !== 'string' || !sha.test(expectedMain)))
    throw new Error('Supply a full main revision selected by the host.');

  const initial = previous === '--initial';
  if (managedCache && (initial || expectedMain === undefined)) throw new Error(usage);
  if (previous === undefined)
    previous = await observeBackendRevision(process.env.BOOKSITE_PORT || '4173', fetchResponse);

  const currentMain = async () => (await run('gh', ['api', `repos/${repository}/git/ref/heads/main`,
    '--jq', '.object.sha'], { timeout: 15000 })).stdout.trim();
  const candidate = await currentMain();
  if (!sha.test(candidate)) throw new Error('GitHub did not return an exact Booksite main revision.');
  if (expectedMain !== undefined && candidate !== expectedMain)
    throw new Error('Booksite main does not match the host-selected revision.');
  const alreadyCurrent = !initial && candidate === previous;
  if (!initial && !alreadyCurrent) {
    const relation = await run('gh', ['api', `repos/${repository}/compare/${previous}...${candidate}`,
      '--jq', '.status'], { timeout: 15000 });
    if (relation.stdout.trim() !== 'ahead') throw new Error('Booksite main must be ahead of the previous release.');
  }

  const directory = resolve(archiveDirectory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const archiveRoot = await lstat(directory);
  if (!archiveRoot.isDirectory() || archiveRoot.uid !== process.getuid() || (archiveRoot.mode & 0o077))
    throw new Error('Use a private archive directory owned by the deployment account.');
  const scope = (env.BOOKSITE_COMPOSE_PROJECT || 'heaven-booksite') + ':' + (env.BOOKSITE_CHAPTER_VOLUME ?? '');
  const cache = await openManagedImageCache(directory, { scope, create: managedCache });
  const candidatePath = imageArchive(directory, candidate);
  const previousPath = imageArchive(directory, previous);
  const verifyDownload = async (file, revision = candidate) => {
    try {
      await verifyImageArchive(file, revision, (command, args) => run(command, args, { timeout: 180000 }));
    } catch {
      throw new Error('Downloaded Booksite archive attestation verification failed.');
    }
  };
  const findAttestedArchive = async revision => {
    let rejection, recoveryExists = false;
    for (const recovery of [true, false]) {
      const file = await pendingManagedImage(cache, revision, recovery);
      if (!file) continue;
      if (recovery) recoveryExists = true;
      try {
        await verifyDownload(file, revision);
        return { file };
      } catch (error) {
        rejection ??= error;
      }
    }
    return { rejection, recoveryExists };
  };
  const publishManagedArchive = async (pending, destination) => {
    // The data and private recovery pathname must survive before the root link.
    await syncArchivePath(pending);
    await syncArchivePath(dirname(pending));
    await syncArchivePath(cache);
    await publishArchive(pending, destination);
  };
  if (!initial && !await archiveExists(previousPath)) {
    const retained = cache ? await findAttestedArchive(previous) : {};
    if (retained.rejection) throw retained.rejection;
    if (!retained.file)
      throw new Error('The previous verified archive is missing. No replacement was attempted.');
    await publishManagedArchive(retained.file, previousPath);
  }
  const candidateExists = await archiveExists(candidatePath);
  let pending = null;
  let recovering = false;
  let rejectedPending;
  if (!candidateExists && managedCache) {
    const retained = await findAttestedArchive(candidate);
    pending = retained.file ?? null;
    if (retained.recoveryExists) throw retained.rejection;
    // Preserve rejected bytes and use one separately verified download only
    // when the recovery slot is free.
    rejectedPending = retained.rejection;
    recovering = Boolean(rejectedPending);
  }
  if (!candidateExists && !pending) {
    const listBuilds = async filter => {
      const { stdout } = await run('gh', ['run', 'list', '--repo', repository, '--workflow', workflow,
        '--branch', 'main', '--commit', candidate, '--event', 'push', ...filter,
        '--limit', '1', '--json', 'databaseId,headSha,headBranch,event,status,conclusion'], { timeout: 15000 });
      return JSON.parse(stdout)[0];
    };
    const exact = build => build?.headSha === candidate && build.headBranch === 'main' && build.event === 'push' &&
      Number.isSafeInteger(build.databaseId) && build.databaseId > 0;
    const build = await listBuilds(['--status', 'success']);
    if (!exact(build) || build.conclusion !== 'success') {
      if (!initial && expectedMain !== undefined) {
        const observed = await listBuilds([]);
        if (exact(observed) && ['queued', 'in_progress'].includes(observed.status) && observed.conclusion === '') {
          if (await currentMain() !== candidate) throw new Error('Booksite main changed while checking release status.');
          throw Object.assign(new Error('The exact signed Booksite release is still building.'), { code: 'BOOKSITE_RELEASE_PENDING' });
        }
      }
      throw rejectedPending ?? new Error('The exact Booksite main revision has no successful release build yet.');
    }
    const stage = await mkdtemp(join(directory, '.download-'));
    try {
      await run('gh', ['run', 'download', String(build.databaseId), '--repo', repository,
        '--name', `booksite-image-${candidate}`, '--dir', stage], { timeout: 180000 });
      const file = join(stage, 'booksite-image.tar.gz');
      if (!await archiveExists(file)) throw new Error('The build did not supply its Booksite archive.');
      await verifyDownload(file);
      if (managedCache) {
        if ((await readdir(stage)).length !== 1) throw new Error('Unexpected files in the Booksite download.');
        await syncArchivePath(file);
        await syncArchivePath(stage);
        const managed = managedImageArchive(cache, candidate, recovering);
        // Moving the nonempty directory enrolls one verified file atomically.
        // A competing nonempty slot is preserved and independently verified.
        try {
          await rename(stage, dirname(managed));
          pending = managed;
        } catch (error) {
          if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
          pending = await pendingManagedImage(cache, candidate, recovering);
          if (pending) await verifyDownload(pending);
          else if (!await archiveExists(candidatePath)) throw error;
        }
      } else {
        await publishArchive(file, candidatePath);
      }
    } finally {
      await rm(stage, { force: true, recursive: true });
    }
  }
  if (pending) await publishManagedArchive(pending, candidatePath);
  if (cache) {
    // Another attempt may have created a visible link and stopped before sync.
    await syncArchivePath(candidatePath);
    if (!initial && !alreadyCurrent) await syncArchivePath(previousPath);
    await syncArchivePath(directory);
  }

  if (await currentMain() !== candidate) throw new Error('Booksite main changed while preparing the archive.');
  if (alreadyCurrent) return run('bash', [rollout, '--verify-current', candidatePath, candidate]);
  const args = initial ? ['--initial', candidatePath, candidate] : [candidatePath, candidate, previousPath, previous];
  return run('bash', [rollout, '--verify-https', ...(managedCache ? ['--managed-cache', cache] : []), ...args]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
      initial: { type: 'boolean' }, 'expected-main': { type: 'string' }, 'managed-cache': { type: 'boolean' }
    } });
    const [directory, previous, ...extra] = positionals;
    if (extra.length || (values.initial && previous !== undefined)) throw new Error(usage);
    const result = await rolloutMain(directory, values.initial ? '--initial' : previous,
      undefined, undefined, { expectedMain: values['expected-main'], managedCache: values['managed-cache'] });
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
  } catch (error) {
    if (error.stdout) process.stdout.write(error.stdout);
    if (error.stderr) process.stderr.write(error.stderr);
    process.stderr.write(`Booksite rollout failed: ${error.message}\n`);
    process.exitCode = error.code === 'BOOKSITE_RELEASE_PENDING' ? 75 : 1;
  }
}
