import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, link, mkdir, mkdtemp, open, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { memberHandle } from './community.mjs';

export const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const validSlug = slug => typeof slug === 'string' && slug.length <= 96 && slugPattern.test(slug);
export const validAlternativeId = id => typeof id === 'string' &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
const maxAlternatives = 16;
const validAlternativeText = item => typeof item?.name === 'string' && item.name.length > 0 &&
  item.name.length <= 80 && typeof item.body === 'string' && item.body.length <= 180000;
const validCheckpoint = item => validAlternativeId(item?.revision) &&
  typeof item.recordedAt === 'string' && !Number.isNaN(Date.parse(item.recordedAt));
export const validEditionDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const editionDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function chapterReviewSnapshot(record, editionKey, left, right) {
  const savedDraftOnly = right === undefined;
  if (left === right || (savedDraftOnly && left !== 'draft')) return null;
  const { draft, alternatives = [], revision } = record;
  const ids = savedDraftOnly ? [left] : [left, right];
  const versions = ids.map(id => id === 'draft' ? { name: 'Current saved draft', body: draft.body, revision } :
    alternatives.find(choice => choice.id === id && !choice.archived));
  if (!versions.every(Boolean)) return null;
  return {
    schema: savedDraftOnly ? 'heaven-booksite/saved-draft-review/v1' : 'heaven-booksite/chapter-review/v1',
    chapter: { number: draft.number, title: draft.title },
    versions: versions.map(({ name, body, revision: storedRevision }, index) => ({
      side: savedDraftOnly ? 'draft' : index === 0 ? 'left' : 'right',
      name,
      revision: editionDigest([editionKey, draft.slug, ids[index], storedRevision ?? null, name, body]),
      body
    }))
  };
}

const validCorrespondence = item => typeof item?.name === 'string' && item.name.length > 0 && item.name.length <= 80 &&
  Array.isArray(item.chapters) && item.chapters.length === 2 && item.chapters.some(side => side?.length > 0) &&
  item.chapters.every(side => Array.isArray(side) && side.length <= 4 &&
    side.every(row => Array.isArray(row) && row.length === 2 && validSlug(row[0]) && validEditionDigest(row[1])) &&
    new Set(side.map(row => row[0])).size === side.length);
const worldbuildingFile = '.worldbuilding.json';
const chapterHistoryFolder = '.chapter-revisions';
export const worldbuildingKinds = Object.freeze({ rule: 'Lore or rule', timeline: 'Timeline', plot: 'Plot point' });
const validWorldbuildingNote = note => typeof note?.kind === 'string' && Object.hasOwn(worldbuildingKinds, note.kind) &&
  typeof note.title === 'string' && note.title.length > 0 && note.title.length <= 120 &&
  typeof note.body === 'string' && note.body.length > 0 && note.body.length <= 8000;

