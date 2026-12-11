import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { observeBackendRevision } from './check-deployed-revision.mjs';

const [revision, mode, selectedImage, ...rest] = process.argv.slice(2);
assert.match(revision ?? '', /^[a-f0-9]{40}$/);
assert.ok((mode === undefined || mode === '--image') && rest.length === 0 &&
  (selectedImage === undefined || mode === '--image'),
  'Usage: node scripts/smoke-https.mjs REVISION [--image [IMAGE]]');
const releaseImage = `heaven-booksite:sha-${revision}`;
const verificationImage = new RegExp(`^heaven-booksite:verify-${revision}-[A-Za-z0-9]{8}$`);
assert.ok(selectedImage === undefined || selectedImage === releaseImage || verificationImage.test(selectedImage),
  'Use the release or temporary verification image for this Booksite revision.');
const image = selectedImage || releaseImage;
const exec = promisify(execFile);
const docker = async (args, env = process.env) =>
  (await exec('docker', args, { env, windowsHide: true, timeout: 30000 })).stdout.trim();
const directory = await mkdtemp(join(tmpdir(), 'booksite-https-smoke-'));
let backend;
let proxy;
let upstreamPort;
let volume;
let container;
try {
  const keyPath = join(directory, 'key.pem');
  const certPath = join(directory, 'cert.pem');
  await exec(process.env.BOOKSITE_SMOKE_OPENSSL || 'openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', keyPath, '-out', certPath
  ], { timeout: 10000, windowsHide: true });
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
  proxy = createHttpsServer({ key, cert }, (request, response) => {
    const upstream = httpRequest({
      hostname: '127.0.0.1', port: upstreamPort, method: request.method,
      path: request.url, headers: request.headers
    }, result => {
      response.writeHead(result.statusCode, result.headers);
      result.pipe(response);
    });
    upstream.on('error', () => { response.writeHead(502); response.end(); });
    request.pipe(upstream);
  });
  await once(proxy.listen(0, '127.0.0.1'), 'listening');
  const origin = 'https://127.0.0.1:' + proxy.address().port;
  const ownerToken = randomBytes(24).toString('base64url');
  const authorization = 'Basic ' + Buffer.from('owner:' + ownerToken).toString('base64');
  const slug = 'https-smoke-draft';
  const publicSlug = 'https-smoke-public';
  if (mode === '--image') {
    volume = await docker(['volume', 'create']);
    container = await docker(['run', '--detach', '--init', '--read-only', '--user', '0:0',
      '--volume', `${volume}:/data:nocopy`, '--publish', '127.0.0.1::4173',
      '--env', 'BOOKSITE_ORIGIN', '--env', 'BOOKSITE_OWNER_TOKEN', image], {
      ...process.env, BOOKSITE_ORIGIN: origin, BOOKSITE_OWNER_TOKEN: ownerToken
    });
    const address = await docker(['port', container, '4173/tcp']);
    assert.match(address, /^127\.0\.0\.1:[0-9]+$/);
    upstreamPort = Number(address.split(':')[1]);
    await exec('curl', ['--fail', '--silent', '--show-error', '--retry', '10', '--retry-delay', '1',
      '--retry-max-time', '15', '--retry-all-errors', '--max-time', '2', `http://${address}/healthz`],
    { timeout: 20000, windowsHide: true });
  } else {
    const { createBooksite } = await import('../server.mjs');
    const chapters = join(directory, 'chapters');
    await mkdir(chapters, { mode: 0o700 });
    backend = createBooksite({ directory: chapters, origin, ownerToken, sourceSha: revision });
    await once(backend.listen(0, '127.0.0.1'), 'listening');
    upstreamPort = backend.address().port;
  }
  assert.equal(await observeBackendRevision(String(upstreamPort)), revision);
  const save = (formOrigin, chapter, intent) => new Promise((resolve, reject) => {
    const body = new URLSearchParams({
      slug: chapter, number: '1', title: 'Synthetic HTTPS chapter', body: 'Synthetic verification.',
      illustration: 'yes', opening: chapter === slug ? 'register' : 'margin',
      revision: '', intent
    }).toString();
    const request = httpsRequest(origin + '/studio', {
      ca: cert, method: 'POST', headers: {
        origin: formOrigin, authorization,
        'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body)
      }
    }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    request.setTimeout(5000, () => request.destroy(new Error('HTTPS studio request timed out.')));
    request.on('error', reject);
    request.end(body);
  });
  assert.equal(await save('https://wrong-origin.example.test', slug, 'draft'), 403);
  assert.equal(await save(origin, slug, 'preview'), 200);
  assert.equal(await save(origin, slug, 'draft'), 303);
  assert.equal(await save(origin, publicSlug, 'publish'), 303);

  const checker = fileURLToPath(new URL('./check-deployed-revision.mjs', import.meta.url));
  const { stdout } = await exec(process.execPath, [checker, origin, revision, '--check-public', '--check-draft'], {
    timeout: 10000, windowsHide: true, env: {
      ...process.env, NODE_EXTRA_CA_CERTS: certPath, NODE_TLS_REJECT_UNAUTHORIZED: '1',
      BOOKSITE_ORIGIN: origin, BOOKSITE_PROBE_DRAFT: slug, BOOKSITE_PROBE_PUBLIC: publicSlug,
      BOOKSITE_OWNER_TOKEN: ownerToken
    }
  });
  assert.deepEqual(JSON.parse(stdout), {
    origin, repository: 'fengie/heaven_booksite', revision,
    health: 'ok', anonymousStudio: 'denied', publicChapter: 'reachable', privateDraft: 'verified'
  });
  const readIllustration = (path, owner = false) => new Promise((resolve, reject) => {
    const request = httpsRequest(origin + path, {
      ca: cert, ...(owner ? { headers: { authorization } } : {})
    }, async response => {
      try {
        let body = '';
        response.setEncoding('utf8');
        for await (const chunk of response) {
          body += chunk;
          if (body.length > 16 * 1024) throw new Error('Synthetic illustration response exceeded 16 KiB.');
        }
        resolve({ status: response.statusCode, body });
      } catch (error) {
        reject(error);
      }
    });
    request.setTimeout(5000, () => request.destroy(new Error('HTTPS illustration request timed out.')));
    request.on('error', reject);
    request.end();
  });
  const draftPath = `/studio?chapter=${slug}&view=preview`;
  const [published, privatePreview, anonymousPreview] = await Promise.all([
    readIllustration('/read/' + publicSlug), readIllustration(draftPath, true), readIllustration(draftPath)
  ]);
  assert.equal(published.status, 200);
  assert.equal(privatePreview.status, 200);
  assert.equal(anonymousPreview.status, 401);
  const illustration = opening => `<figure class="chapter-illustration">\n<div class="chapter-art-well" aria-hidden="true"><span class="folio-mark" data-opening="${opening}"`;
  assert.ok(published.body.includes(illustration('margin')), 'Published chapter is missing its illustration frame.');
  assert.ok(privatePreview.body.includes(illustration('register')), 'Private preview is missing its illustration frame.');
  assert.doesNotMatch(anonymousPreview.body, /class="chapter-illustration"|Synthetic verification\./);
  console.log(`Booksite HTTPS deployment check passed for the ${mode === '--image' ? 'reloaded image' : 'source server'}.`);
} finally {
  for (const server of [proxy, backend]) {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
  }
  try {
    if (container) await docker(['rm', '--force', container]);
    if (volume) await docker(['volume', 'rm', volume]);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}
