import { pathToFileURL } from 'node:url';

const repository = 'fengie/heaven_booksite';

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

export async function checkDeployedRevision(address, revision, fetchResponse = fetch) {
  const origin = new URL(address);
  if (origin.protocol !== 'https:' || origin.href !== origin.origin + '/')
    throw new Error('Enter the exact public HTTPS origin.');
  if (!/^[a-f0-9]{40}$/.test(revision))
    throw new Error('Enter the full verified Booksite source revision.');

  async function request(path, status, method = 'GET') {
    const response = await fetchResponse(new URL(path, origin), {
      method, redirect: 'error', signal: AbortSignal.timeout(5000)
    });
    if (response.status !== status || !/(?:^|,)\s*no-store\s*(?:,|$)/i.test(response.headers.get('cache-control') ?? '')) {
      await response.body?.cancel();
      throw new Error(`${path} did not return uncached HTTP ${status}.`);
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

  return { origin: origin.origin, repository, revision, health: 'ok', anonymousStudio: 'denied' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 4) throw new Error('Usage: node scripts/check-deployed-revision.mjs HTTPS_ORIGIN SOURCE_SHA');
    process.stdout.write(JSON.stringify(await checkDeployedRevision(...process.argv.slice(2))) + '\n');
  } catch (error) {
    process.stderr.write(`Booksite deployment check failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
