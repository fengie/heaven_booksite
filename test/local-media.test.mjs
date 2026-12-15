import { Server } from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProfile } from '../profile.mjs';
import { videoFailureCause } from '../server.mjs';
import { desktopDrive } from '../local-app/drive.mjs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { startLocal } from '../local-app/local.mjs';
import { DRIVE_READONLY } from '../document-sources/google-authorization.mjs';

test('a missing temporary output is distinct from a missing encoder', () => {
  for (const syscall of ['open', 'rmdir', 'unlink'])
    assert.equal(videoFailureCause({ code: 'ENOENT', syscall, path: 'clip.webm' }), 'storage');
  assert.equal(videoFailureCause({ killed: true }), 'interrupted');
  assert.equal(videoFailureCause({ code: 1 }), 'encoder');
});

test('failed post serialization removes only the new clip', async t => {
  const root = await mkdtemp(join(tmpdir(), 'booksite-fail-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = createProfile(root, 'writer');
  const posts = join(root, '.profiles', 'members', 'writer', 'posts');
  const bytes = Buffer.from('clip');
  const id = await profile.publish('saved', '', {}, '', bytes);
  await assert.rejects(profile.publish(1n, '', {}, '', bytes), /BigInt/);
  assert.deepEqual((await readdir(posts)).sort(), [id + '.json', id + '.webm']);
  assert.deepEqual(await profile.clip(id), bytes);
});

test('overlapping Drive logins and disconnect cancel earlier access', async t => {
  let calls = 0;
  const drive = desktopDrive(async (url, options) => {
    if (options.body) return Response.json({ access_token: 'token', expires_in: 300, token_type: 'Bearer', scope: DRIVE_READONLY });
    calls++;
    return options.signal;
  });
  t.after(() => drive.disconnect());
  const json = JSON.stringify({ installed: { client_id: 'fixture.apps.googleusercontent.com', client_secret: 'synthetic' } });
  const first = drive.start(json);
  const second = drive.start(json);
  await assert.rejects(first, /superseded/);
  const query = new URL(await second).searchParams;
  const callback = new URL(query.get('redirect_uri'));
  callback.searchParams.set('state', query.get('state'));
  callback.searchParams.set('code', 'code');
  assert.equal((await fetch(callback)).status, 200);
  const request = drive.forToken(drive.accessToken());
  const signal = await request('https://www.googleapis.com', { signal: AbortSignal.timeout(30000) });
  assert.equal(signal.aborted, false);
  drive.disconnect();
  assert.equal(signal.aborted, true);
  assert.throws(() => request('https://www.googleapis.com', {}), /disconnected/);
  assert.equal(calls, 1);
});

async function fixture(t, options) {
  const key = randomBytes(32).toString('hex');
  const root = await mkdtemp(join(tmpdir(), 'booksite-media-'));
  const { server, origin } = await startLocal(root, key, 0, options);
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  return (path, body, headers) => fetch(origin + path, { method: body ? 'POST' : 'GET', redirect: 'manual',
    body, headers: { origin, 'x-booksite-device': key, ...headers } });
}

test('missing video processor reports a service failure, keeps posts private and permits retry', async t => {
  const request = await fixture(t, { ffmpeg: join(tmpdir(), randomBytes(16).toString('hex'), 'missing-encoder.exe') });
  const form = new FormData();
  form.set('body', 'Unpublished test caption');
  form.set('alt', 'Animation');
  form.set('image', '');
  form.set('video', new File(['0000ftyp'], 'private-name.mp4'));
  const publish = () => request('/studio/profile/posts', form);
  const response = await publish();
  assert.equal(response.status, 502);
  assert.match(response.headers.get('X-Booksite-Post'), /^video-rejected:missing:[a-f0-9]{12}$/);
  const page = await response.text();
  assert.match(page, /ERROR.*video processing/i);
  assert.match(page, /extract.*retry/i);
  assert.doesNotMatch(page, /missing-encoder|private-name|Unpublished test caption/);
  assert.doesNotMatch(await (await request('/profile')).text(), /Unpublished test caption/);
  form.delete('video');
  form.set('body', 'Text still works');
  assert.equal((await publish()).status, 303);
  assert.match(await (await request('/profile')).text(), /Text still works/);
});

test('local Drive listener failure does not blame the client file and permits retry', async t => {
  const request = await fixture(t, { fetchImpl: () => assert.fail('Unexpected network request') });
  const submit = json => {
    const form = new FormData();
    form.set('client', new File([json], 'client.json'));
    return request('/local/drive', form);
  };
  for (const invalid of ['{', '{}']) {
    const rejected = await submit(invalid);
    assert.equal(rejected.status, 400);
    assert.match(await rejected.text(), /Choose a Google Desktop/);
  }
  const json = JSON.stringify({installed:{client_id:'fixture.apps.googleusercontent.com',client_secret:'synthetic-private'}});
  const listen = t.mock.method(Server.prototype, 'listen', function () {
    queueMicrotask(() => this.emit('error', new Error('private-failure')));
    return this;
  });
  const failed = await submit(json);
  listen.mock.restore();
  assert.equal(failed.status, 503);
  const page = await failed.text();
  assert.match(page, /role="alert".*ERROR.*sign-in.*Try again/s);
  assert.doesNotMatch(page, /Choose a Google Desktop|synthetic-private|private-failure|accounts\.google/);
  const retry = await submit(json);
  assert.equal(retry.status, 200);
  assert.match(await retry.text(), /accounts\.google\.com/);
});

test('desktop Drive connects via isolated one-time PKCE callback and forgets the grant on disconnect', async t => {
  let challenge;
  const request = await fixture(t, { fetchImpl: async (url, { body }) => {
    assert.equal(String(url), 'https://oauth2.googleapis.com/token');
    assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), challenge);
    return Response.json({ access_token: 'synthetic-token', expires_in: 300, token_type: 'Bearer', scope: DRIVE_READONLY });
  } });
  const form = new FormData();
  const client = data => new File([JSON.stringify(data)], 'client.json');
  form.set('client', client({ web: {} }));
  assert.equal((await request('/local/drive', form)).status, 400);
  form.set('client', client({ installed: { client_id: 'fixture.apps.googleusercontent.com', client_secret: 'synthetic-private' } }));
  const html = await (await request('/local/drive', form)).text();
  assert.doesNotMatch(html, /synthetic-private/);
  const auth = new URL(html.match(/<textarea[^>]*>([^<]+)<\/textarea>/)[1].replaceAll('&amp;', '&'));
  assert.equal(auth.origin, 'https://accounts.google.com');
  assert.equal(auth.searchParams.get('scope'), DRIVE_READONLY);
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
  challenge = auth.searchParams.get('code_challenge');
  const callback = new URL(auth.searchParams.get('redirect_uri'));
  assert.equal(callback.hostname, '127.0.0.1');
  callback.searchParams.set('code', 'synthetic');
  assert.equal((await fetch(callback)).status, 403);
  callback.searchParams.set('state', auth.searchParams.get('state'));
  assert.equal((await fetch(callback)).status, 200);
  await assert.rejects(fetch(callback));
  const page = async () => (await request('/studio/novels?view=bulk-sources')).text();
  const connected = await page();
  assert.match(connected, /Browse Google Drive/);
  assert.doesNotMatch(connected, /synthetic-token/);
  assert.equal((await request('/studio/novels?view=drive-disconnect', new URLSearchParams())).status, 303);
  assert.doesNotMatch(await page(), /Browse Google Drive/);
});

