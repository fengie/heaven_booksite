import { createHash, timingSafeEqual } from 'node:crypto';
import { chmod, chown, readFile, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chapterOpenings } from './chapter-design.mjs';
import { createProfile, imageForPost, maxImageBytes, postId } from './profile.mjs';
import { createLibrary, createNovelCatalog, validSlug } from './store.mjs';
import { draftPreview, home, index, layout, novelShelf, novelStudio, ordered, profilePage, profilePost,
  profileStudio, reader, sitemap, studio, studioConflict } from './view.mjs';

const maxBodyBytes = 2 * 1024 * 1024;
const assets = new Map([
  ['/site.css', [new URL('./site.css', import.meta.url), 'text/css; charset=utf-8']],
  ['/site.js', [new URL('./site.js', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/newsreader-16pt-regular.woff2', [new URL('./newsreader-16pt-regular.woff2', import.meta.url), 'font/woff2']]
]);
const digest = text => createHash('sha256').update(text).digest();
const fixedHeaders = {
  'Content-Security-Policy': "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  // Native same-site form navigation must send its Origin for the studio check.
  'Referrer-Policy': 'same-origin'
};
const noStore = { 'Cache-Control': 'no-store' };
const studioMessages = new Map([['draft', 'Draft saved.'], ['publish', 'Chapter published.'],
  ['unpublish', 'Chapter unpublished. The draft is still available.']]);

async function requireChapterMount(directory) {
  const root = await realpath(directory).catch(() => null);
  const mounts = await readFile('/proc/self/mountinfo', 'utf8').catch(() => '');
  // Linux mountinfo represents these path characters using octal escapes.
  const mountPoint = root?.replace(/[\t\n \\]/g, character =>
    '\\' + character.charCodeAt(0).toString(8).padStart(3, '0'));
  const matches = mounts.split('\n').flatMap(line => {
    const [mount, backing] = line.split(' - ');
    const fields = mount.split(' ');
    return backing && fields[4] === mountPoint ? [{ options: fields[5], filesystem: backing.split(' ')[0] }] : [];
  });
  if (!root || root === '/' || matches.length !== 1 || !matches[0].options.split(',').includes('rw') ||
      ['tmpfs', 'ramfs', 'overlay'].includes(matches[0].filesystem))
    throw Error('Mount writable chapter storage outside the Booksite container.');
  return root;
}

function urlLink(value) {
  if (!value) return null;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) throw Error('Links must use HTTPS.');
  return url.href;
}

async function readBytes(request, limit) {
  if (Number(request.headers['content-length']) > limit) return null;
  const chunks = [];
  let count = 0;
  for await (const chunk of request) {
    count += chunk.length;
    if (count > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readFields(request, limit = maxBodyBytes) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') return null;
  const bytes = await readBytes(request, limit);
  return bytes ? new URLSearchParams(bytes.toString('utf8')) : null;
}

async function readPost(request) {
  const contentType = request.headers['content-type'];
  if (contentType?.split(';')[0] !== 'multipart/form-data') return null;
  const bytes = await readBytes(request, maxImageBytes + 32 * 1024);
  if (!bytes) return null;
  const form = await new Response(bytes, { headers: { 'Content-Type': contentType } }).formData().catch(() => null);
  if (!form || ['body', 'alt', 'image'].some(field => form.getAll(field).length !== 1)) return null;
  const body = form.get('body');
  const alt = form.get('alt');
  const image = form.get('image');
  if (typeof body !== 'string' || body.length > 2000 ||
      typeof alt !== 'string' || alt.length > 300 || (!(image instanceof File) && image !== '')) return null;
  const text = body.trim();
  const description = alt.trim();
  if (image === '' || !image.size) return text ? { body: text, alt: '', media: null } : null;
  if (!description) return null;
  const media = await imageForPost(image);
  return media ? { body: text, alt: description, media } : null;
}

async function readForm(request) {
  const form = await readFields(request);
  if (!form) return null;
  for (const key of ['slug', 'revision', 'intent']) {
    if (form.getAll(key).length !== 1) return null;
  }
  const slug = form.get('slug');
  const intent = form.get('intent');
  const revision = form.get('revision');
  if (!validSlug(slug) || (intent !== 'preview' && !studioMessages.has(intent)) ||
      (revision && !/^[a-f0-9-]{36}$/.test(revision))) return null;
  if (intent === 'unpublish') return revision ? { slug, chapter: null, intent, revision } : null;
  for (const key of ['number', 'title', 'body']) {
    if (form.getAll(key).length !== 1) return null;
  }
  const number = form.get('number');
  const title = form.get('title').trim();
  const body = form.get('body').replaceAll('\r\n', '\n').trim();
  const opening = form.get('opening');
  if (form.getAll('opening').length > 1 || (opening && !Object.hasOwn(chapterOpenings, opening))) return null;
  const illustration = form.get('illustration');
  if (form.getAll('illustration').length > 1 || (illustration !== null && illustration !== 'yes')) return null;
  if (!/^\d{1,5}$/.test(number) || Number(number) > 10000 ||
      !title || title.length > 160 || !body || body.length > 180000) return null;
  return { slug, chapter: { slug, number: Number(number), title, body,
    ...(opening ? { opening } : {}), ...(illustration === 'yes' ? { illustration: true } : {}) }, intent, revision };
}

async function readNovel(request) {
  const form = await readFields(request, 24 * 1024);
  if (!form || ['slug', 'title', 'synopsis'].some(field => form.getAll(field).length !== 1)) return null;
  const slug = form.get('slug');
  const title = form.get('title').trim();
  const synopsis = form.get('synopsis').trim();
  return validSlug(slug) && title && title.length <= 160 && synopsis.length <= 1500 ?
    { slug, title, synopsis } : null;
}

const publishedChapters = async library => ordered((await library.list()).map(record => record.published).filter(Boolean));

export function createBooksite({ directory, origin, ownerToken, allowLoopbackPreview = false, links = {}, sourceSha = null }) {
  const library = createLibrary(directory);
  const novels = createNovelCatalog(directory);
  const profile = createProfile(directory);
  const publishedNovels = async () => (await Promise.all((await novels.list()).map(async novel =>
    ({ novel, chapters: await publishedChapters(novels.chapters(novel.slug)) })))).filter(entry => entry.chapters.length);
  const navigation = { author: urlLink(links.author), patreon: urlLink(links.patreon) };
  if (ownerToken && !/^[a-zA-Z0-9_-]{32,128}$/.test(ownerToken))
    throw Error('The owner token must contain 32–128 URL-safe characters.');
  const expected = ownerToken ? digest('owner:' + ownerToken) : null;
  let originUrl;
  const configuredOrigin = URL.parse(origin);
  if (configuredOrigin && configuredOrigin.href === configuredOrigin.origin + '/') {
    const loopback = allowLoopbackPreview === true && configuredOrigin.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(configuredOrigin.hostname);
    if (configuredOrigin.protocol === 'https:' || loopback) originUrl = configuredOrigin;
  }
  if (expected && !originUrl) throw Error('The studio requires an exact HTTPS origin outside a loopback preview.');
  const publicOrigin = originUrl?.protocol === 'https:' ? originUrl : null;

  return createServer(async (request, response) => {
    const send = (status, body, headers = {}) => {
      response.writeHead(status, { ...fixedHeaders, 'Content-Type': 'text/html; charset=utf-8', ...headers });
      response.end(request.method === 'HEAD' ? undefined : body);
    };
    const failure = (status, title, message, headers = {}) => send(status, layout(title,
      `<section class="catalog"><h1>${title}</h1><p>${message}</p><a href="/chapters">Chapter index →</a></section>`,
      navigation, true), { 'Cache-Control': 'no-store', ...headers });
    try {
      const url = new URL(request.url, 'http://localhost');
      const route = url.pathname;
      const reading = request.method === 'GET' || request.method === 'HEAD';
      if (route === '/healthz' && reading) {
        const headers = { ...noStore, 'Content-Type': 'text/plain; charset=utf-8' };
        try {
          await library.ready();
          await library.list();
          await novels.list();
        } catch {
          return send(503, 'unavailable\n', headers);
        }
        return send(200, 'ok\n', headers);
      }
      if (route === '/version.json' && reading && /^[a-f0-9]{40}$/.test(sourceSha || ''))
        return send(200, JSON.stringify({ repository: 'fengie/heaven_booksite', sha: sourceSha }) + '\n',
          { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      if (route === '/robots.txt' && reading) {
        const rules = publicOrigin ? `Disallow: /studio\nSitemap: ${new URL('/sitemap.xml', publicOrigin).href}\n` : 'Disallow: /\n';
        return send(200, 'User-agent: *\n' + rules, { ...noStore, 'Content-Type': 'text/plain; charset=utf-8' });
      }
      if (assets.has(route) && reading) {
        const [file, type] = assets.get(route);
        return send(200, await readFile(file), { 'Content-Type': type, 'Cache-Control': 'public, max-age=600' });
      }

      const profileEditor = route === '/studio/profile' || route.startsWith('/studio/profile/');
      if (route === '/studio' || route === '/studio/novels' || route.startsWith('/studio/novels/') || profileEditor) {
        if (!expected) return failure(503, 'Author studio', 'Chapter publishing is unavailable on this instance.');
        const authorization = request.headers.authorization;
        const credential = authorization?.startsWith('Basic ') && authorization.length < 512
          ? Buffer.from(authorization.slice(6), 'base64').toString('utf8') : '';
        if (!timingSafeEqual(digest(credential), expected))
          return failure(401, 'Author studio', 'Sign in with the owner credentials.',
            { 'WWW-Authenticate': 'Basic realm="Shattered Dao Heart studio", charset="UTF-8"' });
        if (!reading && request.method !== 'POST')
          return failure(405, 'Method unavailable', 'Use the author studio to submit changes.', { Allow: 'GET, HEAD, POST' });
        if (request.method === 'POST' && request.headers.origin !== originUrl.origin)
          return failure(403, 'Request refused', 'Open the author studio from the main site before submitting.');
        if (profileEditor) {
          if (route === '/studio/profile' && reading) {
            const before = url.searchParams.get('before');
            const messages = { bio: 'Bio saved.', post: 'Post published.', withdrawn: 'Post withdrawn.' };
            const status = url.searchParams.get('status');
            const posts = await profile.list({ before: postId.test(before) ? before : null });
            return send(200, profileStudio(await profile.bio(), posts, navigation,
              Object.hasOwn(messages, status) ? messages[status] : ''), noStore);
          }
          if (request.method === 'POST' && route === '/studio/profile/bio') {
            const form = await readFields(request, 8 * 1024);
            const body = form?.get('body');
            if (form?.getAll('body').length !== 1 || body.length > 600)
              return failure(400, 'Check your bio', 'Keep your bio to 600 characters.');
            await profile.saveBio(body.trim());
            return send(303, '', { ...noStore, Location: '/studio/profile?status=bio' });
          }
          if (request.method === 'POST' && route === '/studio/profile/posts') {
            const post = await readPost(request);
            if (!post) return failure(400, 'Check your post', 'Enter a caption or choose a JPEG, PNG, or WebP image up to 5 MB and describe it.');
            await profile.publish(post.body, post.alt, post.media);
            return send(303, '', { ...noStore, Location: '/studio/profile?status=post' });
          }
          if (request.method === 'POST' && route === '/studio/profile/withdraw') {
            const form = await readFields(request, 1024);
            if (form?.getAll('id').length !== 1 || !await profile.withdraw(form.get('id')))
              return failure(404, 'Post not found', 'Choose a published post in your profile studio.');
            return send(303, '', { ...noStore, Location: '/studio/profile?status=withdrawn' });
          }
          return failure(404, 'Page not found', 'Open the profile studio to manage posts.');
        }
        if (route === '/studio/novels') {
          if (reading) return send(200, novelStudio(await novels.list(), navigation), noStore);
          const novel = await readNovel(request);
          if (!novel) return failure(400, 'Check the novel fields', 'Use a URL slug, a title, and a short synopsis.');
          if (!await novels.create(novel)) return failure(409, 'Novel address already used', 'Choose another novel URL slug.');
          return send(303, '', { ...noStore, Location: '/studio/novels/' + novel.slug });
        }
        const novel = route === '/studio' ? null : await novels.read(route.slice('/studio/novels/'.length));
        if (route !== '/studio' && (!route.startsWith('/studio/novels/') || !novel))
          return failure(404, 'Novel not found', 'Choose a novel in the author studio.');
        const active = novel ? novels.chapters(novel.slug) : library;
        const scopedNavigation = novel ? { ...navigation, novel } : navigation;
        if (request.method === 'POST') {
          const input = await readForm(request);
          if (!input) return failure(400, 'Check the chapter fields', 'Use a unique chapter slug, a title, and a text file within the upload limit.');
          if (input.intent === 'preview') return send(200, draftPreview(input.chapter, scopedNavigation, { unsaved: true }), noStore);
          const saved = await active.save(input.slug, input.chapter, input.intent, input.revision);
          if (!saved) return send(409, studioConflict(input.slug, input.chapter, scopedNavigation), noStore);
          return send(303, '', { ...noStore, Location: route + '?chapter=' + input.slug + '&status=' + input.intent });
        }
        const slug = url.searchParams.get('chapter');
        const selected = slug ? await active.read(slug) : null;
        if (slug && !selected) return failure(404, 'Chapter not found', 'Choose a saved chapter in the studio.');
        if (selected && url.searchParams.get('view') === 'preview')
          return send(200, draftPreview(selected.draft, scopedNavigation), noStore);
        const message = studioMessages.get(url.searchParams.get('status'));
        const records = (await active.list()).sort((a, b) => a.draft.number - b.draft.number);
        return send(200, studio(records, selected, scopedNavigation, message), noStore);
      }

      if (!reading) return failure(405, 'Method unavailable', 'Open the chapter index to read.', { Allow: 'GET, HEAD' });
      if (route === '/profile') {
        const before = url.searchParams.get('before');
        return send(200, profilePage(await profile.bio(), await profile.list({ before: postId.test(before) ? before : null }), navigation), noStore);
      }
      const postRoute = /^\/profile\/posts\/([^/]+)(\/image\.webp)?$/.exec(route);
      if (postRoute) {
        const post = await profile.get(postRoute[1]);
        if (!post?.published || (postRoute[2] && !post.media))
          return failure(404, 'Post not found', 'The profile lists published posts.');
        if (postRoute[2]) return send(200, Buffer.from(post.media.bytes, 'base64'),
          { ...noStore, 'Content-Type': 'image/webp' });
        return send(200, profilePost(post, navigation), noStore);
      }
      if (route === '/novels') return send(200, novelShelf(await publishedNovels(), navigation), noStore);
      const novelRoute = /^\/novels\/([^/]+)(?:\/read\/([^/]+))?$/.exec(route);
      if (novelRoute) {
        const novel = await novels.read(novelRoute[1]);
        if (novel) {
          const active = novels.chapters(novel.slug);
          const chapters = await publishedChapters(active);
          const scopedNavigation = { ...navigation, novel };
          if (!novelRoute[2] && chapters.length) return send(200, index(chapters, scopedNavigation), noStore);
          const position = chapters.findIndex(chapter => chapter.slug === novelRoute[2]);
          const chapter = position === -1 ? null : (await active.read(novelRoute[2]))?.published;
          if (chapter) return send(200, reader(chapter, chapters[position - 1], chapters[position + 1], scopedNavigation), noStore);
        }
        return failure(404, 'Page not found', 'The novel shelf lists published works.');
      }
      if (route !== '/' && route !== '/chapters' && !route.startsWith('/read/') &&
          !(publicOrigin && route === '/sitemap.xml'))
        return failure(404, 'Page not found', 'The chapter index lists all published chapters.');
      const chapters = await publishedChapters(library);
      if (route === '/sitemap.xml')
        return send(200, sitemap(chapters, publicOrigin, await publishedNovels()), { ...noStore, 'Content-Type': 'application/xml; charset=utf-8' });
      if (route === '/') return send(200, home(chapters, navigation), noStore);
      if (route === '/chapters') return send(200, index(chapters, navigation), noStore);
      const slug = route.slice(6);
      const position = chapters.findIndex(chapter => chapter.slug === slug);
      const chapter = position === -1 ? null : (await library.read(slug))?.published;
      if (!chapter) return failure(404, 'Chapter not found', 'The chapter index lists all published chapters.');
      return send(200, reader(chapter, chapters[position - 1], chapters[position + 1], navigation), noStore);
    } catch {
      if (!response.headersSent && !response.destroyed)
        failure(500, 'The page could not be loaded', 'Try again in a moment.');
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT || 4173);
  const host = process.env.BOOKSITE_HOST || '127.0.0.1';
  if (host !== '127.0.0.1' && !process.env.BOOKSITE_DATA_DIR) throw Error('Configure persistent chapter storage.');
  const origin = process.env.BOOKSITE_ORIGIN || (host === '127.0.0.1' ? `http://127.0.0.1:${port}` : undefined);
  const sourceSha = await readFile(new URL('./.booksite-image-revision', import.meta.url), 'utf8')
    .then(contents => contents.trim())
    .catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
  const directory = resolve(process.env.BOOKSITE_DATA_DIR || '.book-data');
  const site = createBooksite({
    directory,
    origin, ownerToken: process.env.BOOKSITE_OWNER_TOKEN, sourceSha,
    allowLoopbackPreview: sourceSha === null && host === '127.0.0.1',
    links: { author: process.env.BOOKSITE_AUTHOR_URL || 'https://linktr.ee/YouHuiWuGui',
      patreon: process.env.BOOKSITE_PATREON_URL }
  });
  if (sourceSha !== null) {
    const mount = await requireChapterMount(directory);
    if (process.getuid?.() === 0) {
      // Hosted volumes can start root-owned. Limit initialization to the image's dedicated mount.
      if (mount !== '/data') throw Error('Root startup requires the dedicated /data chapter mount.');
      const { uid, gid } = await stat(mount);
      if (uid === 0 && gid === 0) {
        await chmod(mount, 0o700);
        await chown(mount, 1000, 1000);
      } else if (uid !== 1000 || gid !== 1000) {
        throw Error('Chapter storage has an unexpected owner.');
      }
      process.setgroups([]);
      process.setgid(1000);
      process.setuid(1000);
    }
    await createLibrary(directory).ready().catch(error => {
      throw Error('Chapter storage is not readable and writable by Booksite.', { cause: error });
    });
  }
  site.listen(port, host, () => console.log(`Booksite listening on ${host}:${port}`));
}
