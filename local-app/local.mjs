import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, writeFile, link, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { desktopDrive, InvalidDesktopClient } from './drive.mjs';
import { encodeShort } from './video.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { createBooksite } from '../server.mjs';
import { layout, index, reader, ordered } from '../view.mjs';
import { validSlug } from '../store.mjs';

const max = 8 * 1024 * 1024;
const safe = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const shelfSearch = (kind, label, placeholder) =>
  '<div class="index-search" data-shelf-search="' + kind + '" hidden>' +
  '<label for="shelf-search">' + label + ' · Ctrl+F</label>' +
  '<input id="shelf-search" type="search" autocomplete="off" aria-keyshortcuts="Control+f Meta+f" ' +
  'placeholder="' + placeholder + '" title="Enter opens the first result. Escape clears.">' +
  '<div role="status"></div></div>';
const digest = data => createHash('sha256').update(data).digest('hex');
const validText = (s, limit) => typeof s === 'string' && s.trim() && s.length <= limit;

// Parse only the reader format. Never interpret paths, markup, URLs, scripts or account data.
export function parseBook(data) {
  if (data.length > max) throw Error('Size');
  const book = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  if (book?.format !== 'heaven-booksite/1' || !validText(book.title, 500) || !validText(book.author, 500) ||
      !Array.isArray(book.chapters) || !book.chapters.length || book.chapters.length > 2000) throw Error('Format');
  const seen = new Set();
  const chapters = book.chapters.map(({ slug, number, title, body }) => {
    if (!validSlug(slug) || seen.has(slug) || !Number.isInteger(number) || number < 0 || number > 10000 ||
        !validText(title, 500) || !validText(body, 180000)) throw Error('Chapter');
    seen.add(slug);
    return { slug, number, title, body };
  });
  return { format: book.format, title: book.title, author: book.author, chapters: ordered(chapters) };
}

