import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('a failed Windows build leaves no partial install and the same output can be retried', {
  skip: process.platform !== 'win32' || process.env.BOOKSITE_TEST_WINDOWS_BUILD !== '1'
}, async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'booksite-build-test-'));
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 5 }));
  const source = fileURLToPath(new URL('../local-app/', import.meta.url));
  const incomplete = join(scratch, 'local-app');
  await mkdir(incomplete);
  // Compile the actual launcher, then fail copying the intentionally absent server.mjs.
  for (const file of ['Build.ps1', 'BooksiteLocal.csproj', 'Program.cs', 'LibraryBackup.cs', 'LocalErrors.cs',
    'local.mjs', 'drive.mjs', 'video.mjs']) {
    await copyFile(join(source, file), join(incomplete, file));
  }
  const parent = join(scratch, 'private builds');
  const output = join(parent, 'release');
  await mkdir(parent);
  const build = directory => spawnSync('pwsh.exe', ['-NoProfile', '-File', join(directory, 'Build.ps1'),
    '-Output', output, '-VerifyStartup'], { encoding: 'utf8', windowsHide: true, timeout: 180000 });
  const failure = build(incomplete);
  assert.equal(failure.status, 1, failure.stderr);
  assert.match(failure.stderr, /server\.mjs/);
  assert.deepEqual(await readdir(parent), []);
  // A second self-test is refused by the actual Windows launcher.
  const blocked = spawnSync('pwsh.exe', ['-NoProfile', '-Command', String.raw`
    $ErrorActionPreference = 'Stop'
    $mutex = [Threading.Mutex]::new($false, 'Local\HeavenBooksiteLocal-test')
    try { & $env:BUILD_SCRIPT -Output $env:BUILD_TARGET -VerifyStartup }
    finally { $mutex.Dispose() }
  `], { encoding: 'utf8', windowsHide: true, timeout: 180000,
    env: { ...process.env, BUILD_SCRIPT: join(source, 'Build.ps1'), BUILD_TARGET: output } });
  assert.equal(blocked.status, 1, blocked.stderr);
  assert.match(blocked.stderr, /Packaged self-test failed/);
  assert.match(blocked.stderr, /instance-busy/);
  assert.deepEqual(await readdir(parent), []);
  const retry = build(source);
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(await readdir(parent), ['release']);
  assert.ok((await stat(join(output, 'BooksiteLocal.exe'))).size > 0);
  const script = join(output, 'runtime', 'server.mjs');
  const expected = await readFile(join(source, '..', 'server.mjs'));
  assert.deepEqual(await readFile(script), expected);
  const collision = build(source);
  assert.equal(collision.status, 1);
  assert.match(collision.stderr, /unused output directory/);
  assert.deepEqual(await readFile(script), expected);
});
