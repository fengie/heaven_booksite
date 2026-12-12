import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBooksite } from '../server.mjs';

test('installation metadata, icons and instructions work across configured origins', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-install-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  for (const configuredOrigin of ['https://localhost:14443', 'https://books.example.test']) {
    const server = createBooksite({ directory, origin: configuredOrigin });
    await once(server.listen(0, '127.0.0.1'), 'listening');
    try {
      const origin = 'http://127.0.0.1:' + server.address().port;
      const home = await fetch(origin);
      assert.match(home.headers.get('content-security-policy'), /manifest-src 'self'/);
      const html = await home.text();
      assert.match(html, /rel="manifest" href="\/app.webmanifest"/);
      assert.match(html, /rel="apple-touch-icon" href="\/app-icon-180.png"/);
      assert.match(html, /href="\/install">Install app</);
      const instructions = await fetch(origin + '/install');
      assert.equal(instructions.status, 200);
      const installHtml = await instructions.text();
      assert.match(installHtml, /Add to Home Screen/);
      assert.ok(installHtml.includes('href="https://github.com/fengie/heaven_booksite/releases/download/v0.1.0/HeavenBooksite-v0.1.0-win-x64.zip"'));
      assert.ok(installHtml.includes('<code id="preview-digest">620b31e320bd24d76d98afe0c7575e57a0256a6debea7912472bbff2dfb84f53</code>'));
      assert.match(installHtml, /data-archive-bytes="46393649"/);
      assert.match(installHtml, /SHA256SUMS\.txt/);
      assert.match(installHtml, /reachable Booksite HTTPS address trusted by Windows/);
      const response = await fetch(origin + '/app.webmanifest');
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type'), /^application\/manifest\+json/);
      const manifest = await response.json();
      assert.equal(manifest.display, 'standalone');
      for (const field of ['id', 'start_url', 'scope']) assert.equal(manifest[field], '/');
      assert.deepEqual(manifest.shortcuts.map(shortcut => shortcut.url), ['/chapters', '/novels', '/profile']);
      for (const shortcut of manifest.shortcuts) {
        const target = new URL(shortcut.url, origin);
        assert.equal(target.origin, origin);
        assert.equal((await fetch(target, { redirect: 'manual' })).status, 200);
      }
      assert.deepEqual(manifest.icons.map(icon => icon.sizes), ['192x192', '512x512']);
      for (const size of [180, 192, 512]) {
        const path = '/app-icon-' + size + '.png';
        if (size !== 180) assert.ok(manifest.icons.some(icon => icon.src === path && icon.type === 'image/png'));
        const image = await fetch(origin + path);
        assert.equal(image.headers.get('content-type'), 'image/png');
        const png = Buffer.from(await image.arrayBuffer());
        assert.equal(png.subarray(1, 4).toString(), 'PNG');
        assert.equal(png.readUInt32BE(16), size);
        assert.equal(png.readUInt32BE(20), size);
      }
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }
});