test('shorts retain native motion and display aspect through the served WebM', {
  skip: !process.env.BOOKSITE_TEST_FFMPEG && 'Set BOOKSITE_TEST_FFMPEG to the local FFmpeg executable'
}, async t => {
  const ffmpeg = process.env.BOOKSITE_TEST_FFMPEG;
  const run = (args, input) => execFileSync(ffmpeg, ['-v', 'error', ...args], { windowsHide: true, input });
  // Non-square pixels turn a 4:3 encoded image into a 16:9 display image.
  for (const rate of [15, 24, 30, 60, 120]) {
    const request = await fixture(t, { ffmpeg });
    const bytes = run(['-f', 'lavfi', '-i', `testsrc2=size=160x120:rate=${rate}:duration=1`,
      '-vf', `geq=lum='if(lt(abs(X-10-140*N/${rate}),6),235,16)':cb=128:cr=128,setsar=4/3`,
      '-c:v', 'libx264', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1']);
    const form = new FormData();
    form.set('body', 'Motion ' + rate);
    form.set('alt', 'Moving test pattern');
    form.set('image', '');
    form.set('video', new File([bytes], 'motion.mp4', { type: 'video/mp4' }));
    const result = await request('/studio/profile/posts', form);
    assert.equal(result.status, 303);
    const feed = await (await request('/profile?view=shorts')).text();
    const path = feed.match(/href="(\/profile\/posts\/[a-f0-9-]+)"/)[1];
    const clip = await request(path + '/clip.webm');
    assert.equal(clip.status, 200);
    const served = Buffer.from(await clip.arrayBuffer());
    const decoded = run(['-i', 'pipe:0', '-map', '0:v:0', '-fps_mode', 'passthrough',
      '-f', 'framehash', 'pipe:1'], served).toString();
    const frames = decoded.trim().split('\n').filter(line => !line.startsWith('#'));
    assert.equal(frames.length, Math.min(rate, 60), 'decoded frames at ' + rate);
    // Sample a horizontal line of the moving bar to catch stalls even when
    // lossy compression makes repeated frames hash differently.
    const pixels = run(['-i', 'pipe:0', '-vf', 'crop=720:2:0:200,format=gray',
      '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1'], served);
    let previous = -1;
    for (let i = 0; i < frames.length; i++) {
      const left = pixels.subarray(i * 1440, i * 1440 + 720).findIndex(x => x > 128);
      assert.ok(left > previous, 'motion stalled at frame ' + i + ' for rate ' + rate);
      previous = left;
    }
    assert.match(decoded, /#dimensions 0: 720x40[46]/);
    assert.match(decoded, /#sar 0: 1\/1/);
  }
});

test('shorts are playable, filtered, described and withdrawn with their post', {
  skip: !process.env.BOOKSITE_TEST_FFMPEG && 'Set BOOKSITE_TEST_FFMPEG to the local FFmpeg executable'
}, async t => {
  const ffmpeg = process.env.BOOKSITE_TEST_FFMPEG;
  const request = await fixture(t, { ffmpeg });
  const bytes = execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=180x320:rate=15',
    '-t', '1', '-c:v', 'libx264', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'], { windowsHide: true });
  const form = new FormData();
  form.set('body', 'Synthetic short');
  form.set('alt', 'Animated test pattern');
  form.set('image', '');
  form.set('video', new File(['invalid'], 'clip.mp4'));
  const publish = () => request('/studio/profile/posts', form);
  assert.equal((await publish()).status, 400);
  form.set('video', new File([bytes], 'clip.mp4', { type: 'video/mp4' }));
  assert.equal((await publish()).status, 303);
  const feed = await (await request('/profile?view=shorts')).text();
  assert.match(feed, /Synthetic short/);
  const path = feed.match(/href="(\/profile\/posts\/[a-f0-9-]+)"/)[1];
  for (const tab of ['photos', 'text']) assert.doesNotMatch(await (await request('/profile?view=' + tab)).text(), /Synthetic short/);
  assert.match(await (await request(path)).text(), /<video controls playsinline/);
  const clip = path + '/clip.webm';
  const partial = await request(clip, null, { range: 'bytes=0-3' });
  assert.equal(partial.status, 206);
  assert.equal(Buffer.from(await partial.arrayBuffer()).toString('hex'), '1a45dfa3');
  assert.equal((await request(clip, null, { range: 'bytes=999999999-' })).status, 416);
  assert.equal((await request('/studio/profile/withdraw', new URLSearchParams({ id: path.split('/').pop() }))).status, 303);
  assert.equal((await request(clip)).status, 404);
  assert.equal((await request(path + '/image.webp')).status, 404);
});

async function checkInk(page) {
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 800 });
    for (const path of ['/local', '/', '/studio', '/profile', '/studio/profile']) {
      await page.goto(path);
      await page.evaluate(() => document.fonts.ready);
      assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(238, 231, 218)');
      const target = { '/': '.recent h2', '/local': '.actions a[href="/studio/novels"]' }[path];
      if (target) {
        const box = await page.locator(target).boundingBox();
        assert(box && box.y + box.height <= 600, path + ' action below first viewport at ' + width);
      }
      assert.doesNotMatch(await page.locator('body').innerText(), /Space for the author|A cultivation novel|will appear here/);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), path + ' ' + width);
    }
  }
  await page.goto('/');
  const primary = page.locator('.hero .button.primary');
  await primary.hover();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.hero .button.primary')).translate === '0px -2px');
  await page.mouse.down();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.hero .button.primary')).translate === '0px 1px');
  await page.mouse.move(0, 0);
  await page.mouse.up();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await primary.hover();
  assert.equal(await primary.evaluate(el => getComputedStyle(el).transitionDuration), '0s');
  assert.equal(await primary.evaluate(el => getComputedStyle(el).translate), 'none');
  await page.keyboard.press('Tab');
  assert(await page.evaluate(() => document.activeElement.matches(':focus-visible') && getComputedStyle(document.activeElement).outlineStyle !== 'none'));
}

