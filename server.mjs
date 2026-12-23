import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, chown, open, readFile, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chapterOpenings } from './chapter-design.mjs';
import { createBulkWorkspace, renderImportedSources } from './document-sources/bulk-workspace.mjs';
import { commentId, createCommunity, memberHandle } from './community.mjs';
import { maxManuscriptLength, planManuscript } from './manuscript-import.mjs';
import { createSignInLimit } from './sign-in-limit.mjs';
import { createProfile, imageForPost, maxImageBytes, postId } from './profile.mjs';
import { chapterReviewSnapshot, isChapterPlan, createLibrary, createNovelCatalog, editionDigest, validAlternativeId, validEditionDigest, validSlug, worldbuildingKinds } from './store.mjs';
import { draftPreview, editNovelDetails, editProfilePost, home, index, inviteStudio, layout, installApp, novelShelf, novelStudio, ordered, profilePage,
  profilePost, profileStudio, reader, registerPage, signInPage, sitemap, studio, studioAlternatives, studioAlternativeHistory, studioEditions, studioManuscriptImport,
  studioConflict, studioWorldbuilding, title } from './view.mjs';

const maxBodyBytes = 2 * 1024 * 1024;
// URL-encoded UTF-8 can use nine wire bytes per UTF-16 code unit.
const maxManuscriptFormBytes = 9 * maxManuscriptLength + 64 * 1024;
const maxDraftExportBytes = 8 * 1024 * 1024;
const maxConcurrentPostUploads = 2;
const assets = new Map([
  ['/site.css', [new URL('./site.css', import.meta.url), 'text/css; charset=utf-8']],
  ['/app.webmanifest', [new URL('./app.webmanifest', import.meta.url), 'application/manifest+json; charset=utf-8']],
  ['/app-icon-180.png', [new URL('./app-icon-180.png', import.meta.url), 'image/png']],
  ['/app-icon-192.png', [new URL('./app-icon-192.png', import.meta.url), 'image/png']],
  ['/app-icon-512.png', [new URL('./app-icon-512.png', import.meta.url), 'image/png']],
  ['/site.js', [new URL('./site.js', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/chapter-differences.mjs', [new URL('./chapter-differences.mjs', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/manuscript-import.mjs', [new URL('./manuscript-import.mjs', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/newsreader-16pt-regular.woff2', [new URL('./newsreader-16pt-regular.woff2', import.meta.url), 'font/woff2']]
]);
const digest = text => createHash('sha256').update(text).digest();
const fixedHeaders = {
  'Content-Security-Policy': "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; media-src 'self'; font-src 'self'; manifest-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  // Native same-site form navigation must send its Origin for the studio check.
  'Referrer-Policy': 'same-origin'
};
const noStore = { 'Cache-Control': 'no-store' };
const editorHeaders = { ...noStore,
  'Content-Security-Policy': fixedHeaders['Content-Security-Policy'] + "; connect-src 'self'" };
const studioMessages = new Map([['draft', 'Draft saved.'], ['publish', 'Chapter published.'],
  ['unpublish', 'Chapter unpublished. The draft is still available.']]);

function editionReviewText(editions) {
  const sections = editions.map(({ side, chapters }) => {
    const heading = side === 'left' ? 'Left edition' : 'Right edition';
    const passages = chapters.map(({ number, title, revision, body }) => {
      const label = number === 0 ? 'Prologue' : 'Chapter ' + number;
      return `${label} · ${title.replace(/[\r\n]+/g, ' ')}\nSaved revision ${revision}\n\n${body}`;
    });
    return [heading, ...(passages.length ? passages : ['No chapter selected.'])].join('\n\n');
  });
  return '\uFEFF' + ['Booksite edition review', ...sections].join('\n\n') + '\n';
}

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

export function videoFailureCause(error) {
  if (error?.code === 'ENOENT' && error.syscall?.startsWith('spawn ')) return 'missing';
  if (['ENOENT', 'ENOSPC', 'EACCES', 'EPERM', 'EROFS'].includes(error?.code)) return 'storage';
  return error?.killed ? 'interrupted' : 'encoder';
}

async function readPost(request, encodeVideo) {
  const contentType = request.headers['content-type'];
  if (contentType?.split(';')[0] !== 'multipart/form-data') return null;
  const bytes = await readBytes(request, (encodeVideo ? 32 * 1024 * 1024 : maxImageBytes) + 32 * 1024);
  if (!bytes) return null;
  const form = await new Response(bytes, { headers: { 'Content-Type': contentType } }).formData().catch(() => null);
  if (!form || ['body', 'alt', 'image'].some(field => form.getAll(field).length !== 1) ||
      form.getAll('novelPath').length > 1) return null;
  const body = form.get('body');
  const alt = form.get('alt');
  const image = form.get('image');
  const novelPath = form.get('novelPath') ?? '';
  if (typeof body !== 'string' || body.length > 2000 ||
      typeof alt !== 'string' || alt.length > 300 || typeof novelPath !== 'string' ||
      (!(image instanceof File) && image !== '')) return null;
  const text = body.trim();
  const description = alt.trim();
  const video = form.get('video');
  if (form.getAll('video').length > 1 || (video && !(video instanceof File))) return null;
  if (video?.size) {
    if (!encodeVideo || image.size || !description) return null;
    let clip;
    try { clip = await encodeVideo(video); }
    catch (error) {
      return { videoUnavailable: videoFailureCause(error) };
    }
    return clip ? { body: text, alt: description, novelPath, video: clip.bytes,
      media: { bytes: clip.poster } } : null;
  }
  if (image === '' || !image.size) return text ? { body: text, alt: '', media: null, novelPath } : null;
  if (!description) return null;
  const media = await imageForPost(image);
  return media ? { body: text, alt: description, media, novelPath } : null;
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
      title.length > 160 || body.length > 180000) return null;
  return { slug, chapter: { slug, number: Number(number), body,
    // Older readers require a nonempty label. Never infer placeholder status from author text.
    ...(title ? { title } : { title: 'Untitled chapter ' + Number(number), untitled: true }),
    ...(opening ? { opening } : {}), ...(illustration === 'yes' ? { illustration: true } : {}) }, intent, revision };
}

function novelDetails(form) {
  if (!form || ['title', 'synopsis'].some(field => form.getAll(field).length !== 1)) return null;
  const title = form.get('title').trim();
  const synopsis = form.get('synopsis').trim();
  return title && title.length <= 160 && synopsis.length <= 1500 ? { title, synopsis } : null;
}

const publishedChapters = async library => ordered((await library.list()).map(record => record.published).filter(Boolean));

export async function readOwnerToken(environment = process.env) {
  const direct = environment.BOOKSITE_OWNER_TOKEN;
  const file = environment.BOOKSITE_OWNER_TOKEN_FILE;
  if (!file) {
    if (!direct && environment.BOOKSITE_REQUIRE_OWNER_TOKEN === 'true') throw Error('A Booksite owner credential is required.');
    return direct;
  }
  if (direct) throw Error('Set only one Booksite owner credential source.');
  if (!isAbsolute(file)) throw Error('The Booksite owner credential file requires an absolute path.');
  try {
    const handle = await open(file, 'r');
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size < 32 || info.size > 130) throw Error();
      if (process.platform !== 'win32' && (info.mode & 0o077)) throw Error();
      const buffer = Buffer.alloc(131);
      const { bytesRead } = await handle.read(buffer);
      if (bytesRead !== info.size) throw Error();
      const token = buffer.subarray(0, bytesRead).toString('utf8').replace(/\r?\n$/, '');
      if (token.match(/^[a-zA-Z0-9_-]{32,128}$/)?.[0] !== token) throw Error();
      return token;
    } finally {
      await handle.close();
    }
  } catch {
    throw Error('The Booksite owner credential file is unreadable or invalid.');
  }
}

export function createBooksite({ directory, origin, ownerToken, allowLoopbackPreview = false, links = {}, sourceSha = null,
  googleDrive = {}, accessMode = 'public', ownerOrigin, directIngress = false, localEdition = false, encodeVideo }) {
  if (localEdition && (!allowLoopbackPreview || !ownerToken || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)))
    throw Error('Local edition requires a private loopback listener.');
  if (!['public', 'guest', 'invite-only'].includes(accessMode)) throw Error('Invalid Booksite access mode.');
  const inviteOnly = accessMode === 'invite-only';
  const appOnly = accessMode !== 'public';
  if (appOnly && !ownerToken) throw Error('App-only Booksite requires an owner credential.');
  const library = createLibrary(directory);
  const novels = createNovelCatalog(directory);
  const profile = createProfile(directory);
  const memberProfile = handle => createProfile(directory, handle);
  const profileFor = owner => owner ? memberProfile(owner) : profile;
  async function publishedPhoto(active, id) {
    const post = await active.summary(id);
    return post?.published && post.media && !post.short ? post : null;
  }
  async function coverOptions(active, selectedId) {
    const { items } = await active.list({ photosOnly: true });
    if (selectedId && !items.some(post => post.id === selectedId)) {
      const selected = await publishedPhoto(active, selectedId);
      if (selected) items.push(selected);
    }
    return items;
  }
  const navigation = { shorts: Boolean(encodeVideo), author: urlLink(links.author), patreon: urlLink(links.patreon), accounts: Boolean(ownerToken),
    localEdition, guestBrowsing: accessMode === 'guest' };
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
  if (appOnly && !publicOrigin) throw Error('App-only Booksite requires an exact HTTPS origin.');
  const privateStudio = ownerOrigin === undefined ? null : URL.parse(ownerOrigin);
  if (ownerOrigin !== undefined && (!privateStudio || privateStudio.protocol !== 'https:' ||
      privateStudio.href !== privateStudio.origin + '/' || privateStudio.origin === publicOrigin?.origin ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(privateStudio.hostname)))
    throw Error('The private studio requires a distinct loopback HTTPS origin.');
  if (directIngress && (!privateStudio || !publicOrigin || !appOnly))
    throw Error('Direct ingress requires an HTTPS app mode and a private studio origin.');
  const accessHeaders = appOnly ? { ...noStore, 'X-Robots-Tag': 'noindex, nofollow' } : {};
  const bulkImport = createBulkWorkspace({ ...googleDrive, origin: (privateStudio ?? publicOrigin)?.origin });
  const community = createCommunity(directory, ownerToken, Boolean(publicOrigin), { localEdition });
  const signInLimit = createSignInLimit();
  let activePostUploads = 0;
  const novelVisible = async novel => !novel.owner || Boolean(await community.member(novel.owner));
  const publishedNovels = async (owner, catalog) => (await Promise.all((catalog ?? await novels.list())
    .filter(novel => owner === undefined || (novel.owner ?? 'owner') === owner)
    .map(async novel => await novelVisible(novel) ?
      { novel, chapters: await publishedChapters(novels.chapters(novel)) } : null)))
    .filter(entry => entry?.chapters.length);
  async function postWorks(owner) {
    const works = (await publishedNovels(owner)).map(({ novel }) => ({
      path: '/novels/' + novel.slug, title: novel.title
    }));
    if (owner === 'owner' && (await publishedChapters(library)).length)
      works.unshift({ path: '/chapters', title });
    return works;
  }

  async function serve(request, response, direct = false) {
    const send = (status, body, headers = {}) => {
      response.writeHead(status, { ...fixedHeaders, 'Content-Type': 'text/html; charset=utf-8', ...headers, ...accessHeaders });
      response.end(request.method === 'HEAD' ? undefined : body);
    };
    const failure = (status, title, message, headers = {}) => send(status, layout(title,
      `<section class="catalog"><h1>${title}</h1><p>${message}</p><a href="/chapters">Chapter index →</a></section>`,
      navigation, true), { 'Cache-Control': 'no-store', ...headers });
    try {
      const url = new URL(request.url, 'http://localhost');
      const route = url.pathname;
      const reading = request.method === 'GET' || request.method === 'HEAD';
      const writing = request.method === 'POST';
      const sameOrigin = originUrl && request.headers.origin === originUrl.origin;
      const ownerHost = !direct && (!privateStudio || request.headers.host?.toLowerCase() === privateStudio.host);
      const ownerWrite = privateStudio ? ownerHost && request.headers.origin === privateStudio.origin : sameOrigin;
      let memberSession;
      const member = () => memberSession ??= community.session(request.headers.cookie)
        .then(person => !ownerHost && person?.handle === 'owner' ? null : person);
      const allowRead = () => failure(405, 'Method unavailable', 'Open the page to read.', { Allow: 'GET, HEAD' });
      const discuss = async (links, render, targetOwner = 'owner') => {
        if (!community.enabled) return reading ? send(200, render(links), noStore) : allowRead();
        const cursor = url.searchParams.get('beforeComment');
        const before = commentId.test(cursor) ? cursor : null;
        if (reading) {
          const comments = await community.list(route, before);
          return send(200, render({ ...links, discussion: { target: route, targetOwner, member: await member(), before, ...comments } }), noStore);
        }
        if (!writing) return allowRead();
        if (!sameOrigin) return failure(403, 'Request refused', 'Post from the discussion on this site.');
        const signedIn = await member();
        if (!signedIn) return failure(401, 'Sign in to post', 'Use your Booksite account to comment.');
        const form = await readFields(request, 24 * 1024);
        const intent = form?.getAll('intent').length === 1 ? form.get('intent') : '';
        if (intent === 'comment') {
          const body = form.getAll('body').length === 1 ? form.get('body').trim() : '';
          if (!body || body.length > 1500) return failure(400, 'Check your comment', 'Use up to 1,500 characters.');
          if (!await community.comment(route, signedIn, body))
            return failure(409, 'Comments are closed', 'The existing discussion is still available on its page.');
        } else if (intent === 'close' || intent === 'reopen') {
          if (!await community.setDiscussionClosed(route, signedIn, targetOwner, intent === 'close'))
            return failure(403, 'Request refused', 'Only the creator or site owner can change this discussion.');
        } else if (intent === 'remove') {
          if (form.getAll('id').length !== 1 || !await community.remove(route, signedIn, form.get('id'), targetOwner))
            return failure(404, 'Comment not found', 'Choose a comment you can remove.');
        } else return failure(400, 'Check your comment', 'Use the discussion form to make changes.');
        const page = intent !== 'comment' && before ? '?beforeComment=' + before : '';
        return send(303, '', { ...noStore, Location: route + page + '#discussion' });
      };
      const profileEditor = async (active, prefix, person) => {
        const works = () => postWorks(person?.handle ?? 'owner');
        const linkUnavailable = () => failure(400, 'Check the related novel', 'Choose one of your published works.');
        if (route === prefix && reading) {
          const before = url.searchParams.get('before');
          const messages = { bio: 'Bio saved.', post: 'Post published.', edited: 'Post saved.', withdrawn: 'Post withdrawn.',
            cover: 'Shattered Dao Heart cover saved.' };
          const status = url.searchParams.get('status');
          const posts = await active.list({ before: postId.test(before) ? before : null });
          const selectedId = person ? null : await active.frontCover();
          const frontCover = person ? null : { selectedId, photos: await coverOptions(active, selectedId) };
          return send(200, profileStudio(await active.bio(), posts, navigation,
            Object.hasOwn(messages, status) ? messages[status] : '', person, await works(), frontCover), editorHeaders);
        }
        if (route.startsWith(prefix + '/posts/')) {
          const id = route.slice(prefix.length + '/posts/'.length);
          const post = await active.get(id);
          const missing = () => failure(404, 'Post not found', 'Choose a published post in your profile studio.');
          if (!post?.published) return missing();
          if (reading) return send(200, editProfilePost(post, navigation, person, await works()), noStore);
          if (!writing) return allowRead();
          const form = await readFields(request, 32 * 1024);
          if (!form || ['body', 'alt', 'revision'].some(field => form.getAll(field).length !== 1) ||
              form.getAll('novelPath').length > 1 ||
              form.get('body').length > 2000 || form.get('alt').length > 300)
            return failure(400, 'Check your post', 'Keep the caption and image description within the form limits.');
          const novelPath = form.get('novelPath') ?? undefined;
          const submittedWork = novelPath ? (await works()).find(work => work.path === novelPath) : null;
          if (novelPath && !submittedWork) return linkUnavailable();
          const changes = { body: form.get('body').trim(), alt: form.get('alt').trim(), revision: form.get('revision'), novelPath };
          const result = await active.edit(id, changes);
          if (result === 'missing') return missing();
          if (result === 'conflict') return send(409, editProfilePost(post, navigation, person, [],
            { ...changes, relatedWork: submittedWork }), noStore);
          if (result === 'invalid') return failure(400, 'Check your post', 'Enter a caption for a text post or describe the image.');
          return send(303, '', { ...noStore, Location: prefix + '?status=edited' });
        }
        if (!writing) return allowRead();
        if (route === prefix + '/bio') {
          const form = await readFields(request, 8 * 1024);
          const body = form?.get('body');
          if (form?.getAll('body').length !== 1 || body.length > 600)
            return failure(400, 'Check your bio', 'Keep your bio to 600 characters.');
          await active.saveBio(body.trim());
          return send(303, '', { ...noStore, Location: prefix + '?status=bio' });
        }
        if (!person && route === prefix + '/cover') {
          const form = await readFields(request, 1024);
          const id = form?.get('coverPostId');
          if (form?.getAll('coverPostId').length !== 1 || (id && !await publishedPhoto(active, id)))
            return failure(400, 'Check the cover', 'Select one of your published artwork posts.');
          await active.saveFrontCover(id || null);
          return send(303, '', { ...noStore, Location: prefix + '?status=cover' });
        }
        if (route === prefix + '/posts') {
          if (activePostUploads >= maxConcurrentPostUploads)
            return failure(503, 'Uploads are busy', 'Try publishing again when the current uploads finish.', { Connection: 'close' });
          activePostUploads++;
          try {
            const post = await readPost(request, encodeVideo);
            if (post?.videoUnavailable) return failure(502, 'ERROR · Video processing failed',
              'Nothing was posted. Check free space and extract the entire Booksite ZIP into a fresh folder before you retry. Text and photo posts still work.',
              { 'X-Booksite-Post': 'video-rejected:' + post.videoUnavailable + ':' + randomUUID().replaceAll('-', '').slice(0, 12) });
            if (!post) return failure(400, 'Check your post', encodeVideo ? 'Write a text post or add one described photo (5 MB) or MP4/WebM short (32 MB). Check that the file plays and try again.' : 'Enter a caption or choose a JPEG, PNG, or WebP image up to 5 MB and describe it.');
            if (post.novelPath && !(await works()).some(work => work.path === post.novelPath)) return linkUnavailable();
            await active.publish(post.body, post.alt, post.media, post.novelPath || undefined, post.video);
            return send(303, '', { ...noStore, Location: prefix + '?status=post' });
          } finally {
            activePostUploads--;
          }
        }
        if (route === prefix + '/withdraw') {
          const form = await readFields(request, 1024);
          if (form?.getAll('id').length !== 1 || !await active.withdraw(form.get('id')))
            return failure(404, 'Post not found', 'Choose a published post in your profile studio.');
          return send(303, '', { ...noStore, Location: prefix + '?status=withdrawn' });
        }
        return failure(404, 'Page not found', 'Open the profile studio to manage posts.');
      };
      const chapterEditor = async (active, scopedNavigation) => {
        if (url.searchParams.get('view') === 'draft-export') {
          if (!reading) return allowRead();
          const draftSets = url.searchParams.getAll('draftSet');
          if (draftSets.length && (draftSets.length !== 1 || draftSets[0] !== 'current'))
            return failure(400, 'Unknown draft selection', 'Choose one download option from the studio.');
          const currentOnly = draftSets.length === 1;
          const chapters = [];
          let bytes = 0;
          const complete = await active.snapshotEdition(({ draft, alternatives, preferredAlternative }) => {
            const preferred = currentOnly ? null : alternatives?.find(choice => choice.id === preferredAlternative && !choice.archived);
            const selected = preferred ?? draft;
            if (isChapterPlan(selected)) return;
            const label = draft.number === 0 ? 'Prologue' : 'Chapter ' + draft.number;
            const heading = draft.title.replace(/[\r\n]+/g, ' ').trim();
            const text = '# ' + label + ': ' + heading + '\n\n' + selected.body + '\n';
            bytes += Buffer.byteLength(text) + (chapters.length ? 1 : 0);
            if (bytes > maxDraftExportBytes) return false;
            chapters.push({ slug: draft.slug, number: draft.number, text });
          });
          if (!complete) return failure(413, 'Draft export is too large', 'This download is limited to 8 MiB.');
          if (!chapters.length) return failure(404, 'No chapter text', 'Save text in the selected versions before downloading your manuscript.');
          const text = ordered(chapters).map(chapter => chapter.text).join('\n');
          return send(200, text, { ...noStore, 'Content-Type': 'text/plain; charset=utf-8',
            'Content-Disposition': `attachment; filename="booksite-${currentOnly ? 'current' : 'saved'}-drafts.txt"`,
            'Content-Length': bytes });
        }
        if (url.searchParams.get('view') === 'worldbuilding') {
          if (writing) {
            const form = await readFields(request, 100 * 1024);
            const field = key => form?.getAll(key).length === 1 ? form.get(key) : null;
            const id = field('id');
            const revision = field('revision');
            const kind = field('kind');
            const title = field('title')?.trim();
            const body = field('body')?.replaceAll('\r\n', '\n').trim();
            if ((id !== '' && !validAlternativeId(id)) || (revision !== '' && !validAlternativeId(revision)) ||
                !kind || !Object.hasOwn(worldbuildingKinds, kind) || !title || title.length > 120 || !body || body.length > 8000)
              return failure(400, 'Check the note', 'Choose a kind and enter a title and a statement.');
            const note = { kind, title, body };
            const saved = await active.saveWorldbuilding(id, revision, note);
            if (!saved) return send(409, studioWorldbuilding(await active.readWorldbuilding(), id,
              scopedNavigation, { submitted: note }), noStore);
            return send(303, '', { ...noStore, Location: route + '?view=worldbuilding&note=' + saved + '&saved=yes' });
          }
          if (!reading) return allowRead();
          const world = await active.readWorldbuilding();
          const id = url.searchParams.get('note');
          if (id && !world.notes.some(note => note.id === id))
            return failure(404, 'Note not found', 'Choose a saved worldbuilding note.');
          return send(200, studioWorldbuilding(world, id, scopedNavigation, { saved: url.searchParams.get('saved') === 'yes' }), noStore);
        }
        const localOwner = localEdition && (route === '/studio' || route.startsWith('/studio/novels/'));
        const slug = url.searchParams.get('chapter');
        const alternativeAction = url.searchParams.get('alternative');
        if (writing && alternativeAction !== null) {
          const selected = validSlug(slug) ? await active.read(slug) : null;
          if (!selected) return failure(404, 'Chapter not found', 'Choose a saved chapter in the studio.');
          if (alternativeAction === 'review-download') {
            const form = await readFields(request, 2048);
            const savedDraftOnly = url.searchParams.get('view') === 'review-draft';
            const sides = ['left', 'right'].map(side => url.searchParams.getAll(side));
            const invalidSelection = savedDraftOnly ? url.searchParams.size !== 3 :
              sides.some(ids => ids.length !== 1 || (ids[0] !== 'draft' && !validAlternativeId(ids[0])));
            const proof = form?.get('proof');
            if (form?.getAll('proof').length !== 1 || !validEditionDigest(proof) || invalidSelection)
              return failure(400, 'Check the review selection', 'Open the saved draft or comparison before downloading.');
            const snapshot = chapterReviewSnapshot(selected, scopedNavigation.novel?.slug ?? '.original',
              savedDraftOnly ? 'draft' : sides[0][0], savedDraftOnly ? undefined : sides[1][0]);
            if (!snapshot || editionDigest(snapshot) !== proof)
              return failure(409, savedDraftOnly ? 'Saved draft changed' : 'Comparison changed',
                'Open the current saved version before downloading a review copy.');
            const download = JSON.stringify(snapshot, null, 2) + '\n';
            const filename = savedDraftOnly ? 'booksite-saved-draft-review.json' : 'booksite-chapter-review.json';
            return send(200, download, {
              ...noStore, 'Content-Type': 'application/json; charset=utf-8',
              'Content-Disposition': `attachment; filename="${filename}"`,
              'Content-Length': Buffer.byteLength(download)
            });
          }

          const all = alternativeAction === 'save-all';
          const form = await readFields(request, (all ? 3 : alternativeAction === 'save-both' ? 2 : 1) * maxBodyBytes);
          const field = key => form?.getAll(key).length === 1 ? form.get(key) : null;
          const revision = alternativeAction === 'save-both' ? '' : field('revision');
          const invalid = () => failure(400, 'Check the alternative', 'Use a name of up to 80 characters and text within the chapter limit.');
          if (revision !== '' && !validAlternativeId(revision)) return invalid();
          const comparison = new URLSearchParams({ chapter: slug, view: 'alternatives' });
          const receipt = validAlternativeId(field('receipt')) ? field('receipt') : undefined;
          const returnTo = receipt => send(303, '', { ...noStore, Location: route + '?' + comparison +
            (validAlternativeId(receipt) ? '#saved-' + receipt : '') });
          for (const side of ['left', 'right']) {
            const choice = url.searchParams.get(side);
            if (choice === 'draft' || validAlternativeId(choice)) comparison.set(side, choice);
          }
          if (alternativeAction === 'edit-draft') {
            const id = field('id');
            const draftRevision = field('draftRevision');
            if (!validAlternativeId(id) || !validAlternativeId(revision) ||
                (draftRevision !== '' && !validAlternativeId(draftRevision)))
              return failure(400, 'Check the alternative', 'Open a saved version from the comparison.');
            const alternative = selected.alternatives?.find(item => item.id === id && !item.archived);
            if (alternative?.revision !== revision || (selected.revision ?? '') !== draftRevision)
              return failure(409, 'Comparison changed', 'Open the current comparison before copying text into the editor.');
            const records = (await active.list()).sort((a, b) => a.draft.number - b.draft.number);
            return send(200, studio(records, selected, scopedNavigation, '', { loadedAlternative: alternative }), editorHeaders);
          }
          if (alternativeAction === 'restore-checkpoint') {
            const id = field('id');
            const checkpoint = field('checkpoint');
            if (![id, revision, checkpoint].every(validAlternativeId))
              return failure(400, 'Check the revision', 'Open a saved revision before restoring it.');
            if (!await active.restoreAlternativeCheckpoint(slug, id, revision, checkpoint))
              return failure(409, 'Alternative changed', 'Open the current alternative and review its revisions before restoring.');
            return returnTo();
          }
          if (['prefer', 'archive', 'restore'].includes(alternativeAction)) {
            const id = field('id');
            const preferred = field('preferred');
            if ((!validAlternativeId(id) && !(id === 'draft' && alternativeAction === 'prefer')) ||
                (preferred !== 'draft' && !validAlternativeId(preferred)))
              return failure(400, 'Check the alternative', 'Choose a chapter version from the comparison.');
            if (!await active.manageAlternative(slug, id, revision, preferred, alternativeAction))
              return failure(409, 'Alternative changed', 'Reload the comparison before changing the preferred or archived version.');
            if (alternativeAction === 'restore') comparison.set('right', id);
            return returnTo();
          }
          if (alternativeAction === 'fork' || alternativeAction === 'compose') {
            const name = field('name')?.trim();
            if (!name || name.length > 80) return invalid();
            const composing = alternativeAction === 'compose';
            const from = composing ? 'combined' : field('from');
            const body = composing ? field('body')?.replaceAll('\r\n', '\n') : from === 'empty' ? '' : undefined;
            const parts = !composing && from ? from.split(':') : [];
            const source = parts.length === 2 && parts.every(validAlternativeId)
              ? { id: parts[0], revision: parts[1] } : undefined;
            if (composing ? (!body?.trim() || body.length > 180000) : (from !== 'saved' && from !== 'empty' && !source))
              return invalid();
            const id = await active.forkAlternative(slug, name, revision, { body, source, receipt: composing ? receipt : undefined });
            if (!id && composing)
              return send(409, studioAlternatives(await active.read(slug), scopedNavigation,
                comparison.get('left'), comparison.get('right'), { composition: { name, body } }), noStore);
            if (!id) return failure(409, 'Alternative not created', 'Reload the comparison to select a current saved version or check its alternative limit.');
            if (source) comparison.set('left', source.id);
            comparison.set('right', id);
            return returnTo(composing ? field('receipt') : null);
          }
          const readEdit = prefix => {
            const id = field(prefix + 'id');
            const body = field(prefix + 'body')?.replaceAll('\r\n', '\n');
            return { id, revision: field(prefix + 'revision'),
              name: id === 'draft' ? 'Current saved draft' : field(prefix + 'name')?.trim(),
              body: id === 'draft' ? body?.trim() : body };
          };
          const both = all || alternativeAction === 'save-both';
          const composition = all ? { id: randomUUID(), receipt, revision, name: field('name')?.trim(),
            body: field('body')?.replaceAll('\r\n', '\n') } : undefined;
          if (all && (!validAlternativeId(revision) || !composition.name || composition.name.length > 80 ||
              !composition.body?.trim() || composition.body.length > 180000)) return invalid();
          if (!both && alternativeAction !== 'save') return invalid();
          const edits = both ? ['left', 'right'].map(side => readEdit(side + '-')) : [readEdit('')];
          if (edits.some(edit => (edit.id !== 'draft' && !validAlternativeId(edit.id)) ||
            !validAlternativeId(edit.revision) || !edit.name || edit.name.length > 80 ||
            edit.body === undefined || edit.body.length > 180000 || (edit.id === 'draft' && !edit.body))) return invalid();
          if (both && (edits[0].id === edits[1].id || edits[0].id !== comparison.get('left') ||
              edits[1].id !== comparison.get('right'))) return invalid();
          if (await active.saveAlternatives(slug, edits, { localOwner, composition })) {
            if (all) comparison.set('right', composition.id);
            return returnTo(field('receipt'));
          }
          return send(409, studioAlternatives(await active.read(slug), scopedNavigation,
            comparison.get('left'), comparison.get('right'), { unsaved: edits, composition }), noStore);
        }
        if (writing) {
          const input = await readForm(request);
          if (!input) return failure(400, 'Check the chapter fields', 'Use a unique chapter slug, a title, and a text file within the upload limit.');
          if (input.intent === 'preview') return send(200, draftPreview(input.chapter, scopedNavigation, { unsaved: true }), noStore);
          if (input.intent === 'publish' && (input.chapter.untitled || isChapterPlan(input.chapter))) {
            const selected = input.revision ? await active.read(input.slug) : null;
            if (input.revision && !selected) return send(409, studioConflict(input.slug, input.chapter, scopedNavigation), noStore);
            const records = (await active.list()).sort((a, b) => a.draft.number - b.draft.number);
            // Retain the submitted revision so retrying cannot overwrite a newer draft.
            return send(400, studio(records, selected, scopedNavigation,
              (input.chapter.untitled ? 'Add a title' : 'Add chapter text') +
                ' before publishing. Your edits are still here and have not been saved.',
              { rejected: input }), editorHeaders);
          }
          const saved = await active.save(input.slug, input.chapter, input.intent, input.revision,
            { localOwner });
          if (!saved) {
            const current = input.chapter && input.revision ? await active.read(input.slug) : null;
            if (!current) return send(409, studioConflict(input.slug, input.chapter, scopedNavigation), noStore);
            const records = (await active.list()).sort((a, b) => a.draft.number - b.draft.number);
            return send(409, studio(records, current, scopedNavigation, '', { recoveredDraft: input.chapter }), editorHeaders);
          }
          return send(303, '', { ...noStore, Location: route + '?chapter=' + input.slug + '&status=' + input.intent });
        }
        if (!reading) return allowRead();
        const selected = slug ? await active.read(slug) : null;
        if (slug && !selected) return failure(404, 'Chapter not found', 'Choose a saved chapter in the studio.');
        if (selected && url.searchParams.get('view') === 'fork-base') {
          const base = await active.readForkBase(slug);
          return base ? send(200, draftPreview(base.draft, scopedNavigation, { forkBase: true }), noStore) :
            failure(404, 'Fork base not found', 'Choose a chapter inherited from the source edition.');
        }
        if (selected && url.searchParams.get('view') === 'preview')
          return send(200, draftPreview(selected.draft, scopedNavigation), noStore);
        if (selected && url.searchParams.get('view') === 'alternative-history') {
          const alternative = selected.alternatives?.find(item => item.id === url.searchParams.get('id'));
          const checkpoint = await active.readAlternativeCheckpoint(slug, alternative, url.searchParams.get('checkpoint'));
          if (!checkpoint) return failure(404, 'Revision not found', 'Open a saved revision from its chapter comparison.');
          return send(200, studioAlternativeHistory(selected, alternative, checkpoint, scopedNavigation), noStore);
        }
        if (selected && url.searchParams.get('view') === 'alternatives')
          return send(200, studioAlternatives(selected, scopedNavigation, url.searchParams.get('left'),
            url.searchParams.get('right')), noStore);
        const status = url.searchParams.get('status');
        const message = status === 'draft' && isChapterPlan(selected?.draft)
          ? 'Chapter planned. Add text when you are ready.' : studioMessages.get(status);
        const records = (await active.list()).sort((a, b) => a.draft.number - b.draft.number);
        if (selected && url.searchParams.get('view') === 'previous-draft') {
          if (selected.revision !== url.searchParams.get('revision'))
            return failure(409, 'Draft changed', 'Open the saved chapter again to review its previous draft.');
          if (!selected.previousDraft)
            return failure(404, 'No previous draft', 'This chapter has no earlier saved text.');
          return send(200, studio(records, selected, scopedNavigation, '', { previousDraft: selected.previousDraft }), editorHeaders);
        }
        return send(200, studio(records, selected, scopedNavigation, message), editorHeaders);
      };
      const novelEditor = async (prefix, person) => {
        const owner = person?.handle ?? 'owner';
        if (route === prefix) {
          if (!person && ['bulk-sources', 'drive-connect', 'drive-callback', 'drive-disconnect', 'drive-setup', 'drive-clear-setup'].includes(url.searchParams.get('view')))
            return await bulkImport.handle({ request, url, reading, writing, send, allowRead, readBytes, readFields, novelDetails, navigation, novels });
          if (url.searchParams.get('view') === 'import-manuscript') {
            if (reading) return send(200, studioManuscriptImport(navigation, prefix), noStore);
            if (!writing) return allowRead();
            const form = await readFields(request, maxManuscriptFormBytes);
            const field = key => form?.getAll(key).length === 1 ? form.get(key) : null;
            const slug = field('slug');
            const details = novelDetails(form);
            const source = field('source');
            const action = field('action');
            const input = { slug, ...details, source };
            const render = (status, feedback) =>
              send(status, studioManuscriptImport(navigation, prefix, input, feedback), noStore);
            if (!validSlug(slug) || !details || !['preview', 'commit'].includes(action))
              return render(400, { problem: 'Enter a new novel slug, a title, and a manuscript.' });
            const plan = planManuscript(source);
            if (plan.problem) return render(400, plan);
            const novel = { slug, ...details };
            if (person) Object.assign(novel, { owner, authorName: person.name });
            // Bind the exact normalized source, destinations and author to the
            // preview. Editing any of them requires another preview.
            const proof = editionDigest([owner, novel, plan]);
            if (action === 'preview') return render(200, { plan, proof });
            if (field('proof') !== proof)
              return render(409, { problem: 'The manuscript or novel details changed. Preview the new selection first.' });
            if (!await novels.importManuscript(novel, plan))
              return render(409, { problem: 'That novel address already exists. Choose a new one and preview again.' });
            return send(303, '', { ...noStore, Location: prefix + '/' + novel.slug });
          }

          if (url.searchParams.get('view') === 'editions') {
            if (!reading && !writing) return allowRead();
            const reviewExport = url.searchParams.has('export');
            if (reviewExport && (!writing || url.searchParams.size !== 4 || url.searchParams.get('export') !== 'review'))
              return failure(400, 'Check the review selection', 'Open an edition comparison to download selected chapters.');
            const owned = (await novels.list()).filter(novel => (novel.owner ?? 'owner') === owner);
            const editions = owned.map(novel => ({ key: novel.slug, title: novel.title, novel }));
            if (!person) editions.unshift({ key: '.original', title, novel: null });
            const keys = ['left', 'right'].map(side => url.searchParams.get(side));
            const requested = keys.map(key => editions.find(edition => edition.key === key));
            if (!writing && keys.every(key => key === null))
              return send(200, studioEditions(editions, [], navigation, prefix), noStore);
            if (!requested.every(Boolean) || keys[0] === keys[1])
              return failure(400, 'Choose two editions', 'Select two different novels from your author studio.');
            const form = writing ? await readFields(request, 8 * 1024) : url.searchParams;
            if (!form) return failure(400, 'Check the chapter selection', 'Choose up to four distinct chapters on each side.');
            const mappings = await novels.readCorrespondences(owner, keys);
            const mappingId = !writing ? form.get('mapping') : null;
            const mapping = mappingId ? mappings.find(item => item.id === mappingId) : null;
            if (mappingId && !mapping)
              return failure(404, 'Correspondence not found', 'Choose a saved chapter correspondence for these editions.');
            const wanted = mapping ? mapping.chapters.map(side => side.map(([slug]) => slug)) :
              ['leftChapter', 'rightChapter'].map(field => form.getAll(field));
            if (wanted.some(slugs => slugs.length > 4 || new Set(slugs).size !== slugs.length || !slugs.every(validSlug)))
              return failure(400, 'Check the chapter selection', 'Choose up to four distinct chapters on each side.');
            const selected = [];
            for (const [i, edition] of requested.entries()) {
              const active = edition.novel ? novels.chapters(edition.novel) : library;
              const outline = ordered((await active.list()).map(record => record.draft));
              const chosen = new Set(wanted[i]);
              const chapters = await Promise.all(outline.filter(chapter => chosen.has(chapter.slug))
                .map(chapter => active.read(chapter.slug)));
              if (chapters.length !== chosen.size || chapters.some(record => !record))
                return failure(404, 'Chapter not found', 'Choose chapters from the selected edition.');
              const worldbuilding = !writing && form.get('worldbuilding') === 'yes'
                ? (await active.readWorldbuilding()).notes : undefined;
              selected.push({ ...edition, outline, chapters, worldbuilding });
            }
            const anchors = selected.map(edition => edition.chapters.map(record =>
              [record.draft.slug, editionDigest([record.revision ?? null, record.draft])]));
            const proof = editionDigest([owner, keys, anchors]);
            if (writing) {
              const expected = form.getAll('proof').length === 1 ? form.get('proof') : null;
              if (reviewExport) {
                const formats = form.getAll('format');
                const format = formats[0] ?? 'json';
                if (!validEditionDigest(expected) || !anchors.some(side => side.length) ||
                    formats.length > 1 || !['json', 'text'].includes(format))
                  return failure(400, 'Check the review selection', 'Select at least one saved chapter before downloading.');
                if (expected !== proof)
                  return failure(409, 'Comparison changed', 'Open the current comparison before downloading a review copy.');
                const packet = { schema: 'heaven-booksite/edition-review/v1', editions: selected.map((edition, i) => ({
                  side: i === 0 ? 'left' : 'right',
                  chapters: edition.chapters.map(({ draft }, j) => ({
                    number: draft.number, title: draft.title, revision: anchors[i][j][1], body: draft.body
                  }))
                })) };
                const plain = format === 'text';
                const download = plain ? editionReviewText(packet.editions) : JSON.stringify(packet, null, 2) + '\n';
                const bytes = Buffer.byteLength(download);
                if (bytes > maxDraftExportBytes)
                  return failure(413, 'Review copy is too large', 'Select fewer chapters for the 8 MiB download limit.');
                return send(200, download, { ...noStore,
                  'Content-Type': plain ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
                  'Content-Disposition': `attachment; filename="booksite-edition-review.${plain ? 'txt' : 'json'}"`,
                  'Content-Length': bytes });
              }
              const name = form.getAll('name').length === 1 ? form.get('name').trim() : '';
              if (!name || name.length > 80 || !validEditionDigest(expected) || !anchors.some(side => side.length))
                return failure(400, 'Check the correspondence', 'Name a comparison with at least one selected chapter.');
              if (expected !== proof)
                return failure(409, 'Comparison changed', 'Open and review the current chapter revisions before saving.');
              const id = await novels.saveCorrespondence(owner, keys, { name, chapters: anchors });
              const address = new URLSearchParams({ view: 'editions', left: keys[0], right: keys[1], mapping: id });
              return send(303, '', { ...noStore, Location: prefix + '?' + address });
            }
            const stale = mapping && editionDigest(mapping.chapters) !== editionDigest(anchors);
            return send(200, studioEditions(editions, selected, navigation, prefix, { mappings, mapping, proof, stale }), noStore);
          }
          if (reading) {
            const owned = (await novels.list()).filter(novel => (novel.owner ?? 'owner') === owner);
            return send(200, novelStudio(owned, navigation, person), editorHeaders);
          }
          if (!writing) return allowRead();
          const form = await readFields(request, 24 * 1024);
          const slug = form?.getAll('slug').length === 1 ? form.get('slug') : null;
          const details = novelDetails(form);
          if (!validSlug(slug) || !details) return failure(400, 'Check the novel fields', 'Use a URL slug, a title, and a short synopsis.');
          const novel = { slug, ...details };
          if (person) Object.assign(novel, { owner, authorName: person.name });
          const sourceKey = form.getAll('forkFrom').length <= 1 ? form.get('forkFrom') ?? '' : null;
          if (sourceKey === null) return failure(400, 'Check the source edition', 'Choose one source edition.');
          if (sourceKey) {
            const sourceNovel = await novels.read(sourceKey);
            const source = sourceKey === '.original' && !person ? library :
              sourceNovel && (sourceNovel.owner ?? 'owner') === owner ? novels.chapters(sourceNovel) : null;
            if (!source) return failure(404, 'Source edition not found', 'Choose an edition you author.');
            const result = await novels.forkEdition(novel, source, sourceKey);
            if (result === 'empty') return failure(409, 'No saved chapters', 'Save a chapter in the source edition before forking it.');
            if (result !== 'created') return failure(409, 'Novel address already used', 'Choose another novel URL slug.');
          } else if (!await novels.create(novel)) {
            return failure(409, 'Novel address already used', 'Choose another novel URL slug.');
          }
          return send(303, '', { ...noStore, Location: prefix + '/' + novel.slug });
        }
        const selected = /^([^/]+)(\/settings)?$/.exec(route.slice(prefix.length + 1));
        const novel = await novels.read(selected?.[1]);
        const missing = () => failure(404, 'Novel not found', 'Choose a novel in your studio.');
        if (!novel || (novel.owner ?? 'owner') !== owner) return missing();
        if (selected[2]) {
          const links = { ...navigation, novel };
          if (reading) return send(200, editNovelDetails(novel, links, {
            saved: url.searchParams.get('status') === 'saved', photos: await coverOptions(profileFor(novel.owner), novel.coverPostId)
          }), noStore);
          if (!writing) return allowRead();
          const form = await readFields(request, 24 * 1024);
          const details = novelDetails(form);
          const revision = form?.getAll('revision').length === 1 ? form.get('revision') : null;
          if (!details || revision === null || (revision && !/^[a-f0-9-]{36}$/.test(revision)))
            return failure(400, 'Check the novel fields', 'Enter a title and a short synopsis from the novel settings page.');
          const cover = form.get('coverPostId');
          if (form.getAll('coverPostId').length > 1)
            return failure(400, 'Check the cover', 'Select one of your published artwork posts.');
          const submittedCover = cover ? await publishedPhoto(profileFor(novel.owner), cover) : null;
          if (cover && !submittedCover)
            return failure(400, 'Check the cover', 'Select one of your published artwork posts.');
          if (cover !== null) details.coverPostId = cover || null;
          const result = await novels.edit(novel.slug, owner, details, revision);
          if (result === 'missing') return missing();
          if (result === 'conflict') return send(409, editNovelDetails(novel, links, { submitted: details, submittedCover }), noStore);
          return send(303, '', { ...noStore, Location: route + '?status=saved' });
        }
        if (!person && ['bulk-import-sources', 'bulk-import-original'].includes(url.searchParams.get('view'))) {
          if (!reading) return allowRead();
          const manifest = await novels.importedSources(novel);
          if (!manifest) return failure(404, 'No source archive', 'Open an edition created using document import.');
          if (url.searchParams.get('view') === 'bulk-import-sources')
            return send(200, renderImportedSources(novel, manifest, { ...navigation, novel }), noStore);
          const original = await novels.importedOriginal(novel, url.searchParams.get('source'));
          if (!original) return failure(404, 'Source unavailable', 'Choose a retained original from the imported sources page.');
          return send(200, original.bytes, { ...noStore, 'Content-Type': 'application/octet-stream',
            'Content-Disposition': 'attachment; filename="booksite-' + original.id + '.' + original.extension + '"',
            'Content-Length': original.bytes.length });
        }
        if (url.searchParams.get('view') === 'import-source') {
          if (!reading) return allowRead();
          const source = await novels.importedManuscript(novel);
          if (source === null) return failure(404, 'No imported manuscript', 'Open a novel created from a manuscript.');
          return send(200, source, { ...noStore, 'Content-Type': 'text/plain; charset=utf-8',
            'Content-Disposition': 'attachment; filename="booksite-import-source.txt"', 'Content-Length': Buffer.byteLength(source) });
        }

        return await chapterEditor(novels.chapters(novel), { ...navigation, novel });
      };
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
        const rules = !appOnly && publicOrigin ? `Disallow: /studio\nSitemap: ${new URL('/sitemap.xml', publicOrigin).href}\n` : 'Disallow: /\n';
        return send(200, 'User-agent: *\n' + rules, { ...noStore, 'Content-Type': 'text/plain; charset=utf-8' });
      }
      if (assets.has(route) && reading) {
        const [file, type] = assets.get(route);
        const bytes = await readFile(file);
        // Identify the exact editor source without including any page or account data.
        const asset = route === '/site.js'
          ? "const booksiteClientBuild = '" + digest(bytes).toString('hex').slice(0, 16) + "';\n" + bytes
          : bytes;
        return send(200, asset, { 'Content-Type': type, 'Cache-Control': localEdition ? 'no-store' : 'public, max-age=600' });
      }

      const ownerProfileEditor = route === '/studio/profile' || route.startsWith('/studio/profile/');
      if ((localEdition && route === '/studio/local-owner') || route === '/studio' || route === '/studio/accounts' || route === '/studio/novels' ||
          route.startsWith('/studio/novels/') || ownerProfileEditor) {
        if (!expected) return failure(503, 'Author studio', 'Chapter publishing is unavailable on this instance.');
        const authorization = request.headers.authorization;
        const credential = authorization?.startsWith('Basic ') && authorization.length < 512
          ? Buffer.from(authorization.slice(6), 'base64').toString('utf8') : '';
        if (!ownerHost || !timingSafeEqual(digest(credential), expected))
          return failure(401, 'Author studio', 'Sign in with the owner credentials.',
            { 'WWW-Authenticate': 'Basic realm="Shattered Dao Heart studio", charset="UTF-8"' });
        if (!reading && request.method !== 'POST')
          return failure(405, 'Method unavailable', 'Use the author studio to submit changes.', { Allow: 'GET, HEAD, POST' });
        if (writing && !ownerWrite)
          return failure(403, 'Request refused', 'Open the author studio from the main site before submitting.');
        if (localEdition && route === '/studio/local-owner' && writing) {
          const cookie = await community.authenticate('owner', ownerToken, request.headers.cookie);
          return cookie ? send(303, '', { ...noStore, 'Set-Cookie': cookie, Location: '/account' })
            : failure(409, 'Sign-in unavailable', 'Try again after signing out.');
        }
        if (route === '/studio/accounts') {
          if (reading) return send(200, inviteStudio(navigation), noStore);
          const form = await readFields(request, 2048);
          const input = form?.getAll('handle').length === 1 ? form.get('handle') : '';
          const handle = localEdition ? input.trim().toLowerCase() : input;
          const name = form?.getAll('name').length === 1 ? form.get('name').trim() : '';
          const intent = form?.getAll('intent').length === 1 ? form.get('intent') : '';
          const reset = intent === 'reset';
          if (intent === 'suspend' || intent === 'restore') {
            if (!memberHandle.test(handle) || handle === 'owner' ||
                !await community.setSuspended(handle, intent === 'suspend'))
              return failure(404, 'Account not found', 'Use an existing member handle.');
            return send(200, inviteStudio(navigation, null,
              intent === 'suspend' ? 'Account suspended.' : 'Account restored.'), noStore);
          }
          if (!memberHandle.test(handle) || handle === 'owner' || (!reset && (!name || name.length > 80)))
            return failure(400, 'Check the account fields', 'Choose a handle and a display name.');
          const key = reset ? await community.reset(handle) : await community.invite(handle, name);
          if (reset && !key) return failure(404, 'Account not found', 'Use an existing member handle.');
          if (!key) return failure(409, 'Handle already used', 'Choose another account handle.');
          return send(201, inviteStudio(navigation, { handle, key }), noStore);
        }
        if (ownerProfileEditor) return await profileEditor(profile, '/studio/profile');
        if (route === '/studio') return await chapterEditor(library, navigation);
        return await novelEditor('/studio/novels');
      }
      if (route === '/account/novels' || route.startsWith('/account/novels/')) {
        if (writing && !sameOrigin) return failure(403, 'Request refused', 'Edit your novel from this site.');
        const person = await member();
        if (!person || person.handle === 'owner') return failure(401, 'Sign in as a member', 'Open your member account before editing.');
        return await novelEditor('/account/novels', person);
      }

      if (route === '/account/profile' || route.startsWith('/account/profile/')) {
        if (writing && !sameOrigin) return failure(403, 'Request refused', 'Edit your profile from this site.');
        const person = await member();
        if (!person || person.handle === 'owner') return failure(401, 'Sign in as a member', 'Open your member account before editing.');
        return await profileEditor(memberProfile(person.handle), '/account/profile', person);
      }
      if (localEdition && route === '/account/create') {
        const show = (status, message) => send(status, registerPage(navigation, message), noStore);
        if (reading) return show(200);
        if (!writing || !sameOrigin) return failure(403, 'Request refused', 'Create your account from this app.');
        const form = await readFields(request, 4096);
        const field = name => form?.getAll(name).length === 1 ? form.get(name) : '';
        const name = field('handle').trim();
        const handle = name.toLowerCase();
        const password = field('key');
        if (!/^[a-zA-Z][a-zA-Z0-9-]{2,31}$/.test(name) || /^(owner|con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(handle))
          return show(400, 'Choose another username. Start with a letter and use 3–32 letters, digits or hyphens.');
        if ([...password].length < 12 || password.length > 128)
          return show(400, 'Use a password of 12–128 characters.');
        if (password !== field('confirm')) return show(400, 'Passwords do not match. Please enter them again.');
        if (signInLimit.attempt(handle)) return show(429, 'Too many attempts. Wait five minutes and try again.');
        if (!await community.register(name, password))
          return show(409, 'That username is already in this library. Sign in or choose another.');
        const cookie = await community.authenticate(handle, password, request.headers.cookie);
        if (!cookie) return show(503, 'Account created. Sign in again to start a session.');
        signInLimit.accepted(handle);
        return send(303, '', { ...noStore, 'Set-Cookie': cookie, Location: '/account' });
      }
      if (route === '/account' || route === '/account/sign-out') {
        if (!community.enabled) return failure(404, 'Page not found', 'This site is serving the reader.');
        const drafts = localEdition && url.searchParams.get('view') === 'drafts';
        if (reading && route === '/account') {
          const person = await member();
          if (drafts && person && person.handle !== 'owner')
            return send(303, '', { ...noStore, Location: '/account/novels' });
          return send(200, signInPage(person, navigation, drafts), noStore);
        }
        if (!writing || !['/account', '/account/sign-out'].includes(route)) return allowRead();
        if (!sameOrigin && !(privateStudio && ownerWrite))
          return failure(403, 'Request refused', 'Sign in from this site.');
        if (route === '/account/sign-out')
          return send(303, '', { ...noStore, 'Set-Cookie': await community.endSession(request.headers.cookie), Location: drafts ? '/account?view=drafts' : '/account' });
        const form = await readFields(request, localEdition ? 4096 : 2048);
        const input = form?.getAll('handle').length === 1 ? form.get('handle') : '';
        const handle = localEdition ? input.trim().toLowerCase() : input;
        const key = form?.getAll('key').length === 1 ? form.get('key') : '';
        const retryAfter = signInLimit.attempt(memberHandle.test(handle) ? handle : '');
        if (retryAfter) return failure(429, 'Try again later', 'Too many sign-in attempts. Wait before trying again.',
          { 'Retry-After': String(retryAfter) });
        const cookie = handle === 'owner' && !ownerHost ? null :
          await community.authenticate(handle, key, request.headers.cookie);
        if (!cookie) return failure(401, 'Sign-in failed', localEdition ? 'Check the username and password or access key. Open My library → Invite reader to reset access.' : 'Check the handle and access key.');
        signInLimit.accepted(handle);
        return send(303, '', { ...noStore, 'Set-Cookie': cookie,
          Location: drafts && handle !== 'owner' ? '/account/novels' : '/account' });
      }
      if (appOnly && route === '/sitemap.xml')
        return failure(404, 'Page not found', 'This Booksite is set up for the app.');
      if (inviteOnly && route !== '/install' && !await member()) {
        if (reading) return send(303, '', { Location: '/account' });
        return failure(401, 'Sign in to Booksite', 'Use your invited account to continue.');
      }

      const profileRoute = /^\/(?:profile|people\/([^/]+))(?:\/posts\/([^/]+)(\/image\.webp|\/clip\.webm)?)?$/.exec(route);
      if (profileRoute) {
        const [, handle, id, image] = profileRoute;
        const person = handle && community.enabled && handle !== 'owner' ? await community.member(handle) : null;
        if (handle && !person) return failure(404, 'Profile not found', 'The account could not be found.');
        const active = person ? memberProfile(person.handle) : profile;
        if (!id) {
          if (!reading) return allowRead();
          const before = url.searchParams.get('before');
          const selected = url.searchParams.get('view');
          const view = ['photos', 'shorts', 'text'].includes(selected) ? selected : '';
          const posts = await active.list({ before: postId.test(before) ? before : null, photosOnly: view === 'photos', view });
          return send(200, profilePage(await active.bio(), posts, navigation, person,
            await publishedNovels(person?.handle ?? 'owner'), view), noStore);
        }
        const post = await active.get(id);
        if (!post?.published || (image && !post.media))
          return failure(404, 'Post not found', 'The profile lists published posts.');
        if (image === '/clip.webm') {
          if (!post.short) return send(404, '', noStore);
          if (!reading) return allowRead();
          const data = await active.clip(id);
          const headers = { ...noStore, 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes' };
          const range = request.headers.range;
          if (!range) return send(200, data, { ...headers, 'Content-Length': data.length });
          const match = /^bytes=(\d*)-(\d*)$/.exec(range);
          const start = match?.[1] ? Number(match[1]) : Math.max(0, data.length - Number(match?.[2]));
          const end = match?.[1] && match[2] ? Math.min(data.length - 1, Number(match[2])) : data.length - 1;
          if (!match || !Number.isSafeInteger(start) || start > end)
            return send(416, '', { ...headers, 'Content-Range': 'bytes */' + data.length });
          return send(206, data.subarray(start, end + 1), { ...headers, 'Content-Length': end - start + 1,
            'Content-Range': 'bytes ' + start + '-' + end + '/' + data.length });
        }
        if (image) return reading ? send(200, Buffer.from(post.media.bytes, 'base64'),
          { ...noStore, 'Content-Type': 'image/webp' }) : allowRead();
        const related = reading && post.novelPath
          ? (await postWorks(person?.handle ?? 'owner')).find(work => work.path === post.novelPath) : null;
        return await discuss(navigation, scoped => profilePost(post, scoped, person, related), person?.handle);
      }
      if (route === '/install') return reading ? send(200, installApp(navigation), noStore) : allowRead();
      if (route === '/novels') return reading ? send(200, novelShelf(await publishedNovels(), navigation), noStore) : allowRead();
      // Keep downloads behind the same account, visibility and publication checks as reading.
      const download = async (active, novel) => {
        const chapters = [];
        let bytes = 0;
        const complete = await active.snapshotEdition(({ published }) => {
          if (!published) return;
          const { slug, number, title, body } = published;
          const chapter = { slug, number, title, body };
          bytes += Buffer.byteLength(JSON.stringify(chapter));
          if (bytes > maxDraftExportBytes || chapters.length >= 2000) return false;
          chapters.push(chapter);
        });
        if (!complete) return failure(413, 'Book too large', 'Read this title online.');
        if (!chapters.length) return failure(404, 'No published text', 'Check the novel shelf.');
        const data = JSON.stringify({ format: 'heaven-booksite/1', title: novel?.title ?? title,
          author: novel?.authorName ?? 'YouHui WuGui', chapters: ordered(chapters) });
        if (Buffer.byteLength(data) > maxDraftExportBytes) return failure(413, 'Book too large', 'Read this title online.');
        return send(200, data, { ...noStore, 'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'attachment; filename="' + (novel?.slug ?? 'chapters') + '.booksite"' });
      };
      const novelRoute = /^\/novels\/([^/]+)(?:\/read\/([^/]+))?$/.exec(route);
      if (novelRoute) {
        const novel = await novels.read(novelRoute[1]);
        if (novel && await novelVisible(novel)) {
          const active = novels.chapters(novel);
          const chapters = await publishedChapters(active);
          const scopedNavigation = { ...navigation, novel };
          if (!novelRoute[2] && chapters.length) {
            if (!reading) return allowRead();
            if (url.searchParams.get('download') === 'booksite') return await download(active, novel);
            const cover = novel.coverPostId ? await publishedPhoto(profileFor(novel.owner), novel.coverPostId) : null;
            return send(200, index(chapters, scopedNavigation, cover), noStore);
          }
          const position = chapters.findIndex(chapter => chapter.slug === novelRoute[2]);
          const chapter = position === -1 ? null : (await active.read(novelRoute[2]))?.published;
          if (chapter) return await discuss(scopedNavigation, scoped => reader(chapter, chapters[position - 1], chapters[position + 1], scoped),
            novel.owner);
        }
        return failure(404, 'Page not found', 'The novel shelf lists published works.');
      }
      if (route !== '/' && route !== '/chapters' && !route.startsWith('/read/') &&
          !(publicOrigin && route === '/sitemap.xml'))
        return failure(404, 'Page not found', 'The chapter index lists all published chapters.');
      const chapters = await publishedChapters(library);
      if (!reading && !route.startsWith('/read/')) return allowRead();
      if (route === '/sitemap.xml')
        return send(200, sitemap(chapters, publicOrigin, await publishedNovels()), { ...noStore, 'Content-Type': 'application/xml; charset=utf-8' });
      if (route === '/') {
        const coverArtwork = await publishedPhoto(profile, await profile.frontCover());
        return send(200, home(chapters, { ...navigation, coverArtwork }), noStore);
      }
      if (route === '/chapters' && url.searchParams.get('download') === 'booksite') return await download(library);
      if (route === '/chapters') return send(200, index(chapters, navigation), noStore);
      const slug = route.slice(6);
      const position = chapters.findIndex(chapter => chapter.slug === slug);
      const chapter = position === -1 ? null : (await library.read(slug))?.published;
      if (!chapter) return failure(404, 'Chapter not found', 'The chapter index lists all published chapters.');
      return await discuss(navigation, scoped => reader(chapter, chapters[position - 1], chapters[position + 1], scoped));
    } catch {
      if (!response.headersSent && !response.destroyed)
        failure(500, 'The page could not be loaded', 'Try again in a moment.');
    }
  }
  const site = createServer(serve);
  // Only the device-authenticated desktop handler can request this private destination.
  if (localEdition) site.localDrafts = async catalog => {
    const drafts = [];
    const consider = async (source, editor, book) => {
      for (const { draft, published, hasUnpublishedChanges, localDraftSavedAt: saved } of await source.list()) {
        // Imports and older libraries have no local save time. Never infer one from file dates.
        if (validSlug(draft.slug) && (saved > 0 || !published || hasUnpublishedChanges)) {
          drafts.push({ saved: saved > 0 ? saved : 0, book, number: draft.number, title: draft.title,
            href: editor + '?chapter=' + draft.slug });
        }
      }
    };
    await consider(library, '/studio', title);
    for (const novel of catalog ?? await novels.list()) {
      if (!novel.owner) await consider(novels.chapters(novel), '/studio/novels/' + novel.slug, novel.title);
    }
    return drafts.sort((a, b) => b.saved - a.saved || (a.href < b.href ? -1 : a.href > b.href ? 1 : 0));
  };
  // The desktop shelf uses the reader's publication and member visibility checks.
  if (localEdition) site.localShelf = async () => {
    const catalog = await novels.list();
    const books = (await publishedNovels(undefined, catalog)).map(({ novel, chapters }) => ({
      title: novel.title, author: novel.authorName, slug: novel.slug, chapters: chapters.map(ch => ch.slug)
    }));
    const primary = await publishedChapters(library);
    if (primary.length) books.unshift({ title, chapters: primary.map(ch => ch.slug) });
    const drafts = await site.localDrafts(catalog);
    return { books, hasDraft: drafts.length > 0, canResume: drafts[0]?.saved > 0 };
  };
  // Keep a single app state while making the public socket unavailable to older images.
  if (directIngress) site.directListener = createServer((request, response) => serve(request, response, true));
  return site;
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
    origin, ownerToken: await readOwnerToken(), sourceSha, accessMode: process.env.BOOKSITE_ACCESS_MODE,
    ownerOrigin: process.env.BOOKSITE_OWNER_ORIGIN || undefined,
    directIngress: process.env.BOOKSITE_DIRECT_INGRESS === 'true',
    googleDrive: { clientId: process.env.BOOKSITE_GOOGLE_CLIENT_ID, clientSecret: process.env.BOOKSITE_GOOGLE_CLIENT_SECRET },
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
  site.directListener?.listen(4174, host, () => console.log('Booksite direct ingress backend listening on port 4174'));
}
