import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, link, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { memberHandle } from './community.mjs';

export const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const validSlug = slug => typeof slug === 'string' && slug.length <= 96 && slugPattern.test(slug);

export function createNovelCatalog(directory) {
  const root = join(directory, '.novels');
  const libraries = new Map();
  const edits = new Map();
  const folder = slug => join(root, slug);
  async function read(slug) {
    if (!validSlug(slug)) return null;
    try {
      const novel = JSON.parse(await readFile(join(folder(slug), 'novel.json'), 'utf8'));
      if (novel.slug !== slug || typeof novel.title !== 'string' || !novel.title ||
          typeof novel.synopsis !== 'string' || (novel.owner !== undefined &&
          (typeof novel.owner !== 'string' || novel.owner === 'owner' || !memberHandle.test(novel.owner) ||
            typeof novel.authorName !== 'string' || !novel.authorName))) throw new Error('Invalid saved novel.');
      return novel;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  async function list() {
    const entries = await readdir(root, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    return (await Promise.all(entries.filter(entry => entry.isDirectory() && validSlug(entry.name))
      .map(entry => read(entry.name)))).filter(Boolean).sort((a, b) => a.slug.localeCompare(b.slug));
  }
  async function create(novel) {
    if (!validSlug(novel.slug)) throw new Error('Invalid novel address.');
    await mkdir(folder(novel.slug), { recursive: true, mode: 0o700 });
    return writeNovel(novel, link);
  }
  async function writeNovel(novel, commit) {
    const dir = folder(novel.slug);
    const temp = join(dir, '.' + randomUUID() + '.tmp');
    try {
      await writeFile(temp, JSON.stringify(novel) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      await commit(temp, join(dir, 'novel.json'));
      if (process.platform === 'linux') {
        for (const path of [dir, root, directory]) {
          const handle = await open(path, 'r');
          try { await handle.sync(); } finally { await handle.close(); }
        }
      }
      return true;
    } catch (error) {
      if (error.code === 'EEXIST' && commit === link) return false;
      throw error;
    } finally {
      await rm(temp, { force: true });
    }
  }
  function edit(slug, owner, { title, synopsis, coverPostId }, revision) {
    const previous = edits.get(slug) ?? Promise.resolve();
    const operation = previous.catch(() => {}).then(async () => {
      const novel = await read(slug);
      if (!novel || (novel.owner ?? 'owner') !== owner) return 'missing';
      if ((novel.revision ?? '') !== revision) return 'conflict';
      await writeNovel({ ...novel, title, synopsis,
        coverPostId: coverPostId === undefined ? novel.coverPostId : coverPostId ?? undefined,
        revision: randomUUID() }, rename);
      return 'saved';
    });
    edits.set(slug, operation);
    return operation.finally(() => {
      if (edits.get(slug) === operation) edits.delete(slug);
    });
  }
  function chapters(slug) {
    if (!validSlug(slug)) throw new Error('Invalid novel address.');
    if (!libraries.has(slug)) libraries.set(slug, createLibrary(join(folder(slug), 'chapters')));
    return libraries.get(slug);
  }
  return { read, list, create, edit, chapters };
}

const validStoredChapter = (chapter, slug) => chapter?.slug === slug &&
  Number.isInteger(chapter.number) && chapter.number >= 0 && chapter.number <= 10000 &&
  typeof chapter.title === 'string' && chapter.title.length > 0 &&
  typeof chapter.body === 'string' && chapter.body.length > 0;

const chapterMetadata = chapter => chapter ? {
  slug: chapter.slug, number: chapter.number, title: chapter.title, opening: chapter.opening
} : null;
const recordMetadata = record => ({
  draft: chapterMetadata(record.draft), published: chapterMetadata(record.published),
  hasUnpublishedChanges: Boolean(record.published &&
    (record.draft.number !== record.published.number ||
      record.draft.title !== record.published.title ||
      record.draft.body !== record.published.body ||
      (record.draft.illustration === true) !== (record.published.illustration === true) ||
      (record.draft.opening ?? '') !== (record.published.opening ?? '')))
});

export function createLibrary(directory) {
  let pending = Promise.resolve();
  let indexPromise;

  async function ready() {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await access(directory, constants.R_OK | constants.W_OK);
  }

  async function read(slug) {
    if (!validSlug(slug)) return null;
    try {
      const record = JSON.parse(await readFile(join(directory, slug + '.json'), 'utf8'));
      if (!validStoredChapter(record?.draft, slug) || (record.published != null && !validStoredChapter(record.published, slug)))
        throw new Error('Invalid saved chapter record.');
      return record;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function loadIndex() {
    await ready();
    const files = await readdir(directory, { withFileTypes: true });
    const slugs = files.filter(file => file.isFile() && file.name.endsWith('.json'))
      .map(file => file.name.slice(0, -5)).filter(validSlug);
    const entries = await Promise.all(slugs.map(async slug => {
      const record = await read(slug);
      return record && [slug, recordMetadata(record)];
    }));
    return new Map(entries.filter(Boolean));
  }

  function index() {
    indexPromise ??= loadIndex().catch(error => {
      indexPromise = undefined;
      throw error;
    });
    return indexPromise;
  }

  async function list() {
    return Array.from((await index()).values());
  }

  function save(slug, chapter, intent, revision) {
    const operation = pending.then(async () => {
      await ready();
      const previous = await read(slug);
      if ((previous?.revision ?? '') !== revision || (intent === 'unpublish' && !previous?.published)) return false;
      const entries = await index();
      const next = {
        revision: randomUUID(),
        draft: intent === 'unpublish' ? previous.draft : chapter,
        published: intent === 'publish' ? chapter : intent === 'unpublish' ? null : previous?.published ?? null
      };
      const temp = join(directory, '.' + randomUUID() + '.tmp');
      try {
        await writeFile(temp, JSON.stringify(next) + '\n', { flag: 'wx', mode: 0o600, flush: true });
        await rename(temp, join(directory, slug + '.json'));
        // Rename is the visible change even if the later durability check fails.
        entries.set(slug, recordMetadata(next));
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