test('ink design fits phone and desktop and honors reduced motion', {
  skip: !process.env.BOOKSITE_TEST_INK && 'Set BOOKSITE_TEST_INK=1 with Chromium installed'
}, async t => {
  const { chromium } = await import('playwright');
  const root = await mkdtemp(join(tmpdir(), 'booksite-ink-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const key = randomBytes(32).toString('hex');
  const app = await startLocal(root, key, 0);
  t.after(() => app.server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ baseURL: app.origin, extraHTTPHeaders: { 'x-booksite-device': key } });
  page.setDefaultTimeout(7000);
  await page.emulateMedia({ colorScheme: 'light' });
  await checkInk(page);
  const picker = page.getByLabel('Appearance', { exact: true });
  const scheme = () => page.locator('html').evaluate(el => getComputedStyle(el).colorScheme);
  for (const [mode, device, expected] of [['ink', 'light', 'dark'], ['paper', 'dark', 'light'], ['device', 'dark', 'dark']]) {
    await page.emulateMedia({ colorScheme: device });
    await picker.selectOption(mode);
    for (const path of ['/local', '/', '/studio', '/profile', '/studio/profile']) {
      await page.goto(path);
      assert.equal(await picker.inputValue(), mode);
      assert.equal(await scheme(), expected);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), path);
    }
  }
  await page.emulateMedia({ colorScheme: 'light' });
  assert.equal(await scheme(), 'light');
});
