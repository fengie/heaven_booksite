import { lstat, mkdtemp, open, readFile, readdir, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const name = 'managed-images';
const revisionPattern = /^[a-f0-9]{40}$/;
const retired = /^([a-f0-9]{40})\.served$/;
const deploymentPattern = /^[a-z0-9][a-z0-9_-]*:[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

export const imageArchive = (directory, revision) => join(directory, 'booksite-image-' + revision + '.tar.gz');
export const managedImageArchive = (directory, revision, recovery = false) =>
  join(directory, recovery ? revision + '.recovered' : revision, 'booksite-image.tar.gz');

export async function syncArchivePath(path) {
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function isPrivateDirectory(directory) {
  const stat = await lstat(directory);
  return stat.isDirectory() && stat.uid === process.getuid() &&
    (stat.mode & 0o077) === 0 && await realpath(directory) === directory;
}

async function checkCache(directory) {
  if (basename(directory) !== name || !await isPrivateDirectory(directory)) {
    throw new Error('Use the private Booksite managed image cache.');
  }
}

export async function openManagedImageCache(root, { scope, create = true } = {}) {
  const directory = join(root, name);
  if (create && !await archiveStat(directory)) {
    validateScope(scope);
    const stage = await mkdtemp(join(root, '.managed-init-'));
    try {
      await writeFile(join(stage, '.deployment'), scope, { flag: 'wx', mode: 0o600, flush: true });
      await syncArchivePath(stage);
      // Publish the directory and its complete binding together. A competing
      // nonempty directory remains the authority and is checked below.
      try {
        await rename(stage, directory);
      } catch (error) {
        if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
      }
    } finally {
      await rm(stage, { force: true, recursive: true });
    }
  }
  try {
    await checkCache(directory);
  } catch (error) {
    if (!create && error.code === 'ENOENT') return null;
    throw error;
  }
  validateScope(scope);
  await checkDeployment(directory, scope);
  if (create) await syncArchivePath(root);
  return directory;
}

async function archiveStat(file) {
  try {
    return await lstat(file, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function ownedFile(file, links = 1n) {
  const stat = await archiveStat(file);
  return stat?.isFile() && stat.uid === BigInt(process.getuid()) && stat.nlink === links ? stat : null;
}

const stableIdentity = stat => ['v3', stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs].join(':');

async function managedFile(file, links) {
  try {
    return await isPrivateDirectory(dirname(file)) ? ownedFile(file, links) : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function pendingManagedImage(directory, revision, recovery = false) {
  if (!revisionPattern.test(revision ?? '')) throw new Error('A verified Booksite revision is required.');
  await checkCache(directory);
  const file = managedImageArchive(directory, revision, recovery);
  return await managedFile(file, 1n) ? file : null;
}

async function findEnrollment(directory, revision, links, matches) {
  for (const recovery of [false, true]) {
    const file = managedImageArchive(directory, revision, recovery);
    const stat = await managedFile(file, links);
    if (stat && matches(stat)) return file;
  }
  return null;
}

async function ownedMetadata(file) {
  const stat = await ownedFile(file);
  return stat && (stat.mode & 0o077n) === 0n && stat.size <= 1024n ? readFile(file, 'utf8') : null;
}

export async function managedArchiveIdentity(directory, archive, revision) {
  if (!revisionPattern.test(revision ?? '')) throw new Error('A verified Booksite revision is required.');
  directory = resolve(directory);
  await checkCache(directory);
  if (resolve(archive) !== imageArchive(dirname(directory), revision)) return '';
  const stat = await ownedFile(archive, 2n);
  const enrollment = stat && await findEnrollment(directory, revision, 2n,
    linked => stat.dev === linked.dev && stat.ino === linked.ino);
  return enrollment
    ? stableIdentity(stat) + ':' + stat.ctimeNs : '';
}

function validateScope(scope) {
  if (typeof scope !== 'string' || scope.length > 1024 || !deploymentPattern.test(scope))
    throw new Error('Provide the owning Compose project and volume for this archive directory.');
}

async function checkDeployment(directory, scope) {
  if (await ownedMetadata(join(directory, '.deployment')) !== scope)
    throw new Error('The managed image cache belongs to another deployment or lacks a valid deployment binding.');
}

const imageId = /^sha256:[a-f0-9]{64}$/;
const exec = promisify(execFile);
async function runDocker(args) {
  const { stdout } = await exec('docker', args, { timeout: 15000 });
  return stdout.trim();
}

async function retireLoadedImage(revision, id, docker) {
  const tag = 'heaven-booksite:sha-' + revision;
  const observed = await docker(['image', 'ls', '--no-trunc', '--quiet', '--filter', 'reference=' + tag]);
  if (!observed) return true; // Also resumes a crash after removal, before unlink.
  if (observed !== id) return false;
  const tags = JSON.parse(await docker(['image', 'inspect', '--format', '{{json .RepoTags}}', id]));
  if (!Array.isArray(tags) || tags.length !== 1 || tags[0] !== tag) return false;
  if (await docker(['container', 'ls', '--all', '--quiet', '--filter', 'ancestor=' + id])) return false;
  // Bind both the served tag and digest at removal. An ID alone could remove
  // another owner's sole tag after a rename. Unsupported engines must defer.
  await docker(['image', 'rm', '--no-prune', tag + '@' + id]);
  return true;
}

// The caller holds both Compose locks and has just verified the replacement.
export async function retireSupersededImages(directory, current, previous, scope, previousIdentity,
  previousImage = '', docker = runDocker) {
  if (!directory || !revisionPattern.test(current ?? '') || !revisionPattern.test(previous ?? '') ||
      current === previous || typeof scope !== 'string' || scope.length > 1024 ||
      !deploymentPattern.test(scope)) {
    throw new Error('Provide the verified Booksite revisions and the owning deployment.');
  }
  directory = resolve(directory);
  await checkCache(directory);

  await checkDeployment(directory, scope);

  // Both the supplied rollback path and its identity must match the file
  // selected before import and verified while still serving.
  if (previousIdentity && await managedArchiveIdentity(directory, imageArchive(dirname(directory), previous), previous) === previousIdentity) {
    try {
      const receipt = imageId.test(previousImage) ? previousIdentity + '\n' + previousImage : previousIdentity;
      await writeFile(join(directory, previous + '.served'), receipt, { flag: 'wx', mode: 0o600, flush: true });
      await syncArchivePath(directory);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }

  for (const entry of await readdir(directory)) {
    const match = retired.exec(entry);
    if (!match || match[1] === current || match[1] === previous) continue;
    const marker = join(directory, entry);
    const receipt = await ownedMetadata(marker);
    if (!receipt) continue;
    const [verifiedIdentity, id, extra] = receipt.split('\n');
    if (!verifiedIdentity || extra !== undefined || (id !== undefined && !imageId.test(id))) continue;
    const archive = imageArchive(dirname(directory), match[1]);
    let enrollment;
    if (await managedArchiveIdentity(directory, archive, match[1]) === verifiedIdentity) {
      enrollment = await findEnrollment(directory, match[1], 2n,
        stat => stableIdentity(stat) + ':' + stat.ctimeNs === verifiedIdentity);
      if (!enrollment) continue;
      // Old archive-only receipts never authorize a Docker operation.
      if (id) {
        try {
          if (!await retireLoadedImage(match[1], id, docker)) continue;
        } catch {
          console.error('Booksite image retirement deferred. Retaining the archive for retry.');
          continue;
        }
        if (await managedArchiveIdentity(directory, archive, match[1]) !== verifiedIdentity ||
            await ownedMetadata(marker) !== receipt) continue;
      }
      await unlink(archive);
    } else {
      // If cleanup stopped after removing the root name, unlink changed ctime.
      // Resume only the exact surviving inode and only while the root is absent.
      if (await archiveStat(archive)) continue;
      const identity = verifiedIdentity.slice(0, verifiedIdentity.lastIndexOf(':'));
      enrollment = await findEnrollment(directory, match[1], 1n,
        stat => stat.birthtimeNs > 0n && stableIdentity(stat) === identity);
      if (!enrollment) continue;
    }
    await unlink(enrollment);
    try {
      await rmdir(dirname(enrollment));
    } catch (error) {
      if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error;
    }
    await unlink(marker);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [action, ...args] = process.argv.slice(2);
    if (action === '--assert-managed' && args.length === 4) {
      const [scope, cache, candidate, previous] = args;
      const root = dirname(resolve(candidate));
      if (dirname(resolve(previous)) !== root || resolve(cache) !== join(root, name) ||
          !await openManagedImageCache(root, { scope, create: false }))
        throw new Error('Both managed archives must belong to the owning archive directory.');
    } else if (action === '--assert-scope' && (args.length === 2 || args.length === 3)) {
      const [scope, ...archives] = args;
      for (const directory of new Set(archives.map(archive => dirname(resolve(archive))))) {
        if (basename(directory) === name || basename(dirname(directory)) === name)
          throw new Error('Use the original Booksite archive pathname.');
        await openManagedImageCache(directory, { scope, create: false });
      }
    } else if (action === '--identity' && args.length === 3) {
      process.stdout.write(await managedArchiveIdentity(...args));
    } else {
      if (args.length > 5) throw new Error('Unexpected retirement arguments.');
      await retireSupersededImages(action, ...args);
    }
  } catch {
    console.error('Booksite managed archive verification or retirement did not complete.');
    process.exitCode = 1;
  }
}
