import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createBooksite } from '../server.mjs';

const revision = process.argv[2];
assert.match(revision ?? '', /^[a-f0-9]{40}$/);
const exec = promisify(execFile);
const directory = await mkdtemp(join(tmpdir(), 'booksite-https-smoke-'));
const backend = createHttpServer();
let proxy;
try {
  const keyPath = join(directory, 'key.pem');
  const certPath = join(directory, 'cert.pem');
  await exec(process.env.BOOKSITE_SMOKE_OPENSSL || 'openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', keyPath, '-out', certPath
  ], { timeout: 10000, windowsHide: true });
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
  await once(backend.listen(0, '127.0.0.1'), 'listening');
  proxy = createHttpsServer({ key, cert }, (request, response) => {
    const upstream = httpRequest({
      hostname: '127.0.0.1', port: backend.address().port, method: request.method,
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
  const slug = 'https-smoke-draft';
  const publicSlug = 'https-smoke-public';
  const chapters = join(directory, 'chapters');
  await mkdir(chapters, { mode: 0o700 });
  const site = createBooksite({ directory: chapters, origin, ownerToken, sourceSha: revision });
  backend.on('request', site.listeners('request')[0]);
  const save = (formOrigin, chapter, intent) => new Promise((resolve, reject) => {
    const body = new URLSearchParams({
      slug: chapter, number: '1', title: 'Synthetic HTTPS chapter', body: 'Synthetic verification.',
      revision: '', intent
    }).toString();
    const request = httpsRequest(origin + '/studio', {
      ca: cert, method: 'POST', headers: {
        origin: formOrigin, authorization: 'Basic ' + Buffer.from('owner:' + ownerToken).toString('base64'),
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
  console.log('Booksite HTTPS deployment check passed through a loopback reverse proxy.');
} finally {
  for (const server of [proxy, backend]) {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
  }
  await rm(directory, { recursive: true, force: true, maxRetries: 3 });
}
