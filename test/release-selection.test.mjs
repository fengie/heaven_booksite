import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { selectWindowsRelease, verifyRetainedRelease } from '../desktop/release-selection.mjs';

const repo='fengie/heaven_booksite', root='repos/'+repo;
const main='a'.repeat(40), older='b'.repeat(40), foreign='c'.repeat(40);
const version='0.1.0', tag='v'+version, name='HeavenBooksite-'+tag+'-win-x64.zip';
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const archive=Buffer.from('synthetic archive fixture');
const checksums=Buffer.from(sha256(archive)+'  '+name+'\n');
const mainRoute=root+'/git/ref/heads/main';
const listRoute=root+'/releases?per_page=100&page=1';
const refsRoute=root+'/git/matching-refs/tags/'+tag+'?per_page=100';
const tagRoute=root+'/git/ref/tags/'+tag;
const releaseRoute=root+'/releases/tags/'+tag;
const ref=(name,sha,type='commit')=>({ref:name,object:{sha,type}});
const asset=(id,name,bytes)=>({id,name,size:bytes.length,state:'uploaded',digest:'sha256:'+sha256(bytes)});
function release(source=main){
  return {id:17,tag_name:tag,target_commitish:source,draft:false,prerelease:true,immutable:false,
    published_at:'2026-12-06T10:07:05Z',assets:[asset(101,name,archive),asset(102,'SHA256SUMS.txt',checksums)]};
}
function fixture({existing=release(),inventory,tagRef,afterRelease,afterTag,afterMain=main,
    matchingRefs=[],comparison,extraPages={},verifyError=false,verifyResult=true,deniedRoute}={}){
  const calls=[], verified=[];
  let mainReads=0,tagReads=0;
  const old=existing?.target_commitish??older;
  const comparePath=root+'/compare/'+old+'...'+main;
  const read=async route=>{
    calls.push(route);
    if(route===deniedRoute)throw new Error('private provider error');
    if(route===mainRoute)return ref('refs/heads/main',++mainReads===1?main:afterMain);
    if(route===listRoute)return inventory??(existing?[existing]:[]);
    if(Object.hasOwn(extraPages,route))return extraPages[route];
    if(route===refsRoute)return matchingRefs;
    if(route===tagRoute)return ++tagReads===1?(tagRef??ref('refs/tags/'+tag,old)):
      (afterTag??tagRef??ref('refs/tags/'+tag,old));
    if(route===releaseRoute)return afterRelease??existing;
    if(route===comparePath+'?per_page=1&page=2')return comparison??{
      url:'https://api.github.com/'+comparePath,base_commit:{sha:old},merge_base_commit:{sha:old},
      status:'ahead',ahead_by:3,behind_by:0
    };
    throw Error('unexpected route '+route);
  };
  const verifyRetained=async value=>{
    verified.push(value);
    if(verifyError)throw Error('synthetic verification failure');
    return verifyResult;
  };
  return {calls,verified,input:{version,source:main,read,verifyRetained}};
}

test('unpublished version is selected only when the complete release and exact tag inventory is clear',async()=>{
  const f=fixture({existing:null,matchingRefs:[ref('refs/tags/'+tag+'1',older)]});
  const result=await selectWindowsRelease(f.input);
  assert.deepEqual(result,{state:'build',version,sourceSha:main});
  assert.equal(f.verified.length,0);
  assert.equal(f.calls.filter(r=>r===mainRoute).length,2);
  assert.ok(f.calls.includes(refsRoute));
  const colliding=fixture({existing:null,matchingRefs:[ref('refs/tags/'+tag,older)]});
  await assert.rejects(()=>selectWindowsRelease(colliding.input),/WINDOWS_RELEASE_TAG_COLLISION/);
  const bounded=fixture({existing:null,matchingRefs:Array.from({length:100},(_,i)=>ref('refs/tags/'+tag+i,older))});
  await assert.rejects(()=>selectWindowsRelease(bounded.input),/WINDOWS_RELEASE_TAG_INVENTORY/);
  const stale=fixture({existing:null,afterMain:foreign});
  await assert.rejects(()=>selectWindowsRelease(stale.input),/WINDOWS_RELEASE_MAIN_MOVED/);
});

test('retained version validates exact tag, published source, assets and verifier before skipping',async()=>{
  for(const source of [main,older]){
    const f=fixture({existing:release(source)});
    const result=await selectWindowsRelease(f.input);
    assert.equal(result.state,'retain');
    assert.equal(result.sourceSha,source);
    assert.equal(result.releaseMatchesMain,source===main);
    assert.equal(result.immutable,false);
    assert.equal(result.releaseId,17);
    assert.equal(f.verified.length,1);
    assert.equal(f.verified[0].sourceSha,source);
    assert.equal(f.verified[0].zip.digest,sha256(archive));
    assert.equal(f.verified[0].sums.digest,sha256(checksums));
    assert.equal(f.calls.filter(r=>r===tagRoute).length,2);
    assert.equal(f.calls.filter(r=>r===releaseRoute).length,1);
    assert.equal(f.calls.filter(r=>r.includes('/compare/')).length,source===main?0:1);
  }
});

