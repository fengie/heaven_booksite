import { lstat, mkdir, readFile, readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const name = 'managed-images';
const revisionPattern = /^[a-f0-9]{40}$/;
const retired = /^([a-f0-9]{40})\.served$/;

export const imageArchive = (directory, revision) => join(directory, 'booksite-image-' + revision + '.tar.gz');

async function checkCache(directory) {
  const stat = await lstat(directory);
  if (basename(directory) !== name || !stat.isDirectory() || stat.uid !== process.getuid() ||
      (stat.mode & 0o077) || await realpath(directory) !== directory) {
    throw new Error('Use the private Booksite managed image cache.');
  }
}

export async function openManagedImageCache(root) {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await checkCache(directory);
  return directory;
}

async function ownedFile(file, links = 1n) {
  try {
    const stat = await lstat(file, { bigint: true });
    return stat.isFile() && stat.uid === BigInt(process.getuid()) && stat.nlink === links ? stat : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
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
  const enrollment = await ownedFile(imageArchive(directory, revision), 2n);
  return stat && enrollment && stat.dev === enrollment.dev && stat.ino === enrollment.ino
    ? ['v2', stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : '';
}

async function bindDeployment(directory, scope) {
  const binding = join(directory, '.deployment');
  try {
    await writeFile(binding, scope, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (await ownedMetadata(binding) !== scope) throw new Error('The managed image cache belongs to another deployment.');
}

// The caller holds both Compose locks and has just verified the replacement.
export async function retireSupersededImages(directory, current, previous, scope, previousIdentity) {
  if (!directory || !revisionPattern.test(current ?? '') || !revisionPattern.test(previous ?? '') ||
      current === previous || typeof scope !== 'string' || scope.length > 1024 ||
      !/^[a-z0-9][a-z0-9_-]*:[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(scope)) {
    throw new Error('Provide the verified Booksite revisions and the owning deployment.');
  }
  directory = resolve(directory);
  await checkCache(directory);

  await bindDeployment(directory, scope);

  // Both the supplied rollback path and its identity must match the file
  // selected before import and verified while still serving.
  if (previousIdentity && await managedArchiveIdentity(directory, imageArchive(dirname(directory), previous), previous) === previousIdentity) {
    try {
      await writeFile(join(directory, previous + '.served'), previousIdentity, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }

  for (const entry of await readdir(directory)) {
    const match = retired.exec(entry);
    if (!match || match[1] === current || match[1] === previous) continue;
    const marker = join(directory, entry);
    const verifiedIdentity = await ownedMetadata(marker);
    if (!verifiedIdentity) continue;
    const archive = imageArchive(dirname(directory), match[1]);
    if (await managedArchiveIdentity(directory, archive, match[1]) !== verifiedIdentity) continue;
    await unlink(archive);
    await unlink(imageArchive(directory, match[1]));
    await unlink(marker);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [action, ...args] = process.argv.slice(2);
    if (action === '--identity' && args.length === 3) {
      process.stdout.write(await managedArchiveIdentity(...args));
    } else {
      await retireSupersededImages(action, ...args);
    }
  } catch {
    console.error('Booksite managed image retirement did not complete.');
    process.exitCode = 1;
  }
}
