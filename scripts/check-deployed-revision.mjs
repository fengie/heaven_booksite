import { pathToFileURL } from 'node:url';
import { validSlug } from '../store.mjs';

const repository = 'fengie/heaven_booksite';
const fullRevision = /^[a-f0-9]{40}$/;
const uncached = response => /(?:^|,)\s*no-store\s*(?:,|$)/i.test(response.headers.get('cache-control') ?? '');
const validOwnerAccess = (access, origin) => [origin.origin, origin.href].includes(access.origin) &&
  typeof access.ownerToken === 'string' && /^[a-zA-Z0-9_-]{32,128}$/.test(access.ownerToken);
const ownerAuthorization = access => 'Basic ' + Buffer.from('owner:' + access.ownerToken).toString('base64');

async function readSmallResponse(response) {
  let remaining = 1024;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let body = '';
  for await (const chunk of response.body) {
    remaining -= chunk.byteLength;
    if (remaining < 0) throw new Error('Deployment metadata exceeds 1024 bytes.');
    body += decoder.decode(chunk, { stream: true });
  }
  return body + decoder.decode();
}

export async function observeBackendRevision(port, fetchResponse = fetch) {
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)
    throw new Error('Set a valid Booksite loopback port.');
  const response = await fetchResponse(new URL(`http://127.0.0.1:${port}/version.json`), {
    redirect: 'error', signal: AbortSignal.timeout(5000)
  });
  if (response.status !== 200 || !uncached(response)) {
    await response.body?.cancel();
    throw new Error('The installed Booksite revision is unavailable.');
  }
  const version = JSON.parse(await readSmallResponse(response));
  if (version?.repository !== repository || typeof version.sha !== 'string' || !fullRevision.test(version.sha))
    throw new Error('The loopback backend did not report a Booksite source revision.');
  return version.sha;
}

export function httpsOrigin(address) {
  const origin = URL.parse(address);
  if (origin?.protocol === 'https:' && origin.href === origin.origin + '/') return origin;
  throw new Error('Enter the exact public HTTPS origin.');
}

export async function checkDeployedRevision(address, revision, fetchResponse = fetch, privateDraft, publicChapter,
  { backend = false, canonical = false, ownerStudio, inviteOnly = false, guestMode = false } = {}) {
  const origin = backend ? new URL(address) : httpsOrigin(address);
  if (backend) {
    if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(address) || origin.href !== origin.origin + '/')
      throw new Error('Enter the loopback HTTP backend as http://127.0.0.1:PORT.');
    if (privateDraft || publicChapter !== undefined) throw new Error('Chapter checks require HTTPS.');
    if (ownerStudio) throw new Error('The owner studio check requires HTTPS.');
    if (canonical) throw new Error('Canonical checks require HTTPS.');
  }
  if (!fullRevision.test(revision))
    throw new Error('Enter the full verified Booksite source revision.');
  if (!backend && process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('Enable TLS verification for the deployment check.');
  if (publicChapter !== undefined && (!validSlug(publicChapter) || publicChapter === privateDraft?.slug))
    throw new Error('The public check requires a valid published chapter slug distinct from the draft.');
  if (inviteOnly && publicChapter !== undefined)
    throw new Error('Invite-only Booksite does not expose public chapters.');
  if (privateDraft && (!validOwnerAccess(privateDraft, origin) || !validSlug(privateDraft.slug)))
    throw new Error('The draft check requires the configured HTTPS origin, a draft slug, and an owner token with TLS verification enabled.');
  if (ownerStudio && !validOwnerAccess(ownerStudio, origin))
    throw new Error('The owner studio check requires the configured HTTPS origin and an owner token.');

  async function request(path, status, method = 'GET', { authorization, label = path, headers } = {}) {
    const response = await fetchResponse(new URL(path, origin), {
      method, redirect: status === 303 ? 'manual' : 'error', signal: AbortSignal.timeout(5000),
      ...(authorization ? { headers: { authorization } } : headers ? { headers } : {})
    });
    if (response.status !== status || !uncached(response)) {
      await response.body?.cancel();
      throw new Error(`${label} did not return uncached HTTP ${status}.`);
    }
    return response;
  }

  const [health, version, studio] = await Promise.all([
    request('/healthz', 200).then(readSmallResponse),
    request('/version.json', 200).then(readSmallResponse),
    request('/studio', 401, 'HEAD')
  ]);
  if (health !== 'ok\n') throw new Error('Booksite storage health did not report ok.');
  const served = JSON.parse(version);
  if (served?.repository !== repository || served.sha !== revision)
    throw new Error('The deployed Booksite serves a different source revision.');
  if (!/^Basic\s+realm="Shattered Dao Heart studio"/i.test(studio.headers.get('www-authenticate') ?? ''))
    throw new Error('The deployed author studio did not return its owner challenge.');

  const report = { origin: origin.origin, repository, revision, health: 'ok', anonymousStudio: 'denied' };
  if (backend) report.scope = 'local-backend';
  async function requireSignIn(path) {
    const page = await request(path, 303, 'HEAD');
    if (page.headers.get('location') !== '/account' || !/\bno-store\b/i.test(page.headers.get('cache-control') ?? ''))
      throw new Error('Booksite did not require sign-in without caching the response.');
  }
  if (inviteOnly || guestMode) {
    if (inviteOnly) await requireSignIn('/');
    else await request('/', 200, 'HEAD');
    await request('/sitemap.xml', 404, 'HEAD');
    report[inviteOnly ? 'inviteOnly' : 'guestBrowsing'] = 'verified';
  }
  if (canonical && (inviteOnly || guestMode)) {
    // An unauthenticated sign-out verifies the exact origin without creating
    // a session, mutating any existing session, or using a sign-in attempt.
    const reply = await request('/account/sign-out', 303, 'POST', {
      headers: { Origin: origin.origin },
      label: 'Canonical Booksite session origin',
    });
    await reply.body?.cancel();
    report.canonicalOrigin = 'verified';
  } else if (canonical) {
    const robots = await request('/robots.txt', 200).then(readSmallResponse);
    const sitemap = robots.split(/\r?\n/).filter(line => /^\s*sitemap\s*:/i.test(line));
    if (sitemap.length !== 1 || sitemap[0] !== `Sitemap: ${new URL('/sitemap.xml', origin).href}`)
      throw new Error('The deployed Booksite advertises a different sitemap origin.');
    report.canonicalOrigin = 'verified';
  }
  if (publicChapter !== undefined) {
    const page = await request('/read/' + publicChapter, 200, 'HEAD', { label: 'Published chapter' });
    if (!/^text\/html(?:\s*;|$)/i.test(page.headers.get('content-type') ?? ''))
      throw new Error('The published chapter did not return HTML.');
    report.publicChapter = 'reachable';
  }
  if (ownerStudio) {
    const page = await request('/studio', 200, 'HEAD', {
      authorization: ownerAuthorization(ownerStudio), label: 'Owner studio'
    });
    if (!/^text\/html(?:\s*;|$)/i.test(page.headers.get('content-type') ?? ''))
      throw new Error('The owner studio did not return HTML.');
    report.ownerStudio = 'reachable';
  }
  if (privateDraft) {
    const preview = `/studio?chapter=${privateDraft.slug}&view=preview`;
    await Promise.all([
      inviteOnly ? requireSignIn('/read/' + privateDraft.slug)
        : request('/read/' + privateDraft.slug, 404, 'HEAD', { label: 'Public chapter route' }),
      request(preview, 401, 'HEAD', { label: 'Anonymous draft preview' })
    ]);
    await request(preview, 200, 'HEAD', { authorization: ownerAuthorization(privateDraft), label: 'Owner draft preview' });
    report.privateDraft = 'verified';
  }
  return report;
}