export async function startLocal(root, key, port = 0, { ffmpeg, fetchImpl } = {}) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw Error('Session');
  const shelf = join(root, 'Downloads');
  // Downloads are independent of the author's Library. Retry access on each
  // shelf request so restoring the folder never requires restarting Studio.
  const shelfUnavailable = error => ['ENOENT', 'ENOTDIR', 'EEXIST', 'EACCES', 'EPERM',
    'EBUSY', 'EIO', 'ENOSPC', 'EROFS'].includes(error.code);
  try { await mkdir(shelf, { recursive: true }); }
  catch (error) { if (!shelfUnavailable(error)) throw error; }
  await mkdir(join(root, 'Library'), { recursive: true, mode: 0o700 });
  const server = createServer();
  const token = randomBytes(32).toString('base64url');
  await once(server.listen(port, '127.0.0.1'), 'listening');
  const host = '127.0.0.1:' + server.address().port;
  const origin = 'http://' + host;
  const drive = desktopDrive(fetchImpl);
  server.on('close', () => drive.disconnect());
  const app = createBooksite({ directory: join(root, 'Library'), origin, ownerToken: token,
    googleDrive: { deviceDrive: drive, fetchImpl }, encodeVideo: ffmpeg ? file => encodeShort(file, ffmpeg) : undefined,
    allowLoopbackPreview: true, localEdition: true });
  const serve = app.listeners('request')[0];
  // Keep the content digest as the public identity, including in bookmarks.
  // Recovery adds a verified sibling and never replaces the damaged bytes.
  const copies = async () => {
    const groups = new Map();
    for (const name of (await readdir(shelf)).sort()) {
      const match = /^([a-f0-9]{64})(?:\.repair-[1-9][0-9]*)?\.booksite$/.exec(name);
      if (!match) continue;
      if (!groups.has(match[1])) groups.set(match[1], []);
      groups.get(match[1]).push(name);
    }
    return groups;
  };
  const verified = async (id, names, result = {}) => {
    for (const name of names) {
      const path = join(shelf, name);
      try {
        const info = await lstat(path);
        if (!info.isFile() || info.size > max) continue;
        const bytes = await readFile(path);
        if (digest(bytes) === id) return { ...result, book: parseBook(bytes), repair: name !== id + '.booksite' };
      } catch (error) {
        if (['EBUSY', 'EACCES', 'EPERM'].includes(error.code)) result.unavailable = true;
        else if (error.code !== 'ENOENT') throw error;
      }
    }
    return result;
  };
  const load = async id => {
    // Ordinary chapter changes should not enumerate the whole shelf.
    const primary = id + '.booksite';
    const original = await verified(id, [primary]);
    if (original.book) return original;
    const names = (await copies()).get(id) ?? [];
    return verified(id, names.filter(name => name !== primary), original);
  };
  const storeDownload = async (id, temp) => {
    const names = (await copies()).get(id) ?? [];
    const existing = await verified(id, names);
    if (existing.book) return;
    // A busy copy is not evidence of corruption. Retry before allocating another file.
    if (existing.unavailable) throw Error('Copy unavailable');
    const used = new Set(names);
    let name = id + '.booksite';
    for (let n = 1; used.has(name); n++) name = id + '.repair-' + n + '.booksite';
    try {
      await link(temp, join(shelf, name));
    } catch (error) {
      // Two imports can choose the same free slot. Only accept an exact winner.
      if (error.code !== 'EEXIST') throw error;
    }
    if (!(await load(id)).book) throw Error('Integrity');
  };
  server.on('request', async (req, res) => {
    const send = (status, html = '', extra = {}) => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        'Referrer-Policy': 'same-origin', ...extra });
      res.end(html);
    };
    if (req.headers.host !== host || req.headers['x-booksite-device'] !== key ||
        !req.url.startsWith('/') || req.url.startsWith('//') ||
        (req.headers.origin && req.headers.origin !== origin) ||
        (req.method === 'POST' && req.headers.origin !== origin)) return send(403);
    try {
      const url = new URL(req.url, origin);
      if (url.origin !== origin) return send(403);
      const route = url.pathname;
      const links = { accounts: true };
      if (route === '/local/drive') {
        const page = content => layout('Google Drive', '<section class="studio"><h1>Google Drive</h1>' +
          content + '<p><a href="/studio/novels?view=bulk-sources">Open document importer</a></p></section>', links, true);
        if (drive.accessToken()) return send(303, '', { Location: '/studio/novels?view=bulk-sources' });
        if (req.method === 'GET') return send(200, page(
          '<p>Connect your Google account to browse and import documents. Google grants read and download access to all Drive files. Booksite keeps access in memory until disconnect, expiry or closing the app.</p>' +
          '<details><summary>Desktop client setup</summary><p>In Google Cloud (console.cloud.google.com/auth/clients), enable Drive and Docs APIs. Configure your consent screen and create a Desktop app OAuth client. Download its JSON to this PC. Do not paste passwords or keys into Booksite.</p></details>' +
          '<form method="post" enctype="multipart/form-data" action="/local/drive"><label>Google Desktop client JSON<input type="file" name="client" required accept=".json"></label><button class="button primary">Connect Google Drive</button></form>'));
        if (req.method !== 'POST') return send(405);
        const type = req.headers['content-type'];
        if (!type?.startsWith('multipart/form-data;')) return send(415);
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 65536) return send(413);
          chunks.push(chunk);
        }
        const invalidClient = () => send(400, page('<p role="alert"><strong>ERROR</strong> Choose a Google Desktop client JSON file. Web application credentials are for the hosted site.</p><a href="/local/drive">Try again</a>'));
        let form;
        try {
          form = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': type } }).formData();
        } catch { return invalidClient(); }
        const client = form.get('client');
        if (!(client instanceof File) || client.size > 32768 || form.getAll('client').length !== 1) return invalidClient();
        try {
          const link = await drive.start(await client.text());
          return send(200, page('<h2>Sign in with Google</h2><p>Copy this private link into your regular browser. Finish Google sign-in, then open the importer below. This single-use link expires in 10 minutes.</p>' +
            '<label>Google sign-in link<textarea readonly rows="4">' + safe(link) + '</textarea></label><p>Click inside the link, press Ctrl+A then Ctrl+C. In your browser press Ctrl+L, Ctrl+V then Enter.</p>'));
        } catch (error) {
          if (error instanceof InvalidDesktopClient) return invalidClient();
          // The Windows host logs local 5xx responses without the OAuth payload.
          return send(503, page('<p role="alert"><strong>ERROR</strong> Booksite could not start local Drive sign-in. No new link was issued. Return to Drive and retry. If this continues, restart Booksite and check local connection permissions.</p><a href="/local/drive">Try again</a>'));
        }
      }
      if (route === '/local/import' && req.method === 'POST') {
        if (req.headers['content-type'] !== 'application/octet-stream') return send(415);
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > max) return send(413);
          chunks.push(chunk);
        }
        let data;
        try { data = JSON.stringify(parseBook(Buffer.concat(chunks))); }
        catch { return send(400); }
        if (Buffer.byteLength(data) > max) return send(413);
        const id = digest(data);
        const temp = join(shelf, randomBytes(16).toString('hex') + '.tmp');
        await writeFile(temp, data, { flag: 'wx', flush: true, mode: 0o600 });
        try {
          await storeDownload(id, temp);
        } finally { await unlink(temp); }
        return send(200, id);
      }
      if (route === '/local/continue-writing' || route === '/local/drafts') {
        if (req.method !== 'GET') return send(405);
        const drafts = await app.localDrafts();
        if (route === '/local/continue-writing') {
          return send(303, '', { Location: drafts[0]?.saved ? drafts[0].href : drafts.length ? '/local/drafts' : '/studio/novels' });
        }
        const heading = drafts[0]?.saved ? 'Recent drafts' : 'Drafts';
        const group = items => '<ul class="novel-shelf">' + items.map(draft =>
          '<li><a href="' + safe(draft.href) + '"><strong>' + safe(draft.title || 'Untitled') + '</strong>' +
          '<div class="shelf-meta">' + safe(draft.book) + ' · Chapter ' + safe(String(draft.number)) +
          '</div></a></li>').join('') + '</ul>';
        const split = drafts.findIndex(draft => !draft.saved);
        const rows = split > 0
          ? group(drafts.slice(0, split)) + '<h2>Other drafts</h2>' + group(drafts.slice(split))
          : group(drafts);
        return send(200, layout(heading, '<section class="catalog local-shelf">' +
          '<a href="/local">My library</a><h1>' + heading + '</h1>' +
          (drafts.length ? shelfSearch('drafts', 'Find a draft', 'Chapter or novel') + rows : '<a href="/studio/novels">Write</a>') +
          '</section>', links, true));
      }
      if (route === '/local' && req.method === 'GET') {
        const { books: local, hasDraft, canResume } = await app.localShelf();
        const downloads = [];
        let groups;
        try { groups = await copies(); }
        catch (error) { if (!shelfUnavailable(error)) throw error; }
        for (const [id, names] of groups ?? []) {
          try {
            const { book, unavailable, repair } = await verified(id, names);
            if (!book) {
              downloads.push({ damaged: id.slice(0, 8), unavailable });
              continue;
            }
            downloads.push({ title: book.title, author: book.author, slug: '~' + id, repair,
              chapters: book.chapters.map(ch => ch.slug) });
          } catch { downloads.push({ damaged: id.slice(0, 8) }); }
        }
        const available = [...local, ...downloads].filter(book => !book.damaged);
        const resume = available.flatMap(book =>
          book.chapters.map(slug => book.slug ? book.slug + '/' + slug : slug));
        const editions = new Map();
        const identity = book => JSON.stringify([book.title, book.author]);
        for (const book of downloads) editions.set(identity(book), (editions.get(identity(book)) ?? 0) + 1);
        const shelfList = (label, books) => !books.length ? '' :
          '<h2>' + label + '</h2><ul class="novel-shelf">' + books.map(book => {
            if (book.unavailable) return '<li role="alert"><strong>ERROR</strong> Copy unavailable · ' + book.damaged + ' · Close other apps using the file and check folder access.</li>';
            if (book.damaged) return '<li role="alert"><strong>ERROR</strong> Damaged copy · ' + book.damaged + ' · Open the same edition again to repair it.</li>';
            const href = book.slug ? '/novels/' + book.slug : '/chapters';
            const version = (book.slug?.startsWith('~') && editions.get(identity(book)) > 1
              ? ' · ' + book.slug.slice(1, 9) : '') + (book.repair ? ' · Verified repair' : '');
            return '<li><a href="' + href + '"><strong>' + safe(book.title) + '</strong></a>' +
              '<div class="shelf-meta">' + (book.author ? safe(book.author) + ' · ' : '') +
              book.chapters.length + (book.chapters.length === 1 ? ' chapter' : ' chapters') + version + '</div></li>';
          }).join('') + '</ul>';
        return send(groups ? 200 : 503, layout('My library', '<section class="catalog local-shelf"><h1>My library</h1>' +
          '<p class="actions">' + (resume.length ? '<a class="button primary" data-resume="' +
            resume.join(' ') + '" hidden>Continue reading</a>' : '') +
          (canResume ? '<a class="button primary" href="/local/continue-writing">Continue writing</a>' : '') +
          (hasDraft ? '<a href="/local/drafts">' + (canResume ? 'Recent drafts' : 'Drafts') + '</a>' : '') +
          '<a href="/account?view=drafts">Account drafts</a>' +
          '<a class="button" href="/studio/novels">Write</a><a href="/studio/novels?view=import-manuscript">Import</a>' +
          '<a href="/studio">Chapters</a><a href="/studio/profile">New post</a><a href="/profile">My profile</a></p>' +
          (groups ? '' : '<p role="alert"><strong>ERROR</strong> Downloads unavailable. ' +
            'Restore the Downloads folder or check access. Writing is still available. ' +
            '<a href="/local">Try again</a></p>') +
          (available.length ? shelfSearch('books', 'Find a book', 'Title or author') : '') +
          shelfList('Published on this device', local) + shelfList('Downloads', downloads) +
          '<form class="actions" action="/studio/local-owner" method="post"><button class="button">Comment as owner</button>' +
          '<a href="/studio/accounts">Invite reader</a></form></section>', links, true));
      }
      const match = /^\/novels\/~([a-f0-9]{64})(?:\/read\/([a-z0-9-]+))?$/.exec(route);
      if (match) {
        if (req.method !== 'GET') return send(405);
        const { book, unavailable } = await load(match[1]);
        if (!book) {
          const advice = unavailable
            ? 'Close other apps using this file and check folder access.'
            : 'No intact copy was found. Open the same edition again to repair it.';
          return send(unavailable ? 503 : 500, layout('Offline copy unavailable',
            '<section class="catalog"><h1>Offline copy unavailable</h1><p role="alert"><strong>ERROR</strong> ' +
            advice + '</p><div class="actions"><a class="button" href="' + route +
            '">Try again</a><a href="/local">My library</a></div></section>', links));
        }
        links.novel = { title: book.title, authorName: book.author, slug: '~' + match[1], offline: true,
          synopsis: 'Offline copy · ' + match[1].slice(0, 8) };
        const chapters = book.chapters;
        if (!match[2]) return send(200, index(chapters, links));
        const i = chapters.findIndex(ch => ch.slug === match[2]);
        return i < 0 ? send(404) : send(200, reader(chapters[i], chapters[i - 1], chapters[i + 1], links));
      }
      delete req.headers['x-booksite-device'];
      req.headers.authorization = 'Basic ' + Buffer.from('owner:' + token).toString('base64');
      await serve(req, res);
    } catch {
      if (!res.headersSent) send(500, 'Local file unavailable. Check the library folder and available space.');
      else res.destroy();
    }
  });
  return { server, origin };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const key = randomBytes(32).toString('hex');
  const ffmpeg = fileURLToPath(new URL('../ffmpeg.exe', import.meta.url));
  const isolated = ['--self-test', '--recovery'].includes(process.argv[3]);
  const { server } = await startLocal(process.argv[2], key, isolated ? 0 : 41873, { ffmpeg });
  process.stdin.resume();
  process.stdin.once('end', () => server.close(() => process.exit(0)));
  process.stdout.write(key + '\n');
  if (isolated) process.stdout.write(server.address().port + '\n');
}