async function syncDirectory(directory) {
  if (process.platform !== 'linux') return;
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

export function createNovelCatalog(directory, { syncManuscriptDirectory = syncDirectory } = {}) {
  const root = join(directory, '.novels');
  const editionBases = join(root, '.edition-bases');
  const editionMappings = join(root, '.edition-correspondences');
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
            typeof novel.authorName !== 'string' || !novel.authorName)) ||
          (novel.edition !== undefined && (!validAlternativeId(novel.edition?.id) ||
            !(novel.edition.source === '.original' || validSlug(novel.edition.source)))))
        throw new Error('Invalid saved novel.');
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
  function chapters(novel) {
    const { slug, edition } = novel;
    if (!validSlug(slug)) throw new Error('Invalid novel address.');
    if (edition && !validAlternativeId(edition.id)) throw new Error('Invalid edition base.');
    if (!libraries.has(slug)) libraries.set(slug, createLibrary(join(folder(slug), 'chapters'),
      edition ? join(editionBases, edition.id) : undefined));
    return libraries.get(slug);
  }
  async function confirmImportDurability() {
    try {
      await syncManuscriptDirectory(root);
      await syncManuscriptDirectory(directory);
    } catch (cause) {
      throw Object.assign(new Error('Imported edition is visible but directory persistence could not be verified.', { cause }),
        { code: 'IMPORT_DURABILITY_UNVERIFIED' });
    }
    return true;
  }

  function confirmMatchingImport(existing, importProof) {
    return validEditionDigest(importProof) && existing?.importProof === importProof
      ? confirmImportDurability() : false;
  }

  async function recoverManuscriptImport(slug, importProof) {
    return confirmMatchingImport(await read(slug), importProof);
  }

  async function importManuscript(novel, plan, sources = null, importProof = null) {
    if (!validSlug(novel.slug) || (!plan.chapters.length && !sources?.length) ||
        (importProof !== null && (!sources || !validEditionDigest(importProof)))) throw new Error('Invalid manuscript destination.');
    const existing = await read(novel.slug);
    if (existing) return confirmMatchingImport(existing, importProof);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(root, '.manuscript-'));
    let renamed = false;
    try {
      const library = createLibrary(join(staging, 'chapters'));
      for (const { chapter } of plan.chapters) {
        if (!await library.save(chapter.slug, chapter, 'draft', ''))
          throw new Error('Invalid manuscript chapter.');
      }
      let importedSources;
      if (sources) {
        if (!Array.isArray(sources) || sources.length < 1 || sources.length > 128)
          throw new Error('Invalid source archive.');
        const archive = join(staging, 'sources');
        await mkdir(archive, { mode: 0o700 });
        const ids = new Set();
        let bytes = 0;
        const files = [];
        for (const item of sources) {
          const { raw, ...record } = item;
          if (!/^source-[1-9][0-9]{0,2}$/.test(record.id) || ids.has(record.id) ||
              !Array.isArray(record.sections) || !Array.isArray(record.warnings))
            throw new Error('Invalid source archive.');
          ids.add(record.id);
          if (raw !== null) {
            if (!Buffer.isBuffer(raw) || raw.length > 16 * 1024 * 1024 ||
                (bytes += raw.length) > 64 * 1024 * 1024 ||
                createHash('sha256').update(raw).digest('hex') !== record.sourceDigest)
              throw new Error('Invalid source bytes.');
            await writeFile(join(archive, record.id + '.bin'), raw,
              { flag: 'wx', mode: 0o600, flush: true });
          }
          files.push({ ...record, hasOriginal: raw !== null, size: raw?.length ?? null });
        }
        const packet = { schema: 'heaven-booksite/document-import/v1', files };
        const encoded = JSON.stringify(packet) + '\n';
        if (Buffer.byteLength(encoded) > 16 * 1024 * 1024) throw new Error('Source manifest exceeds limit.');
        importedSources = editionDigest(packet);
        await writeFile(join(archive, 'manifest.json'), encoded, { flag: 'wx', mode: 0o600, flush: true });
        await syncDirectory(archive);
      }
      const sourceDigest = editionDigest(plan.source);
      const manifest = {
        schema: 'heaven-booksite/manuscript-import/v1',
        sourceDigest,
        chapters: plan.chapters.map(({ chapter, range, source }) => ({ slug: chapter.slug, ...range, digest: editionDigest(chapter), ...(source ? { source } : {}) }))
      };
      for (const [name, contents] of [
        ['manuscript.txt', plan.source],
        ['manuscript.json', JSON.stringify(manifest) + '\n'],
        ['novel.json', JSON.stringify({ ...novel, importedManuscript: sourceDigest,
          ...(importedSources ? { importedSources } : {}), ...(importProof ? { importProof } : {}) }) + '\n']
      ]) {
        await writeFile(join(staging, name), contents, { flag: 'wx', mode: 0o600, flush: true });
      }
      await syncDirectory(staging);
      try {
        await rename(staging, folder(novel.slug));
        renamed = true;
      } catch (error) {
        const winner = await read(novel.slug);
        if (winner) return confirmMatchingImport(winner, importProof);
        throw error;
      }
      return await confirmImportDurability();
    } finally {
      if (!renamed) await rm(staging, { recursive: true, force: true });
    }
  }

  async function importedManuscript(novel) {
    if (!validEditionDigest(novel.importedManuscript)) return null;
    const source = await readFile(join(folder(novel.slug), 'manuscript.txt'), 'utf8');
    if (editionDigest(source) !== novel.importedManuscript) throw new Error('Invalid manuscript source.');
    return source;
  }

  async function importedSources(novel) {
    if (!validEditionDigest(novel.importedSources)) return null;
    const packet = JSON.parse(await readFile(join(folder(novel.slug), 'sources', 'manifest.json'), 'utf8'));
    if (packet.schema !== 'heaven-booksite/document-import/v1' ||
        !Array.isArray(packet.files) || editionDigest(packet) !== novel.importedSources)
      throw new Error('Invalid source archive.');
    return packet;
  }

  async function importedOriginal(novel, id) {
    if (!/^source-[1-9][0-9]{0,2}$/.test(id ?? '')) return null;
    const packet = await importedSources(novel);
    const record = packet?.files.find(item => item.id === id && item.hasOriginal);
    if (!record || !validEditionDigest(record.sourceDigest) || !Number.isSafeInteger(record.size) ||
        record.size < 0 || record.size > 16 * 1024 * 1024) return null;
    const bytes = await readFile(join(folder(novel.slug), 'sources', id + '.bin'));
    if (bytes.length !== record.size || createHash('sha256').update(bytes).digest('hex') !== record.sourceDigest)
      throw new Error('Invalid source bytes.');
    const extension = record.originalKind === 'google-docs' ? 'json' :
      ({ text: 'txt', markdown: 'md', pdf: 'pdf', docx: 'docx', epub: 'epub', zip: 'zip' }[record.format] ?? 'bin');
    return { id, extension, bytes };
  }

  async function forkEdition(novel, source, sourceKey) {
    if (!validSlug(novel.slug) || !(sourceKey === '.original' || validSlug(sourceKey)))
      throw new Error('Invalid edition address.');
    if (await read(novel.slug)) return 'exists';
    const id = randomUUID();
    const base = join(editionBases, id);
    const history = join(base, chapterHistoryFolder);
    await mkdir(editionBases, { recursive: true, mode: 0o700 });
    await mkdir(base, { mode: 0o700 });
    const written = [];
    let historyCreated = false;
    let publicationStarted = false;
    let visible = false;
    try {
      await source.snapshotEdition(async record => {
        const { draft, alternatives, alternativeBases, preferredAlternative } = record;
        for (const alternative of alternatives ?? []) {
          for (const { revision } of alternative.history ?? []) {
            const checkpoint = await source.readAlternativeCheckpoint(draft.slug, alternative, revision);
            if (!checkpoint) throw new Error('Missing private chapter revision during edition fork.');
            if (!historyCreated) {
              await mkdir(history, { mode: 0o700 });
              historyCreated = true;
            }
            const file = join(history, revision + '.json');
            written.push(file);
            await writeFile(file, JSON.stringify({ slug: draft.slug, id: alternative.id, ...checkpoint }) + '\n',
              { flag: 'wx', mode: 0o600, flush: true });
          }
        }
        const file = join(base, draft.slug + '.json');
        written.push(file);
        await writeFile(file, JSON.stringify({
          revision: randomUUID(), draft, published: null,
          alternatives, alternativeBases, preferredAlternative,
          sourceRevision: record.revision ?? null,
          sourceDigest: createHash('sha256').update(JSON.stringify(draft)).digest('hex')
        }) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      }, async notes => {
        if (!written.length || !notes.length) return;
        const file = join(base, worldbuildingFile);
        written.push(file);
        await writeFile(file, JSON.stringify(notes) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      });
      if (!written.length) return 'empty';
      if (historyCreated) await syncDirectory(history);
      await syncDirectory(base);
      await syncDirectory(editionBases);
      publicationStarted = true;
      visible = await create({ ...novel, edition: { id, source: sourceKey } });
      publicationStarted = false;
      return visible ? 'created' : 'exists';
    } finally {
      // A failure after the marker link is uncertain. Keep its immutable base
      // unless the local record can positively show it belongs to another fork.
      if (!visible) {
        const current = publicationStarted ? await read(novel.slug).catch(() => undefined) : null;
        if (current !== undefined && current?.edition?.id !== id) {
          for (const file of written) await rm(file, { force: true });
          if (historyCreated) await rmdir(history);
          await rmdir(base);
        }
      }
    }
  }

  const correspondenceDirectory = (owner, keys) => join(editionMappings, editionDigest([owner, keys]));
  async function readCorrespondences(owner, keys) {
    const dir = correspondenceDirectory(owner, keys);
    const files = await readdir(dir, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    return Promise.all(files.filter(file => file.isFile() && /^[a-f0-9]{64}\.json$/.test(file.name))
      .sort((a, b) => a.name.localeCompare(b.name)).map(async file => {
        const value = JSON.parse(await readFile(join(dir, file.name), 'utf8'));
        const id = file.name.slice(0, -5);
        if (!validCorrespondence(value) || editionDigest(value) !== id)
          throw new Error('Invalid saved edition correspondence.');
        return { ...value, id };
      }));
  }
  async function saveCorrespondence(owner, keys, value) {
    if (!validCorrespondence(value)) throw new Error('Invalid edition correspondence.');
    const dir = correspondenceDirectory(owner, keys);
    const id = editionDigest(value);
    const contents = JSON.stringify(value) + '\n';
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = join(dir, '.' + randomUUID() + '.tmp');
    try {
      await writeFile(temp, contents, { flag: 'wx', mode: 0o600, flush: true });
      const file = join(dir, id + '.json');
      try {
        await link(temp, file);
      } catch (error) {
        if (error.code !== 'EEXIST' || await readFile(file, 'utf8') !== contents) throw error;
      }
      for (const parent of [dir, editionMappings, root, directory]) await syncDirectory(parent);
      return id;
    } finally {
      await rm(temp, { force: true });
    }
  }
  return { read, list, create, edit, chapters, forkEdition, importManuscript, recoverManuscriptImport, importedManuscript, importedSources, importedOriginal, readCorrespondences, saveCorrespondence };
}

const validStoredChapter = (chapter, slug) => chapter?.slug === slug &&
  Number.isInteger(chapter.number) && chapter.number >= 0 && chapter.number <= 10000 &&
  typeof chapter.title === 'string' && chapter.title.length > 0 &&
  typeof chapter.body === 'string' && chapter.body.length > 0;

export const isChapterPlan = chapter => typeof chapter?.body === 'string' && !chapter.body.trim();

const chapterMetadata = chapter => chapter ? {
  ...(isChapterPlan(chapter) ? { planned: true } : {}),
  slug: chapter.slug, number: chapter.number, title: chapter.title, opening: chapter.opening
} : null;
const chapterChanged = (a, b) => (a.number !== b.number ||
      a.title !== b.title ||
      (a.untitled === true) !== (b.untitled === true) ||
      a.body !== b.body ||
      (a.illustration === true) !== (b.illustration === true) ||
      (a.opening ?? '') !== (b.opening ?? ''));
const recordMetadata = record => ({
  ...(Number.isSafeInteger(record.localDraftSavedAt) ? { localDraftSavedAt: record.localDraftSavedAt } : {}),
  draft: chapterMetadata(record.draft), published: chapterMetadata(record.published),
  // Keep prose, notes and revision history out of the chapter index.
  versions: (record.alternatives ?? []).filter(item => !item.archived).map(item => ({
    id: item.id, name: item.name, preferred: item.id === record.preferredAlternative, empty: isChapterPlan(item)
  })),
  hasUnpublishedChanges: Boolean(record.published && chapterChanged(record.draft, record.published))
});

export function createLibrary(directory, baseDirectory) {
  let pending = Promise.resolve();
  let indexPromise;
  const historyDirectory = join(directory, chapterHistoryFolder);
  const checkpointFile = revision => join(historyDirectory, revision + '.json');

  async function ready() {
    if (baseDirectory) await access(baseDirectory, constants.R_OK);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await access(directory, constants.R_OK | constants.W_OK);
  }

  async function readRecord(location, slug) {
    if (!validSlug(slug)) return null;
    try {
      const record = JSON.parse(await readFile(join(location, slug + '.json'), 'utf8'));
      if (!validStoredChapter(record?.draft, slug) ||
          (record.previousDraft !== undefined && (!validStoredChapter(record.previousDraft, slug) || isChapterPlan(record.previousDraft))) ||
          (record.published != null && !validStoredChapter(record.published, slug)))
        throw new Error('Invalid saved chapter record.');
      if (record.alternatives !== undefined && (!Array.isArray(record.alternatives) ||
          record.alternatives.length > maxAlternatives || !record.alternatives.every(alternative =>
            validAlternativeId(alternative?.id) && validAlternativeId(alternative.revision) &&
            typeof alternative.baseRevision === 'string' && validAlternativeText(alternative) &&
            (alternative.forkedFrom === undefined || (validAlternativeText(alternative.forkedFrom) &&
              validAlternativeId(alternative.forkedFrom.id) && alternative.forkedFrom.id !== alternative.id &&
              validAlternativeId(alternative.forkedFrom.revision))) &&
            (alternative.archived === undefined || typeof alternative.archived === 'boolean') &&
            (alternative.history === undefined || Array.isArray(alternative.history) &&
              alternative.history.every(validCheckpoint))) ||
          new Set(record.alternatives.map(alternative => alternative.id)).size !== record.alternatives.length))
        throw new Error('Invalid saved chapter alternatives.');
      if (record.alternativeBases !== undefined && (!Array.isArray(record.alternativeBases) ||
          record.alternativeBases.length > maxAlternatives || !record.alternativeBases.every(base =>
            typeof base?.revision === 'string' && validStoredChapter(base.chapter, slug))))
        throw new Error('Invalid saved chapter alternative bases.');
      if (record.preferredAlternative != null &&
          !record.alternatives?.some(alternative => alternative.id === record.preferredAlternative && !alternative.archived))
        throw new Error('Invalid preferred chapter alternative.');
      return record;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function readForkBase(slug) {
    if (!baseDirectory) return null;
    const record = await readRecord(baseDirectory, slug);
    if (record && (record.published !== null ||
        record.sourceDigest !== createHash('sha256').update(JSON.stringify(record.draft)).digest('hex')))
      throw new Error('Invalid private edition base.');
    return record;
  }
  const read = async slug => await readRecord(directory, slug) ?? readForkBase(slug);

  async function loadIndex() {
    await ready();
    const files = await readdir(directory, { withFileTypes: true });
    if (baseDirectory) files.push(...await readdir(baseDirectory, { withFileTypes: true }));
    const slugs = new Set(files.filter(file => file.isFile() && file.name.endsWith('.json'))
      .map(file => file.name.slice(0, -5)).filter(validSlug));
    const entries = await Promise.all([...slugs].map(async slug => {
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

  function queue(operation) {
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  }

  async function readNotes(location) {
    if (!location) return null;
    let content;
    try {
      content = await readFile(join(location, worldbuildingFile), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    const rows = JSON.parse(content);
    if (!Array.isArray(rows) || !rows.every(note => validWorldbuildingNote(note) &&
        validAlternativeId(note.id) && validAlternativeId(note.revision)) ||
        new Set(rows.map(note => note.id)).size !== rows.length)
      throw new Error('Invalid private worldbuilding notes.');
    return rows;
  }

  async function readWorldbuilding() {
    const base = await readNotes(baseDirectory) ?? [];
    const notes = await readNotes(directory) ?? base;
    return { notes, base };
  }

  function saveWorldbuilding(id, revision, note) {
    return queue(async () => {
      if (!validWorldbuildingNote(note)) return false;
      await ready();
      const { notes } = await readWorldbuilding();
      const previous = id ? notes.find(note => note.id === id) : null;
      if (id ? !previous || previous.revision !== revision : revision !== '') return false;
      const saved = { ...note, id: id || randomUUID(), revision: randomUUID() };
      const next = previous ? notes.map(row => row.id === id ? saved : row) : [...notes, saved];
      const temp = join(directory, '.' + randomUUID() + '.tmp');
      try {
        await writeFile(temp, JSON.stringify(next) + '\n', { flag: 'wx', mode: 0o600, flush: true });
        await rename(temp, join(directory, worldbuildingFile));
        await syncDirectory(directory);
      } finally {
        await rm(temp, { force: true });
      }
      return saved.id;
    });
  }

  function snapshotEdition(visitChapter, visitWorldbuilding) {
    return queue(async () => {
      for (const slug of (await index()).keys()) {
        const record = await read(slug);
        if (!record) throw new Error('An edition source chapter disappeared during the fork.');
        if (await visitChapter(record) === false) return false;
      }
      if (visitWorldbuilding) await visitWorldbuilding((await readWorldbuilding()).notes);
      return true;
    });
  }

  function change(slug, update) {
    return queue(async () => {
      await ready();
      const previous = await read(slug);
      const next = await update(previous);
      if (!next) return false;
      // Keep a single written predecessor in the same atomic write as its replacement.
      if (previous && !isChapterPlan(previous.draft) && chapterChanged(previous.draft, next.draft))
        next.previousDraft = previous.draft;
      const entries = await index();
      const temp = join(directory, '.' + randomUUID() + '.tmp');
      try {
        await writeFile(temp, JSON.stringify(next) + '\n', { flag: 'wx', mode: 0o600, flush: true });
        await rename(temp, join(directory, slug + '.json'));
        // Rename is the visible change even if the later durability check fails.
        entries.set(slug, recordMetadata(next));
        // The Linux serving image must persist the renamed directory entry
        // as well as the file contents before acknowledging a save.
        await syncDirectory(directory);
      } finally {
        await rm(temp, { force: true });
      }
      return true;
    });
  }

  function save(slug, chapter, intent, revision, { localOwner = false } = {}) {
    return change(slug, previous => {
      if (intent === 'publish' && (chapter?.untitled || !chapter?.title?.trim() || !chapter?.body?.trim())) return false;
      if (intent === 'draft' && isChapterPlan(chapter)) {
        if (previous && (previous.published || !isChapterPlan(previous.draft))) return false;
        // Keep rollback readers' nonempty string invariant without inventing prose.
        chapter = { ...chapter, body: '\n' };
      }
      if ((previous?.revision ?? '') !== revision || (intent === 'unpublish' && !previous?.published)) return false;
      return {
        ...previous,
        revision: randomUUID(),
        // Commit the resume marker with the draft. A rejected edit cannot advance it.
        ...(localOwner ? { localDraftSavedAt: intent === 'draft' ? Date.now() : undefined } : {}),
        draft: intent === 'unpublish' ? previous.draft : chapter,
        published: intent === 'publish' ? chapter : intent === 'unpublish' ? null : previous?.published ?? null
      };
    });
  }

  function appendAlternative(previous, id, name, body, parent, receipt) {
    const { revision = '', alternatives = [] } = previous;
    const bases = previous.alternativeBases ?? [];
    return { ...previous, alternativeBases: bases.some(base => base.revision === revision)
      ? bases : [...bases, { revision, chapter: previous.draft }], alternatives: [...alternatives, {
      id, name, ...(receipt ? { receipt } : {}), revision: randomUUID(), baseRevision: revision, body: parent?.body ?? body ?? previous.draft.body,
      ...(parent ? { forkedFrom: { id: parent.id, revision: parent.revision, name: parent.name, body: parent.body } } : {})
    }] };
  }

  async function forkAlternative(slug, name, revision, { body, source, receipt } = {}) {
    const id = randomUUID();
    const saved = await change(slug, previous => {
      const alternatives = previous?.alternatives ?? [];
      if (!previous || (previous.revision ?? '') !== revision || alternatives.length >= maxAlternatives) return false;
      if (receipt && alternatives.some(item => item.receipt === receipt)) return false;
      const parent = source && alternatives.find(item => !item.archived &&
        item.id === source.id && item.revision === source.revision);
      if (source && !parent) return false;
      return appendAlternative(previous, id, name, body, parent, receipt);
    });
    return saved ? id : null;
  }

  async function readAlternativeCheckpoint(slug, alternative, revision) {
    if (!validAlternativeId(revision) || !alternative?.history?.some(entry => entry.revision === revision)) return null;
    const content = await readFile(checkpointFile(revision), 'utf8').catch(error => {
      if (!baseDirectory || error.code !== 'ENOENT') throw error;
      return readFile(join(baseDirectory, chapterHistoryFolder, revision + '.json'), 'utf8');
    });
    const item = JSON.parse(content);
    if (item?.slug !== slug || item.id !== alternative.id || item.revision !== revision || !validAlternativeText(item))
      throw new Error('Invalid private chapter revision.');
    return { name: item.name, body: item.body, revision };
  }

  async function recordCheckpoint(slug, alternative) {
    const { id, revision, name, body } = alternative;
    const contents = JSON.stringify({ slug, id, revision, name, body }) + '\n';
    const path = checkpointFile(revision);
    const temp = join(historyDirectory, '.' + randomUUID() + '.tmp');
    await mkdir(historyDirectory, { recursive: true, mode: 0o700 });
    try {
      await writeFile(temp, contents, { flag: 'wx', mode: 0o600, flush: true });
      try {
        await link(temp, path);
      } catch (error) {
        // A retry after a failed chapter save may find the same checkpoint.
        if (error.code !== 'EEXIST' || await readFile(path, 'utf8') !== contents) throw error;
      }
      await syncDirectory(historyDirectory);
      return { revision, recordedAt: new Date().toISOString() };
    } finally {
      await rm(temp, { force: true });
    }
  }

  function editAlternatives(slug, edits, { localOwner = false, composition } = {}) {
    return change(slug, async previous => {
      if (!previous || new Set(edits.map(edit => edit.id)).size !== edits.length) return false;
      if (composition && (composition.revision !== previous.revision ||
          (composition.receipt && previous.alternatives?.some(item => item.receipt === composition.receipt)) ||
          (previous.alternatives?.length ?? 0) >= maxAlternatives ||
          !validAlternativeText(composition) || !composition.body.trim())) return false;
      const draftEdit = edits.find(edit => edit.id === 'draft');
      if (draftEdit && draftEdit.revision !== previous.revision) return false;
      const draftText = draftEdit ? await draftEdit.selectText(previous.draft) : null;
      if (draftEdit && (!validAlternativeText(draftText) || !draftText.body.trim())) return false;

      const replacements = new Map();
      for (const { id, revision, selectText } of edits) {
        if (id === 'draft') continue;
        const alternative = previous.alternatives?.find(item => item.id === id);
        if (!alternative || alternative.archived || alternative.revision !== revision)
          return false;
        const text = await selectText(alternative);
        if (!validAlternativeText(text)) return false;
        replacements.set(id, { alternative, text });
      }
      const updated = new Map();
      for (const [id, { alternative, text }] of replacements) {
        if (text.name === alternative.name && text.body === alternative.body) continue;
        const checkpoint = await recordCheckpoint(slug, alternative);
        updated.set(id, { ...alternative, name: text.name, body: text.body, revision: randomUUID(),
          history: [...(alternative.history ?? []), checkpoint] });
      }
      const draftChanged = draftText !== null && draftText.body !== previous.draft.body;
      const next = {
        ...previous,
        ...(draftChanged ? {
          // Save resume state in the same chapter replacement as the draft, never for a side-only edit.
          ...(localOwner ? { localDraftSavedAt: Date.now() } : {}),
          revision: randomUUID(), draft: { ...previous.draft, body: draftText.body }
        } : {}),
        ...(updated.size ? { alternatives: previous.alternatives.map(item => updated.get(item.id) ?? item) } : {})
      };
      // The new alternative and any source edits share one chapter replacement.
      return composition ? appendAlternative(next, composition.id, composition.name, composition.body, undefined, composition.receipt) : next;
    });
  }

  const saveAlternatives = (slug, edits, options) =>
    editAlternatives(slug, edits.map(({ id, revision, name, body }) =>
      ({ id, revision, selectText: () => ({ name, body }) })), options);

  const restoreAlternativeCheckpoint = (slug, id, revision, checkpoint) =>
    editAlternatives(slug, [{ id, revision,
      selectText: alternative => readAlternativeCheckpoint(slug, alternative, checkpoint) }]);

  function manageAlternative(slug, id, revision, expectedPreferred, action) {
    return change(slug, previous => {
      if (!previous || (previous.preferredAlternative ?? 'draft') !== expectedPreferred) return false;
      if (id === 'draft')
        return action === 'prefer' && (previous.revision ?? '') === revision
          ? { ...previous, preferredAlternative: null } : false;
      const alternative = previous.alternatives?.find(item => item.id === id);
      if (!alternative || alternative.revision !== revision) return false;
      if (action === 'prefer')
        return alternative.archived ? false : { ...previous, preferredAlternative: id };
      if (action === 'archive' && (alternative.archived || previous.preferredAlternative === id)) return false;
      if (action === 'restore' && !alternative.archived) return false;
      if (action !== 'archive' && action !== 'restore') return false;
      return { ...previous, alternatives: previous.alternatives.map(item => item.id === id
        ? { ...item, archived: action === 'archive', revision: randomUUID() } : item) };
    });
  }

  return { read, list, ready, save, readForkBase, snapshotEdition, readWorldbuilding, saveWorldbuilding,
    forkAlternative, saveAlternatives, manageAlternative,
    readAlternativeCheckpoint, restoreAlternativeCheckpoint };
}
