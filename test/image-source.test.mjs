import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createHash } from 'node:crypto';

test('the bundled Newsreader font and license match the pinned upstream bytes', () => {
  for (const [file, expected] of [
    ['newsreader-16pt-regular.woff2', 'dcc2fa3c04fb718b7dc57e750f3f417f5461ead5'],
    ['Newsreader-OFL.txt', 'd2d4f407109e9c74b8ab502fc79b912408ab8e41']
  ]) {
    const bytes = readFileSync(new URL('../' + file, import.meta.url));
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    assert.equal(blob, expected, file);
  }
});

test('every Booksite file copied into the image is present in the allowlisted build context', () => {
  const context = readFileSync(new URL('../.dockerignore', import.meta.url), 'utf8').trim().split(/\r?\n/);
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.equal(context[0], '**');
  const files = /^COPY --chown=node:node (.+) \.\/$/m.exec(dockerfile)?.[1].trim().split(/\s+/);
  assert.ok(files?.length);
  for (const path of files)
    assert.ok(context.includes('!' + path), `${path} is excluded from the Docker build context`);
  for (const file of files.filter(path => path.endsWith('.mjs'))) {
    const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
    for (const [, dependency] of source.matchAll(/\b(?:from|import)\s*['"]\.\/([\w.-]+\.mjs)['"]/g))
      assert.ok(files.includes(dependency), file + ' imports ' + dependency + ', which is missing from the image');
  }
});
