import assert from 'node:assert/strict';
import test from 'node:test';
import { checkDeployedRevision } from '../scripts/check-deployed-revision.mjs';

const origin = 'https://booksite.example.test';
const sha = 'a'.repeat(40);
const repository = 'fengie/heaven_booksite';
const noStore = { 'cache-control': 'no-store' };

function responses(overrides = {}) {
  return {
    '/healthz': new Response('ok\n', { headers: noStore }),
    '/version.json': Response.json({ repository, sha }, { headers: noStore }),
    '/studio': new Response(null, {
      status: 401,
      headers: { ...noStore, 'www-authenticate': 'Basic realm="Shattered Dao Heart studio", charset="UTF-8"' }
    }),
    ...overrides
  };
}

function transport(entries) {
  const requests = [];
  const fetchResponse = async (url, options) => {
    assert.equal(url.origin, origin);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers, undefined);
    assert.ok(options.signal instanceof AbortSignal);
    requests.push([url.pathname, options.method]);
    return entries[url.pathname];
  };
  return { requests, fetchResponse };
}

test('checks health, verified revision and anonymous studio refusal on the exact HTTPS origin', async () => {
  const { requests, fetchResponse } = transport(responses());
  assert.deepEqual(await checkDeployedRevision(origin, sha, fetchResponse),
    { origin, repository, revision: sha, health: 'ok', anonymousStudio: 'denied' });
  assert.deepEqual(requests, [['/healthz', 'GET'], ['/version.json', 'GET'], ['/studio', 'HEAD']]);
});

test('rejects unhealthy, stale, cached, redirected and unprotected deployments', async () => {
  const cases = [
    ['/healthz', new Response('unhealthy', { headers: noStore }), /storage health/],
    ['/version.json', Response.json({ repository, sha: 'b'.repeat(40) }, { headers: noStore }), /different source/],
    ['/version.json', Response.json({ repository, sha }), /uncached HTTP 200/],
    ['/version.json', Response.redirect(origin + '/elsewhere'), /uncached HTTP 200/],
    ['/version.json', new Response('x'.repeat(1025), { headers: noStore }), /exceeds 1024/],
    ['/studio', new Response(null, { headers: noStore }), /uncached HTTP 401/],
    ['/studio', new Response(null, { status: 401, headers: noStore }), /owner challenge/]
  ];
  for (const [path, response, message] of cases) {
    const { fetchResponse } = transport(responses({ [path]: response }));
    await assert.rejects(checkDeployedRevision(origin, sha, fetchResponse), message);
  }
});

test('rejects an ambiguous origin or revision before making any request', async () => {
  const { requests, fetchResponse } = transport({});
  for (const address of ['http://booksite.example.test', origin + '/preview',
    origin + '?draft=1', 'https://owner:secret@booksite.example.test']) {
    await assert.rejects(checkDeployedRevision(address, sha, fetchResponse), /exact public HTTPS origin/);
  }
  await assert.rejects(checkDeployedRevision(origin, 'abcd', fetchResponse), /full verified Booksite/);
  assert.deepEqual(requests, []);
});
