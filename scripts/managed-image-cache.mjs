import { lstat, mkdir, readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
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

export async function openManagedImageCache(root, { create = true } = {}) {
  const directory = join(root, name);
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await checkCache(directory);
  } catch (error) {
    if (!create && error.code === 'ENOENT') return null;
    throw error;
  }
  return directory;
}

async function fileStatus(file) {
  try {
    const stat = await lstat(file);
    return stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1 ? 'owned' : 'unknown';
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    throw error;
  }
}

// The caller holds both Compose locks and has just verified the replacement.
export async function retireSupersededImages(directory, current, previous) {
  if (!directory || !revisionPattern.test(current ?? '') || !revisionPattern.test(previous ?? '') || current === previous) {
    throw new Error('Provide the verified current and previous Booksite revisions.');
  }
  directory = resolve(directory);
  await checkCache(directory);

  // Record only images that were independently verified while actually serving.
  if (await fileStatus(imageArchive(directory, previous)) === 'owned') {
    try {
      await writeFile(join(directory, previous + '.served'), '', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }

  for (const entry of await readdir(directory)) {
    const match = retired.exec(entry);
    if (!match || match[1] === current || match[1] === previous) continue;
    const marker = join(directory, entry);
    if (await fileStatus(marker) !== 'owned') continue;
    const archive = imageArchive(directory, match[1]);
    const status = await fileStatus(archive);
    if (status === 'unknown') continue;
    if (status === 'owned') await unlink(archive);
    await unlink(marker);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await retireSupersededImages(...process.argv.slice(2));
  } catch {
    console.error('Booksite managed image retirement did not complete.');
    process.exitCode = 1;
  }
}
