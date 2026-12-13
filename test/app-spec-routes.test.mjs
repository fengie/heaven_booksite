import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBooksite } from '../server.mjs';

test('the App Spec covers the live site navigation and owner studio', async t => {
  const spec = JSON.parse(await readFile(new URL('../booksite.app.json', import.meta.url), 'utf8'));
  const routes = spec.experience.pages.map(page => page.route);
  const token = 'synthetic-owner-route-test-only-12345';
  const directory = await mkdtemp(join(tmpdir(), 'booksite-app-spec-'));
  const server = createBooksite({ directory, origin: 'https://routes.example.test', ownerToken: token });
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const backend = 'http://127.0.0.1:' + server.address().port;
  const home = await (await fetch(backend)).text();
  const navigation = home.match(/<nav aria-label="Main">([\s\S]*?)<\/nav>/)?.[1];
  assert.ok(navigation);
  const linked = [...navigation.matchAll(/href="(\/[^"]*)"/g)].map(match => match[1]);
  assert.deepEqual([...routes].sort(), ['/', ...linked, '/studio'].sort());
  for (const route of routes) {
    const response = await fetch(backend + route, { method: 'HEAD', redirect: 'error' });
    assert.equal(response.status, route === '/studio' ? 401 : 200, route);
  }
  const authorization = 'Basic ' + Buffer.from('owner:' + token).toString('base64');
  const studio = await fetch(backend + '/studio', { method: 'HEAD', headers: { authorization } });
  assert.equal(studio.status, 200);
});

test('Toolbox routes changes to each declared app capability and desktop recovery', async () => {
  const read = async path => JSON.parse(await readFile(new URL('../' + path, import.meta.url), 'utf8'));
  const spec = await read('booksite.app.json');
  const policy = await read('.heaven/app-update-policy.json');
  const subscription = await read('.heaven/toolbox-subscriptions.json');
  assert.equal(subscription.repository, 'fengie/heaven_booksite');
  for (const capability of [policy.capability, ...spec.capabilities, 'ux.notifications']) {
    const id = typeof capability === 'string' ? capability : capability.id;
    assert.ok(subscription.capabilities.includes(id), 'Missing Toolbox subscription for ' + id);
  }
});
