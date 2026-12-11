import assert from 'node:assert/strict';
import test from 'node:test';
import { checkDeployedRevision, checkHostedRevision } from '../scripts/check-deployed-revision.mjs';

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

function transport(entries, expectedOrigin = origin) {
  const requests = [];
  const fetchResponse = async (url, options) => {
    assert.equal(url.origin, expectedOrigin);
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

test('probes authenticated studio reachability only after validating the exact HTTPS service', async () => {
  const ownerStudio = { origin, ownerToken: 'synthetic-owner-token-for-studio-test' };
  async function probe({ address = origin, expected = sha, headers = { ...noStore, 'content-type': 'text/html; charset=utf-8' }, status = 200, backend = false } = {}) {
    const entries = responses();
    const requests = [];
    const result = checkDeployedRevision(address, expected, async (url, options) => {
      assert.equal(url.origin, origin);
      assert.equal(options.redirect, 'error');
      if (!options.headers?.authorization) return entries[url.pathname];
      assert.equal(expected, sha, 'never authenticate to an unverified revision');
      assert.equal(url.pathname, '/studio');
      assert.equal(options.method, 'HEAD');
      assert.equal(options.headers.authorization, 'Basic ' + Buffer.from('owner:' + ownerStudio.ownerToken).toString('base64'));
      assert.equal(requests.length, 0);
      requests.push(url.pathname);
      return new Response(null, { status, headers });
    }, undefined, undefined, { ownerStudio, backend });
    return { result: await result, requests };
  }
  const { result, requests } = await probe();
  assert.equal(result.ownerStudio, 'reachable');
  assert.equal(result.anonymousStudio, 'denied');
  assert.deepEqual(requests, ['/studio']);
  assert.ok(!JSON.stringify(result).includes(ownerStudio.ownerToken));
  await assert.rejects(probe({ address: 'https://other.example.test' }), /configured HTTPS origin/);
  await assert.rejects(probe({ address: 'http://127.0.0.1:4173', backend: true }), /requires HTTPS/);
  await assert.rejects(probe({ expected: 'b'.repeat(40) }), /different source/);
  await assert.rejects(probe({ status: 401 }), /Owner studio did not return uncached HTTP 200/);
  await assert.rejects(probe({ headers: noStore }), /owner studio did not return HTML/);
});

test('managed verification preserves the configured HTTPS origin and reads back the local proxy', async () => {
  const local = 'https://localhost:14443';
  const backend = 'http://127.0.0.1:14173';
  const requested = [];
  const fetchResponse = async (url, options) => {
    assert.equal(options.headers, undefined);
    requested.push(url.origin);
    return responses()[url.pathname];
  };
  const proof = await checkHostedRevision(backend, local, origin, sha, fetchResponse);
  assert.equal(proof.origin, local);
  assert.deepEqual(requested, [backend, backend, backend, origin, origin, origin, local, local, local]);

  requested.length = 0;
  await checkHostedRevision(backend, local, local + '/', sha, fetchResponse);
  assert.deepEqual(requested, [backend, backend, backend, local, local, local]);
  requested.length = 0;
  await assert.rejects(checkHostedRevision(backend, local, origin + '/studio', sha, fetchResponse), /exact public HTTPS origin/);
  assert.deepEqual(requested, []);
});

test('checks the advertised sitemap origin without authenticating or following another URL', async () => {
  const line = `Sitemap: ${origin}/sitemap.xml`;
  const check = async (body, headers = noStore) => {
    const { requests, fetchResponse } = transport(responses({
      '/robots.txt': new Response(body, { headers })
    }));
    const result = await checkDeployedRevision(origin, sha, fetchResponse, undefined, undefined, { canonical:true });
    assert.deepEqual(requests.at(-1), ['/robots.txt', 'GET']);
    return result;
  };
  assert.equal((await check(`User-agent: *\nDisallow: /studio\n${line}\n`)).canonicalOrigin, 'verified');
  for (const body of [
    'Sitemap: https://old.example.test/sitemap.xml\n',
    `${line}\nSitemap: https://old.example.test/sitemap.xml\n`,
    'User-agent: *\nDisallow: /\n'
  ]) await assert.rejects(check(body), /advertises a different sitemap origin/);
  await assert.rejects(check(line, {}), /uncached HTTP 200/);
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

const privateDraft = { origin: origin + '/', slug: 'synthetic-private-draft', ownerToken: 'x'.repeat(40) };

test('the host can check the exact Compose backend before configuring HTTPS', async () => {
  const loopback = 'http://127.0.0.1:4173';
  const { requests, fetchResponse } = transport(responses(), loopback);
  const backend = { backend: true };
  assert.deepEqual(await checkDeployedRevision(loopback, sha, fetchResponse, undefined, undefined, backend),
    { origin: loopback, repository, revision: sha, health: 'ok', anonymousStudio: 'denied', scope: 'local-backend' });
  assert.deepEqual(requests, [['/healthz', 'GET'], ['/version.json', 'GET'], ['/studio', 'HEAD']]);
  requests.length = 0;
  for (const address of ['http://localhost:4173', 'http://127.1:4173', 'http://127.0.0.1', 'http://booksite.example.test:4173',
    'http://user@127.0.0.1:4173', loopback + '/studio', origin]) {
    await assert.rejects(checkDeployedRevision(address, sha, fetchResponse, undefined, undefined, backend), /loopback HTTP backend/);
  }
  await assert.rejects(checkDeployedRevision(loopback, sha, fetchResponse, privateDraft, undefined, backend), /chapter checks require HTTPS/i);
  await assert.rejects(checkDeployedRevision(loopback, sha, fetchResponse, undefined, 'synthetic-chapter', backend), /chapter checks require HTTPS/i);
  assert.deepEqual(requests, []);
});

test('checks the exact published chapter anonymously without reading or reporting its content', async () => {
  const publicChapter = 'synthetic-published-chapter';
  const path = '/read/' + publicChapter;
  const { requests, fetchResponse } = transport(responses({
    [path]: new Response(null, { headers: { ...noStore, 'content-type': 'text/html; charset=utf-8' } })
  }));
  const result = await checkDeployedRevision(origin, sha, fetchResponse, undefined, publicChapter);
  assert.deepEqual(result, { origin, repository, revision: sha, health: 'ok', anonymousStudio: 'denied', publicChapter: 'reachable' });
  assert.deepEqual(requests.at(-1), [path, 'HEAD']);
});

test('rejects unverified public probes before authenticating to the private draft', async () => {
  const path = '/read/synthetic-published-chapter';
  const invalid = draftTransport({});
  for (const slug of ['', '../elsewhere', privateDraft.slug]) {
    await assert.rejects(checkDeployedRevision(origin, sha, invalid.fetchResponse, privateDraft, slug),
      /valid published chapter slug distinct from the draft/);
  }
  assert.equal(invalid.requests.length, 0);

  for (const [page, expected] of [
    [new Response(null, { status: 404, headers: noStore }), /Published chapter did not return uncached HTTP 200/],
    [new Response(null, { headers: { 'content-type': 'text/html' } }), /Published chapter did not return uncached HTTP 200/],
    [new Response(null, { headers: { ...noStore, 'content-type': 'application/json' } }), /did not return HTML/]
  ]) {
    const { requests, fetchResponse } = draftTransport(responses({ [path]: page }));
    await assert.rejects(checkDeployedRevision(origin, sha, fetchResponse, privateDraft, 'synthetic-published-chapter'), expected);
    assert.ok(requests.every(([, , authenticated]) => !authenticated));
  }
});

function draftTransport(entries, publicStatus = 404) {
  const requests = [];
  const fetchResponse = async (url, options) => {
    assert.equal(url.origin, origin);
    assert.equal(options.redirect, 'error');
    const authorization = options.headers?.authorization;
    requests.push([url.pathname + url.search, options.method, Boolean(authorization)]);
    if (url.pathname === '/read/' + privateDraft.slug) return new Response(null, { status: publicStatus, headers: noStore });
    if (url.search) {
      assert.equal(url.pathname, '/studio');
      assert.equal(url.search, '?chapter=synthetic-private-draft&view=preview');
      if (authorization) assert.equal(authorization, 'Basic ' + Buffer.from('owner:' + privateDraft.ownerToken).toString('base64'));
      return new Response(null, { status: authorization ? 200 : 401, headers: noStore });
    }
    assert.equal(authorization, undefined);
    return entries[url.pathname];
  };
  return { requests, fetchResponse };
}

test('checks an existing private draft without posting, reading its body, or forwarding credentials', async () => {
  const { requests, fetchResponse } = draftTransport(responses());
  const result = await checkDeployedRevision(origin, sha, fetchResponse, privateDraft);
  assert.deepEqual(result, { origin, repository, revision: sha, health: 'ok', anonymousStudio: 'denied', privateDraft: 'verified' });
  assert.deepEqual(requests, [
    ['/healthz', 'GET', false], ['/version.json', 'GET', false], ['/studio', 'HEAD', false],
    ['/read/synthetic-private-draft', 'HEAD', false],
    ['/studio?chapter=synthetic-private-draft&view=preview', 'HEAD', false],
    ['/studio?chapter=synthetic-private-draft&view=preview', 'HEAD', true]
  ]);
});

test('refuses the draft check before authentication if origin, revision or privacy verification fails', async () => {
  const invalid = draftTransport({});
  for (const overrides of [{ origin: 'https://elsewhere.example.test' }, { slug: '../draft' }, { ownerToken: 'short' }])
    await assert.rejects(checkDeployedRevision(origin, sha, invalid.fetchResponse, { ...privateDraft, ...overrides }),
      /draft check requires the configured HTTPS origin/);
  assert.equal(invalid.requests.length, 0);

  const stale = draftTransport(responses());
  await assert.rejects(checkDeployedRevision(origin, 'b'.repeat(40), stale.fetchResponse, privateDraft), /different source/);
  assert.equal(stale.requests.length, 3);
  const published = draftTransport(responses(), 200);
  await assert.rejects(checkDeployedRevision(origin, sha, published.fetchResponse, privateDraft),
    /^Error: Public chapter route did not return uncached HTTP 404\.$/);
  assert.ok(published.requests.every(([, , authenticated]) => !authenticated));
});