export async function checkHostedRevision(backend, localAddress, configuredAddress, revision, fetchResponse = fetch,
  { inviteOnly = false, guestMode = false } = {}) {
  const local = httpsOrigin(localAddress).origin;
  const configured = httpsOrigin(configuredAddress).origin;
  await checkDeployedRevision(backend, revision, fetchResponse, undefined, undefined, { backend: true, inviteOnly, guestMode });
  if (configured !== local)
    await checkDeployedRevision(configured, revision, fetchResponse, undefined, undefined, { inviteOnly, guestMode });
  return checkDeployedRevision(local, revision, fetchResponse, undefined, undefined, { inviteOnly, guestMode });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [address, revision, ...options] = process.argv.slice(2);
    if (!address || !revision || options.some(option => !['--check-draft', '--check-public', '--check-studio', '--check-backend', '--check-hosted', '--check-canonical'].includes(option)) ||
        new Set(options).size !== options.length)
      throw new Error('Usage: node scripts/check-deployed-revision.mjs ORIGIN SOURCE_SHA [--check-public] [--check-draft] [--check-studio] [--check-canonical] [--check-backend | --check-hosted]');
    const hosted = options.includes('--check-hosted');
    if (hosted && (options.length !== 1 || !/^[1-9]\d{0,4}$/.test(process.env.BOOKSITE_PORT ?? '')))
      throw new Error('Use the hosted check with a valid loopback port and no chapter checks.');
    const backend = options.includes('--check-backend');
    const privateDraft = options.includes('--check-draft') ? {
      origin: process.env.BOOKSITE_ORIGIN, slug: process.env.BOOKSITE_PROBE_DRAFT,
      ownerToken: process.env.BOOKSITE_OWNER_TOKEN
    } : undefined;
    const publicChapter = options.includes('--check-public') ? process.env.BOOKSITE_PROBE_PUBLIC ?? '' : undefined;
    const ownerStudio = options.includes('--check-studio') ? {
      origin: process.env.BOOKSITE_ORIGIN, ownerToken: process.env.BOOKSITE_OWNER_TOKEN
    } : undefined;
    const inviteOnly = process.env.BOOKSITE_ACCESS_MODE === 'invite-only';
    const guestMode = process.env.BOOKSITE_ACCESS_MODE === 'guest';
    const report = hosted
      ? await checkHostedRevision(`http://127.0.0.1:${process.env.BOOKSITE_PORT}`, address, process.env.BOOKSITE_ORIGIN,
          revision, fetch, { inviteOnly, guestMode })
      : await checkDeployedRevision(address, revision, fetch, privateDraft, publicChapter,
          { backend, canonical: options.includes('--check-canonical'), ownerStudio, inviteOnly, guestMode });
    process.stdout.write(JSON.stringify(report) + '\n');
  } catch (error) {
    process.stderr.write(`Booksite deployment check failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
