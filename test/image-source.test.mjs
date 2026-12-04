import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('every Booksite file copied into the image is present in the allowlisted build context', () => {
  const context = readFileSync(new URL('../.dockerignore', import.meta.url), 'utf8').trim().split(/\r?\n/);
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.equal(context[0], '**');
  const files = /^COPY --chown=node:node (.+) \.\/$/m.exec(dockerfile)?.[1].trim().split(/\s+/);
  assert.ok(files?.length);
  for (const path of files)
    assert.ok(context.includes('!' + path), `${path} is excluded from the Docker build context`);
});
