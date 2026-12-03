import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLibrary, validSlug } from './store.mjs';
import { home, index, layout, ordered, reader, studio } from './view.mjs';

const maxBodyBytes = 2 * 1024 * 1024;
const assets = new Map([
  ['/site.css', [new URL('./site.css', import.meta.url), 'text/css; charset=utf-8']],
  ['/site.js', [new URL('./site.js', import.meta.url), 'text/javascript; charset=utf-8']]
]);
const digest = text => createHash('sha256').update(text).digest();
const fixedHeaders = {
  'Content-Security-Policy': "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
};

function urlLink(value) {
  if (!value) return null;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) throw Error('Links must use HTTPS.');
  return url.href;
}

async function readForm(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') return null;
  if (Number(request.headers['content-length']) > maxBodyBytes) return null;
  const chunks = [];
  let count = 0;
  for await (const chunk of request) {
    count += chunk.length;
    if (count > maxBodyBytes) return null;
    chunks.push(chunk);
  }
  const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  for (const key of ['number', 'slug', 'title', 'body', 'revision', 'intent']) {
    if (form.getAll(key).length !== 1) return null;
  }
  const slug = form.get('slug');
  const number = form.get('number');
  const title = form.get('title').trim();
  const body = form.get('body').replaceAll('\r\n', '\n').trim();
  const intent = form.get('intent');
  const revision = form.get('revision');
  if (!validSlug(slug) || !/^\d{1,5}$/.test(number) || Number(number) > 10000 ||
      !title || title.length > 160 || !body || body.length > 180000 ||
      !['draft', 'publish'].includes(intent) || (revision && !/^[a-f0-9-]{36}$/.test(revision))) return null;
  return { chapter: { slug, number: Number(number), title, body }, publish: intent === 'publish', revision };
}

export function createBooksite({ directory, origin, ownerToken, links = {}, sourceSha = null }) {
  const library = createLibrary(directory);
  const navigation = { author: urlLink(links.author), patreon: urlLink(links.patreon) };
  if (ownerToken && !/^[a-zA-Z0-9_-]{32,128}$/.test(ownerToken))
    throw Error('The owner token must contain 32–128 URL-safe characters.');
  const expected = ownerToken ? digest('owner:' + ownerToken) : null;
  const originUrl = origin ? new URL(origin) : null;
  if (ownerToken && (!originUrl || (originUrl.protocol !== 'https:' &&
      !(originUrl.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(originUrl.hostname)))))
    throw Error('The studio requires an HTTPS origin or loopback preview.');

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
        await library.ready();
        return send(200, 'ok\n', { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      }
      if (route === '/version.json' && reading && /^[a-f0-9]{40}$/.test(sourceSha || ''))
        return send(200, JSON.stringify({ repository: 'fengie/heaven_booksite', sha: sourceSha }) + '\n',
          { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      if (assets.has(route) && reading) {
        const [file, type] = assets.get(route);
        return send(200, await readFile(file), { 'Content-Type': type, 'Cache-Control': 'public, max-age=600' });
      }

      if (route === '/studio') {
        if (!expected) return failure(503, 'Author studio', 'Chapter publishing is unavailable on this instance.');
        const authorization = request.headers.authorization;
        const credential = authorization?.startsWith('Basic ') && authorization.length < 512
          ? Buffer.from(authorization.slice(6), 'base64').toString('utf8') : '';
        if (!timingSafeEqual(digest(credential), expected))
          return failure(401, 'Author studio', 'Sign in with the owner credentials.',
            { 'WWW-Authenticate': 'Basic realm="Shattered Dao Heart studio", charset="UTF-8"' });
        if (request.method === 'POST') {
          if (request.headers.origin !== originUrl.origin)
            return failure(403, 'Request refused', 'Open the chapter editor from the main site before submitting.');
          const input = await readForm(request);
          if (!input) return failure(400, 'Check the chapter fields', 'Use a unique chapter slug, a title, and a text file within the upload limit.');
          const saved = await library.save(input.chapter.slug, input.chapter, input.publish, input.revision);
          if (!saved) return failure(409, 'Chapter changed', 'Open the latest saved chapter before applying these edits.');
          return send(303, '', { 'Location': '/studio?chapter=' + input.chapter.slug + '&status=' +
            (input.publish ? 'published' : 'draft'), 'Cache-Control': 'no-store' });
        }
        if (!reading) return failure(405, 'Method unavailable', 'Use the chapter editor to submit changes.', { Allow: 'GET, HEAD, POST' });
        const slug = url.searchParams.get('chapter');
        const selected = slug ? await library.read(slug) : null;
        if (slug && !selected) return failure(404, 'Chapter not found', 'Choose a saved chapter in the studio.');
        const status = url.searchParams.get('status');
        const message = status === 'published' ? 'Chapter published.' : status === 'draft' ? 'Draft saved.' : '';
        const records = (await library.list()).sort((a, b) => a.draft.number - b.draft.number);
        return send(200, studio(records, selected, navigation, message), { 'Cache-Control': 'no-store' });
      }

      if (!reading) return failure(405, 'Method unavailable', 'Open the chapter index to read.', { Allow: 'GET, HEAD' });
      if (route !== '/' && route !== '/chapters' && !route.startsWith('/read/'))
        return failure(404, 'Page not found', 'The chapter index lists all published chapters.');
      const chapters = ordered((await library.list()).map(record => record.published).filter(Boolean));
      if (route === '/') return send(200, home(chapters, navigation));
      if (route === '/chapters') return send(200, index(chapters, navigation));
      const slug = route.slice(6);
      const position = chapters.findIndex(chapter => chapter.slug === slug);
      if (position === -1) return failure(404, 'Chapter not found', 'The chapter index lists all published chapters.');
      return send(200, reader(chapters[position], chapters[position - 1], chapters[position + 1], navigation));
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
  createBooksite({
    directory: resolve(process.env.BOOKSITE_DATA_DIR || '.book-data'),
    origin, ownerToken: process.env.BOOKSITE_OWNER_TOKEN, sourceSha: process.env.BOOKSITE_SOURCE_SHA,
    links: { author: process.env.BOOKSITE_AUTHOR_URL || 'https://linktr.ee/YouHuiWuGui',
      patreon: process.env.BOOKSITE_PATREON_URL }
  }).listen(port, host, () => console.log(`Booksite listening on ${host}:${port}`));
}