test('malformed, draft, foreign and incomplete releases cannot be treated as retained',async()=>{
  const invalid=[
    [{...release(),draft:true},'DRAFT'],
    [{...release(),prerelease:false},'IDENTITY'],
    [{...release(),target_commitish:'main'},'IDENTITY'],
    [{...release(),published_at:null},'IDENTITY'],
    [{...release(),immutable:undefined},'IDENTITY'],
    [{...release(),assets:[release().assets[0]]},'ASSETS'],
    [{...release(),assets:[...release().assets,asset(103,'extra.exe',archive)]},'ASSETS'],
    [{...release(),assets:[{...release().assets[0],digest:null},release().assets[1]]},'ASSETS'],
    [{...release(),assets:[{...release().assets[0],state:'new'},release().assets[1]]},'ASSETS'],
    [{...release(),assets:[{...release().assets[0],size:512*1024*1024},release().assets[1]]},'ASSETS'],
    [{...release(),assets:[release().assets[0],{...release().assets[1],digest:'sha256:'+'f'.repeat(64)}]},'CHECKSUMS'],
  ];
  for(const [existing,code] of invalid){
    const f=fixture({existing});
    await assert.rejects(()=>selectWindowsRelease(f.input),new RegExp('WINDOWS_RELEASE_'+code));
    assert.equal(f.verified.length,0,code);
  }
  for(const tagRef of [ref('refs/tags/'+tag,foreign),ref('refs/tags/'+tag,main,'tag')]){
    const f=fixture({tagRef});
    await assert.rejects(()=>selectWindowsRelease(f.input),/WINDOWS_RELEASE_TAG_SOURCE/);
    assert.equal(f.verified.length,0);
  }
  const f=fixture({existing:release(older),comparison:{status:'diverged',behind_by:1}});
  await assert.rejects(()=>selectWindowsRelease(f.input),/WINDOWS_RELEASE_LINEAGE/);
  assert.equal(f.verified.length,0);
});

test('provider movement, incomplete inventory, missing verifier and denied reads fail closed',async()=>{
  for(const [options,code] of [
    [{inventory:[release(),release()]},'INVENTORY'],
    [{afterRelease:{...release(),assets:[{...release().assets[0],id:999},release().assets[1]]}},'CHANGED'],
    [{afterTag:ref('refs/tags/'+tag,foreign)},'CHANGED'],
    [{afterMain:foreign},'MAIN_MOVED'],
    [{verifyError:true},'VERIFY'],
    [{verifyResult:false},'VERIFY'],
    [{deniedRoute:listRoute},'PROVIDER'],
  ]){
    const f=fixture(options);
    await assert.rejects(()=>selectWindowsRelease(f.input),new RegExp('WINDOWS_RELEASE_'+code));
  }
  const pages=Object.fromEntries(Array.from({length:7},(_,index)=>{
    const page=index+2;
    return [root+'/releases?per_page=100&page='+page,
      Array.from({length:100},(_,i)=>({id:page*100+i,tag_name:'other-'+page+'-'+i,draft:false}))];
  }));
  const f=fixture({inventory:Array.from({length:100},(_,i)=>({id:100+i,tag_name:'other-1-'+i,draft:false})),extraPages:pages});
  await assert.rejects(()=>selectWindowsRelease(f.input),/WINDOWS_RELEASE_INVENTORY/);
  assert.equal(f.verified.length,0);
});

test('real download adapter checks local bytes before invoking existing provenance and package verifiers',async()=>{
  const temp=mkdtempSync(join(tmpdir(),'booksite-selection-test-'));
  try{
    const f=fixture({existing:release(older)});
    await selectWindowsRelease(f.input);
    const identity=f.verified[0];
    const calls=[];
    const run=(file,args)=>{
      calls.push([file,args]);
      if(args[0]==='release'&&args[1]==='download'){
        assert.equal(file,'gh');
        assert.equal(args[2],tag);
        const directory=args[args.indexOf('--dir')+1];
        assert.ok(existsSync(directory));
        writeFileSync(join(directory,name),archive);
        writeFileSync(join(directory,'SHA256SUMS.txt'),checksums);
      }
      return '';
    };
    assert.equal(await verifyRetainedRelease(identity,{run,tempRoot:temp}),true);
    assert.equal(calls.length,3);
    const provenance=calls[1];
    assert.equal(provenance[0],'gh');
    assert.deepEqual(provenance[1].slice(0,2),['attestation','verify']);
    assert.equal(provenance[1][provenance[1].indexOf('--repo')+1],repo);
    assert.equal(provenance[1][provenance[1].indexOf('--source-digest')+1],older);
    assert.equal(provenance[1][provenance[1].indexOf('--source-ref')+1],'refs/heads/main');
    assert.equal(provenance[1][provenance[1].indexOf('--signer-workflow')+1],repo+'/.github/workflows/booksite-windows.yml');
    assert.ok(provenance[1].includes('--deny-self-hosted-runners'));
    const packageCall=calls[2];
    assert.equal(packageCall[0],'python3');
    assert.deepEqual(packageCall[1].slice(0,2),['desktop/release_package.py','verify']);
    assert.equal(packageCall[1][packageCall[1].indexOf('--source')+1],older);
    assert.deepEqual(readdirSync(temp),[]);
    let called=0;
    await assert.rejects(()=>verifyRetainedRelease(identity,{tempRoot:temp,run:(file,args)=>{
      called++;
      const directory=args[args.indexOf('--dir')+1];
      writeFileSync(join(directory,name),Buffer.alloc(archive.length,0));
      writeFileSync(join(directory,'SHA256SUMS.txt'),checksums);
      return '';
    }}),/WINDOWS_RELEASE_DOWNLOAD_DIGEST/);
    assert.equal(called,1);
    assert.deepEqual(readdirSync(temp),[]);
    await assert.rejects(()=>verifyRetainedRelease(identity,{tempRoot:temp,run:(file,args)=>{
      if(args[0]==='attestation')throw Error('invalid signature');
      return run(file,args);
    }}),/invalid signature/);
    assert.deepEqual(readdirSync(temp),[]);
  }finally{rmSync(temp,{recursive:true,force:true});}
});
