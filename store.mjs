import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const validSlug = slug => typeof slug === 'string' && slug.length <= 96 && slugPattern.test(slug);

export function createLibrary(directory) {
  let pending = Promise.resolve();

  async function ready() {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await access(directory, constants.R_OK | constants.W_OK);
  }

  async function read(slug) {
    if (!validSlug(slug)) return null;
    try {
      return JSON.parse(await readFile(join(directory, slug + '.json'), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function list() {
    await ready();
    const files = await readdir(directory, { withFileTypes: true });
    const slugs = files.filter(file => file.isFile() && file.name.endsWith('.json'))
      .map(file => file.name.slice(0, -5)).filter(validSlug);
    const records = await Promise.all(slugs.map(read));
    return records.filter(Boolean);
  }

  function save(slug, chapter, intent, revision) {
    const operation = pending.then(async () => {
      await ready();
      const previous = await read(slug);
      if ((previous?.revision ?? '') !== revision || (intent === 'unpublish' && !previous?.published)) return false;
      const next = {
        revision: randomUUID(),
        draft: intent === 'unpublish' ? previous.draft : chapter,
        published: intent === 'publish' ? chapter : intent === 'unpublish' ? null : previous?.published ?? null
      };
      const temp = join(directory, '.' + randomUUID() + '.tmp');
      try {
        await writeFile(temp, JSON.stringify(next) + '\n', { flag: 'wx', mode: 0o600, flush: true });
        await rename(temp, join(directory, slug + '.json'));
        // The Linux serving image must persist the renamed directory entry
        // as well as the file contents before acknowledging a save.
        if (process.platform === 'linux') {
          const parent = await open(directory, 'r');
          try {
            await parent.sync();
          } finally {
            await parent.close();
          }
        }
      } finally {
        await rm(temp, { force: true });
      }
      return true;
    });
    pending = operation.catch(() => {});
    return operation;
  }

  return { read, list, ready, save };
}
