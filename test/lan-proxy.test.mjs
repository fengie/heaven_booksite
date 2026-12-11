import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const caddy = process.env.BOOKSITE_TEST_CADDY;
const config = fileURLToPath(new URL('../deploy/Caddyfile.lan', import.meta.url));

test('LAN proxy binds privately and checks the immediate peer before forwarding', {
  skip: caddy ? false : 'Set BOOKSITE_TEST_CADDY to a verified Caddy executable'
}, () => {
  const env = {
    ...process.env,
    BOOKSITE_LAN_HOSTNAME: 'booksite.test',
    BOOKSITE_LAN_ADDRESS: '192.0.2.10',
  };
  const adapt = () => JSON.parse(execFileSync(
    caddy, ['adapt', '--adapter', 'caddyfile', '--config', config],
    { env, encoding: 'utf8', timeout: 10_000, windowsHide: true }
  ));
  env.BOOKSITE_LAN_CLIENTS = '192.0.2.20 192.0.2.21';
  const [server] = Object.values(adapt().apps.http.servers);
  assert.deepEqual(server.listen, ['192.0.2.10:443']);
  const [allowed, denied] = server.routes[0].handle[0].routes;
  assert.deepEqual(allowed.match, [{ remote_ip: { ranges: ['192.0.2.20', '192.0.2.21'] } }]);
  assert.deepEqual(allowed.handle[0].routes[0].handle, [
    { handler: 'reverse_proxy', upstreams: [{ dial: '127.0.0.1:14173' }] },
  ]);
  assert.equal(denied.group, allowed.group);
  assert.equal(denied.match, undefined);
  assert.deepEqual(denied.handle[0].routes[0].handle, [{ handler: 'static_response', status_code: 403 }]);

  delete env.BOOKSITE_LAN_CLIENTS;
  const [unconfigured] = Object.values(adapt().apps.http.servers);
  assert.deepEqual(unconfigured.routes[0].handle[0].routes[0].match, [{ remote_ip: {} }]);
});
