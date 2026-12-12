import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile, link, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { desktopDrive } from './drive.mjs';
import { encodeShort } from './video.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { createBooksite } from '../server.mjs';
import { layout, index, reader, ordered } from '../view.mjs';
import { validSlug } from '../store.mjs';

const max = 8 * 1024 * 1024;
const safe = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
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
  await mkdir(shelf, { recursive: true });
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
  const load = async id => {
    const bytes = await readFile(join(shelf, id + '.booksite'));
    if (digest(bytes) !== id) throw Error('Integrity');
    return parseBook(bytes);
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
        try {
          const form = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': type } }).formData();
          const client = form.get('client');
          if (!(client instanceof File) || client.size > 32768 || form.getAll('client').length !== 1) throw Error();
          const link = await drive.start(await client.text());
          return send(200, page('<h2>Sign in with Google</h2><p>Copy this private link into your regular browser. Finish Google sign-in, then open the importer below. This single-use link expires in 10 minutes.</p>' +
            '<label>Google sign-in link<textarea readonly rows="4">' + safe(link) + '</textarea></label><p>Click inside the link, press Ctrl+A then Ctrl+C. In your browser press Ctrl+L, Ctrl+V then Enter.</p>'));
        } catch {
          return send(400, page('<p>Choose a Google Desktop client JSON file. Web application credentials are for the hosted site.</p><a href="/local/drive">Try again</a>'));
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
          await link(temp, join(shelf, id + '.booksite'));
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          await load(id);
        } finally { await unlink(temp); }
        return send(200, id);
      }
      if (route === '/local' && req.method === 'GET') {
        const rows = [];
        for (const name of await readdir(shelf)) {
          if (!/^[a-f0-9]{64}\.booksite$/.test(name)) continue;
          const id = name.slice(0, 64);
          try {
            const book = await load(id);
            rows.push('<li><a href="/novels/~' + id + '">' + safe(book.title) + '</a> · ' + safe(book.author) +
              ' · ' + book.chapters.length + ' chapters · ' + id.slice(0, 8) + '</li>');
          } catch { rows.push('<li>Damaged copy · ' + id.slice(0, 8) + ' · Download again from the original source.</li>'); }
        }
        return send(200, layout('On this device', '<section class="catalog"><p class="edition">Heaven Booksite · Local edition</p>' +
          '<h1>On this device</h1><p>Writing, posts and comments stay on this PC. Publish makes chapters visible only in this local reader.</p>' +
          '<p class="actions"><a class="button primary" href="/studio/novels">Write a novel</a><a href="/studio">Chapter studio</a>' +
          '<a href="/studio/profile">Post text, photos or shorts</a><a href="/profile">My profile</a><a href="/novels">Read local novels</a></p>' +
          '<form action="/studio/local-owner" method="post"><button class="button">Comment as owner</button> ' +
          '<a href="/studio/accounts">Invite a local reader</a></form><h2>Downloaded novels</h2>' +
          (rows.length ? '<ul>' + rows.join('') + '</ul>' : '<p>Choose Download novel on a chapter index, then Open book in the toolbar. Copies stay readable offline.</p>') +
          '<p><a href="/studio/novels?view=import-manuscript">Import your own manuscript</a></p></section>', links, true));
      }
      const match = /^\/novels\/~([a-f0-9]{64})(?:\/read\/([a-z0-9-]+))?$/.exec(route);
      if (match) {
        if (req.method !== 'GET') return send(405);
        const book = await load(match[1]);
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
  const { server } = await startLocal(process.argv[2], key, 41873, { ffmpeg });
  process.stdin.resume();
  process.stdin.once('end', () => server.close(() => process.exit(0)));
  process.stdout.write(key + '\n');
}
