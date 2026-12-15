import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const read = path => readFileSync(new URL('../'+path,import.meta.url),'utf8');
test('main verification carries the local editor through public download readback',()=>{
  const workflow=read('.github/workflows/booksite.yml');
  assert.match(workflow,/local-playtest:\s+needs: verify\s+permissions:[\s\S]*?uses: .\/.github\/workflows\/booksite-local.yml/);
  const local=read('.github/workflows/booksite-local.yml');
  assert.match(local,/needs: package\s+if: github.event_name == 'push' && github.ref == 'refs\/heads\/main'/);
  assert.match(local,/actions\/attest@/);
  assert.match(local,/cmp "\$zip" received.zip/);
  const file='BooksiteLocal-win-x64.zip';
  assert.ok(read('README.md').includes('releases/latest/download/'+file));
  assert.ok(local.includes('zip='+file));
  assert.ok(read('local-app/Release.ps1').includes(file));
});
