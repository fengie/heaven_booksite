import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const read = path => readFileSync(new URL('../'+path,import.meta.url),'utf8');
test('the hosted package must pass native recovery before upload',()=>{
  const job=read('.github/workflows/booksite.yml').split(/^  package:/m)[1].split(/^  \S/m)[0];
  assert.match(job,/windows-2025[\s\S]*Release\.ps1[\s\S]*dotnet run --project .*NativeRecovery\.csproj[\s\S]*actions\/upload-artifact/);
  assert.doesNotMatch(job,/continue-on-error|if:\s*always/);
});
test('main verification carries the local editor through public download readback',()=>{
  const workflow=read('.github/workflows/booksite.yml');
  const packaging=workflow.match(/^  package:\r?\n([\s\S]*?)(?=^  \S)/m)?.[1];
  assert.ok(packaging);
  assert.doesNotMatch(packaging,/needs:|write/);
  assert.match(packaging,/artifact: \$\{\{ steps.upload.outputs.artifact-id \}\}/);
  assert.match(packaging,/local-app\/Release\.ps1/);
  assert.match(workflow,/local-playtest:\s+needs: \[verify, package\]\s+if: github.event_name == 'push' && github.ref == 'refs\/heads\/main' && github.repository == 'fengie\/heaven_booksite'\s+permissions:[\s\S]*?uses: .\/.github\/workflows\/booksite-local.yml\s+with:\s+artifact: \$\{\{ needs.package.outputs.artifact \}\}/);
  const local=read('.github/workflows/booksite-local.yml');
  assert.match(local,/publish:\s+if: github.event_name == 'push' && github.ref == 'refs\/heads\/main'/);
  assert.match(local,/artifact-ids: \$\{\{ inputs.artifact \}\}/);
  assert.match(local,/actions\/attest@/);
  assert.match(local,/cmp "\$zip" received.zip/);
  assert.ok(local.includes("grep -Fxq 'release not found' lookup.log ||"));
  assert.ok(local.includes('git/ref/tags/$tag'));
  assert.ok(local.includes('cmp SHA256SUMS.txt received.txt'));
  assert.equal(local.match(/commits\/main/g)?.length,3);
  const file='BooksiteLocal-win-x64.zip';
  assert.ok(read('README.md').includes('releases/latest/download/'+file));
  assert.ok(local.includes('zip='+file));
  assert.ok(read('local-app/Release.ps1').includes(file));
});

import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {dirname} from 'node:path';
import {verifyDownload} from '../local-app/verify-download.mjs';

test('consumer verifies the ordinary download and refuses stale or inconsistent evidence', async () => {
  const sha = 'a'.repeat(40);
  const file = 'BooksiteLocal-win-x64.zip';
  const url = 'https://github.com/fengie/heaven_booksite/releases/latest/download/';
  const digest = value => createHash('sha256').update(value).digest('hex');
  const archive = 'test-only';
  for (const [fault, expected] of Object.entries({
    valid: null, main: /disagree/, tag: /disagree/, link: /README/, asset: /metadata/,
    corrupt: /digest mismatch/, oversize: /Oversize/, missing: /HTTP 404/,
    checksum: /checksum disagrees/, provenance: /untrusted/, moved: /changed during/
  })) {
    const checksum = digest(fault === 'checksum' ? 'other' : archive) + '  ' + file + '\r\n';
    const files = {[file]:archive, 'SHA256SUMS.txt':checksum};
    let attestedFile;
    const gh = args => {
      if (args[0] === 'attestation') {
        attestedFile = args[2];
        assert.equal(readFileSync(attestedFile, 'utf8'), archive);
        assert.deepEqual(args.slice(3), ['-R','fengie/heaven_booksite','--source-digest',sha,
          '--source-ref','refs/heads/main','--signer-workflow','fengie/heaven_booksite/.github/workflows/booksite-local.yml']);
        if (fault === 'provenance') throw Error('untrusted');
        return '';
      }
      const path = args.at(-1);
      if (path.endsWith('commits/main')) return JSON.stringify({sha:fault === 'main' ? 'old' : sha});
      if (path.includes('git/ref/tags/')) return JSON.stringify({object:{sha:fault === 'tag' ? 'old' : sha}});
      if (path.endsWith('README.md?ref=' + sha)) return JSON.stringify({
        content:Buffer.from(fault === 'link' ? 'stale' : '[Download](' + url + file + ')').toString('base64')
      });
      assert.ok(path.endsWith('releases/latest'));
      return JSON.stringify({id:fault === 'moved' && attestedFile ? 2 : 1, target_commitish:sha, tag_name:'local-' + sha,
        assets: fault === 'asset' ? [] : Object.entries(files).map(([name,data],id) =>
          ({id, name, state:'uploaded', size:data.length, digest:'sha256:' + digest(data)}))});
    };
    const download = async address => {
      assert.ok(address.startsWith(url));
      const name = address.slice(url.length);
      if (fault === 'missing') return new Response(null, {status:404});
      if (fault === 'corrupt') return new Response('test-fake');
      return new Response(files[name] + (fault === 'oversize' ? '!' : ''));
    };
    const result = verifyDownload({gh, download});
    if (expected) await assert.rejects(result, expected, fault);
    else assert.deepEqual(await result, {source:sha,bytes:archive.length,digest:'sha256:' + digest(archive),attested:true});
    if (attestedFile) assert.equal(existsSync(dirname(attestedFile)), false);
  }
});
