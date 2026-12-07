import assert from 'node:assert/strict';
import { lstatSync, readFileSync } from 'node:fs';
import test from 'node:test';

// The reviewed existing H1 enrollment (Toolbox #1812 / Booksite #3) is
// distinct from the desktop target update policy. This is source parity,
// not an assertion that a host is reachable or has installed this revision.
const expectedRuntime={
  mode:'apply-script',
  apply_script:'scripts/Apply-BooksiteH1.ps1',
  verify_script:'scripts/Test-BooksiteH1.ps1',
  target_host:'HEAVEN',
  evidence_paths:[
    'scripts/Apply-BooksiteH1.ps1',
    'scripts/Test-BooksiteH1.ps1',
    'scripts/h1-runtime.sh'
  ]
};
function policy(){
  return JSON.parse(readFileSync(new URL('../.heaven/update-policy.json',import.meta.url),'utf8'));
}

test('Booksite declares the existing managed H1 product, not a source-only checkout',()=>{
  assert.deepEqual(policy(),{
    schema:'heaven-toolbox/update-policy/v1',
    repository:'fengie/heaven_booksite',
    branch:'main',
    kind:'product',
    source_update:{
      required:true,
      strategy:'ff-only',
      poll_interval_minutes:1,
      controller:'heaven-toolbox/repo-autoupdate'
    },
    runtime_update:expectedRuntime
  });
});
test('the declared H1 apply and independent verifier resolve to existing regular source files',()=>{
  const runtime=policy().runtime_update;
  assert.equal(runtime.target_host,'HEAVEN');
  assert.notEqual(runtime.apply_script,runtime.verify_script);
  assert.ok(runtime.evidence_paths.includes(runtime.apply_script));
  assert.ok(runtime.evidence_paths.includes(runtime.verify_script));
  for(const path of runtime.evidence_paths){
    assert.ok(path.split('/').every(part=>/^[A-Za-z0-9_.-]+$/.test(part)&&part!=='.'&&part!=='..'));
    const stat=lstatSync(new URL('../'+path,import.meta.url));
    assert.ok(stat.isFile()&&!stat.isSymbolicLink(),path);
  }
});
