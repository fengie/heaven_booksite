import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import sharp from 'sharp';

export const postId = /^[0-9]{13}-[a-f0-9]{16}$/;
export const maxImageBytes = 5 * 1024 * 1024;
const pageSize = 24;
const postWrites = new Map();
const profileSummaries = new Map();
const maxProfileSummaries = 128;

export async function imageForPost(file) {
  if (!(file instanceof File) || file.size > maxImageBytes || !file.size) return null;
  const input = Buffer.from(await file.arrayBuffer());
  // Inspect the file itself. A supplied filename or MIME type is not a decoder allowlist.
  const jpeg = input.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
  const png = input.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const webp = input.toString('ascii', 0, 4) === 'RIFF' && input.toString('ascii', 8, 12) === 'WEBP';
  if (!jpeg && !png && !webp) return null;
  try {
    const image = sharp(input, { limitInputPixels: 20_000_000, failOn: 'warning' });
    const info = await image.metadata();
    if ((info.pages ?? 1) !== 1 || info.format !== (jpeg ? 'jpeg' : png ? 'png' : 'webp')) return null;
    const { data, info: output } = await image.autoOrient()
      .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 85 }).toBuffer({ resolveWithObject: true });
    return { bytes: data.toString('base64'), width: output.width, height: output.height };
  } catch {
    return null;
  }
}

export function createProfile(directory, handle) {
  const profiles = join(directory, '.profiles');
  const root = handle ? join(profiles, 'members', handle) : join(profiles, 'youhui-wugui');
  const posts = join(root, 'posts');
  async function read(file) {
    try { return JSON.parse(await readFile(file, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  async function save(dir, name, value, committed) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = join(dir, '.' + randomUUID() + '.tmp');
    try {
      await writeFile(temp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      await rename(temp, join(dir, name));
      committed?.();
      if (process.platform === 'linux') {
        for (const path of new Set([dir, root, dirname(root), profiles, directory])) {
          const handle = await open(path, 'r');
          try { await handle.sync(); } finally { await handle.close(); }
        }
      }
    } finally {
      await rm(temp, { force: true });
    }
  }
  const get = id => postId.test(id) ? read(join(posts, id + '.json')) : null;
  async function readSummary(id) {
    const path = join(posts, id + '.json');
    let handle;
    try { handle = await open(path, 'r'); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    try {
      // The identity and payload must come from the same open file across atomic edits.
      const { dev, ino, size, mtimeNs, ctimeNs } = await handle.stat({ bigint: true });
      const identity = `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
      let entry = profileSummaries.get(path);
      if (entry?.identity !== identity) {
        const post = JSON.parse(await handle.readFile('utf8'));
        if (!post) return null;
        const { media, ...details } = post;
        entry = { identity, details, media: media ? { width: media.width, height: media.height } : null };
      }
      // Keep recently viewed profiles bounded even when many members post photos.
      profileSummaries.delete(path);
      profileSummaries.set(path, entry);
      if (profileSummaries.size > maxProfileSummaries) profileSummaries.delete(profileSummaries.keys().next().value);
      return { ...entry.details, media: entry.media ? { ...entry.media } : null };
    } finally {
      await handle.close();
    }
  }
  function mutatePost(id, change) {
    if (!postId.test(id)) return 'missing';
    const path = join(posts, id + '.json');
    const previous = postWrites.get(path) ?? Promise.resolve();
    const operation = previous.catch(() => {}).then(async () => {
      const post = await get(id);
      if (!post?.published) return 'missing';
      const update = change(post);
      if (typeof update === 'string') return update;
      await save(posts, id + '.json', update);
      return 'saved';
    });
    postWrites.set(path, operation);
    return operation.finally(() => {
      if (postWrites.get(path) === operation) postWrites.delete(path);
    });
  }
  return {
    bio: async () => (await read(join(root, 'bio.json')))?.body ?? '',
    saveBio: body => save(root, 'bio.json', { body }),
    frontCover: async () => (await read(join(root, 'front-cover.json')))?.id ?? null,
    saveFrontCover: id => save(root, 'front-cover.json', { id }),
    get,
    summary: id => postId.test(id) ? readSummary(id) : null,
    async clip(id) {
      if (!postId.test(id)) return null;
      return readFile(join(posts, id + '.webm'));
    },
    async list({ before, includeWithdrawn = false, photosOnly = false, view = '' } = {}) {
      const files = await readdir(posts).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const ids = files.filter(name => name.endsWith('.json')).map(name => name.slice(0, -5))
        .filter(id => postId.test(id) && (!before || id < before)).sort().reverse();
      const items = [];
      for (const id of ids) {
        const post = await readSummary(id);
        if (!post || (!includeWithdrawn && !post.published) || (photosOnly && (!post.media || post.short)) ||
            (view === 'shorts' && !post.short) || (view === 'text' && post.media)) continue;
        items.push(post);
        if (items.length > pageSize) break;
      }
      return { items: items.slice(0, pageSize), next: items.length > pageSize ? items[pageSize - 1].id : null };
    },
    async publish(body, alt, media, novelPath, video) {
      const now = new Date();
      const id = String(now.getTime()).padStart(13, '0') + '-' + randomBytes(8).toString('hex');
      const clip = join(posts, id + '.webm');
      let unpublished = false;
      try {
        if (video) {
          await mkdir(posts, { recursive: true, mode: 0o700 });
          const file = await open(clip, 'wx', 0o600);
          unpublished = true;
          try {
            await file.writeFile(video);
            await file.sync();
          } finally { await file.close(); }
        }
        await save(posts, id + '.json', { id, body, alt, media, novelPath,
          ...(video ? { short: true } : {}), created: now.toISOString(), published: true },
        () => { unpublished = false; });
      } finally {
        if (unpublished) await rm(clip, { force: true });
      }
      return id;
    },
    edit(id, { body, alt, revision, novelPath }) {
      return mutatePost(id, post => {
        if ((post.revision ?? '') !== revision) return 'conflict';
        if (post.media ? !alt : !body) return 'invalid';
        return { ...post, body, alt: post.media ? alt : '', revision: randomUUID(),
          novelPath: novelPath === undefined ? post.novelPath : novelPath || undefined };
      });
    },
    async withdraw(id) {
      return await mutatePost(id, post => ({ ...post, published: false })) === 'saved';
    }
  };
}
