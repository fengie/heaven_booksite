// Read-only Windows publication selection. The existing publisher owns all
// release/tag writes; a retained version must not silently become a new build.
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO='fengie/heaven_booksite', ROOT='repos/'+REPO;
const VERSION=/^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}$/;
const SHA=/^[a-f0-9]{40}$/, DIGEST=/^[a-f0-9]{64}$/;
const MAX_ARCHIVE_BYTES=256*1024*1024, MAX_SUMS_BYTES=256;
const PAGE_SIZE=100, MAX_PAGES=8;
const positive=n=>Number.isSafeInteger(n)&&n>0;
const record=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const validSha=x=>typeof x==='string'&&SHA.test(x);
const validVersion=x=>typeof x==='string'&&VERSION.test(x);
const validDigest=x=>typeof x==='string'&&DIGEST.test(x);
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const require=(ok,code)=>{if(!ok)throw Error('WINDOWS_RELEASE_'+code);};
const artifactName=tag=>'HeavenBooksite-'+tag+'-win-x64.zip';
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

function releaseAsset(asset,expectedName,maxBytes){
  require(record(asset)&&positive(asset.id)&&asset.name===expectedName&&
    asset.state==='uploaded'&&positive(asset.size)&&asset.size<=maxBytes&&
    typeof asset.digest==='string'&&asset.digest.startsWith('sha256:')&&
    validDigest(asset.digest.slice(7)),'ASSETS');
  return Object.freeze({id:asset.id,name:asset.name,size:asset.size,digest:asset.digest.slice(7)});
}
function releaseIdentity(release,version){
  const tag='v'+version;
  require(record(release)&&release.draft!==true,'DRAFT');
  require(positive(release.id)&&release.tag_name===tag&&release.draft===false&&
    release.prerelease===true&&typeof release.immutable==='boolean'&&validSha(release.target_commitish)&&
    typeof release.published_at==='string'&&Number.isFinite(Date.parse(release.published_at)),'IDENTITY');
  require(Array.isArray(release.assets)&&release.assets.length===2,'ASSETS');
  const name=artifactName(tag);
  const archives=release.assets.filter(a=>a?.name===name);
  const checksums=release.assets.filter(a=>a?.name==='SHA256SUMS.txt');
  require(archives.length===1&&checksums.length===1,'ASSETS');
  const zip=releaseAsset(archives[0],name,MAX_ARCHIVE_BYTES);
  const sums=releaseAsset(checksums[0],'SHA256SUMS.txt',MAX_SUMS_BYTES);
  require(zip.id!==sums.id,'ASSETS');
  // The existing package producer writes one exact ASCII checksum line.
  const expectedSums=Buffer.from(zip.digest+'  '+zip.name+'\n','ascii');
  require(sums.size===expectedSums.length&&sums.digest===sha256(expectedSums),'CHECKSUMS');
  return Object.freeze({version,tag,releaseId:release.id,sourceSha:release.target_commitish,
    immutable:release.immutable,publishedAt:release.published_at,zip,sums});
}
function commitRef(row,name){
  return record(row)&&row.ref===name&&row.object?.type==='commit'&&validSha(row.object.sha)
    ?row.object.sha:null;
}
function ancestorProof(row,path,older){
  return record(row)&&row.url==='https://api.github.com/'+path&&
    !Object.hasOwn(row,'files')&&row.base_commit?.sha===older&&row.merge_base_commit?.sha===older&&
    row.status==='ahead'&&row.behind_by===0&&positive(row.ahead_by);
}
async function releaseInventory(read){
  const rows=[],ids=new Set(),tags=new Set();
  for(let page=1;page<=MAX_PAGES;page++){
    const batch=await read(ROOT+'/releases?per_page='+PAGE_SIZE+'&page='+page);
    require(Array.isArray(batch)&&batch.length<=PAGE_SIZE,'INVENTORY');
    for(const row of batch){
      require(record(row)&&positive(row.id)&&typeof row.tag_name==='string'&&
        row.tag_name.length>0&&row.tag_name.length<=256&&typeof row.draft==='boolean'&&
        !ids.has(row.id)&&!tags.has(row.tag_name),'INVENTORY');
      rows.push(row);ids.add(row.id);tags.add(row.tag_name);
    }
    if(batch.length<PAGE_SIZE)return rows;
  }
  throw Error('WINDOWS_RELEASE_INVENTORY');
}

export async function selectWindowsRelease({version,source,read,verifyRetained}={}){
  require(validVersion(version)&&validSha(source)&&typeof read==='function'&&
    typeof verifyRetained==='function','INPUT');
  const get=async route=>{
    try{return await read(route);}
    catch{throw Error('WINDOWS_RELEASE_PROVIDER');}
  };
  const requireMain=async()=>{
    const current=commitRef(await get(ROOT+'/git/ref/heads/main'),'refs/heads/main');
    require(current===source,'MAIN_MOVED');
  };
  await requireMain();
  const tag='v'+version,tagName='refs/tags/'+tag;
  const release=(await releaseInventory(get)).find(row=>row.tag_name===tag);
  if(!release){
    // A provider 404 alone does not establish that a tag/release is absent.
    // Read a bounded matching-ref inventory and let the publisher recheck.
    const refs=await get(ROOT+'/git/matching-refs/tags/'+tag+'?per_page=100');
    require(Array.isArray(refs)&&refs.length<PAGE_SIZE&&refs.every(row=>
      record(row)&&typeof row.ref==='string'&&row.ref.startsWith(tagName)&&
      validSha(row.object?.sha)&&['commit','tag'].includes(row.object.type))&&
      new Set(refs.map(row=>row.ref)).size===refs.length,'TAG_INVENTORY');
    require(!refs.some(row=>row.ref===tagName),'TAG_COLLISION');
    await requireMain();
    return Object.freeze({state:'build',version,sourceSha:source});
  }
  const retained=releaseIdentity(release,version);
  const tagRoute=ROOT+'/git/ref/tags/'+tag;
  const boundTag=commitRef(await get(tagRoute),tagName);
  require(boundTag===retained.sourceSha,'TAG_SOURCE');
  const releaseMatchesMain=retained.sourceSha===source;
  if(!releaseMatchesMain){
    const path=ROOT+'/compare/'+retained.sourceSha+'...'+source;
    require(ancestorProof(await get(path+'?per_page=1&page=2'),path,retained.sourceSha),'LINEAGE');
  }
  try{require(await verifyRetained(retained)===true,'VERIFY');}
  catch{throw Error('WINDOWS_RELEASE_VERIFY');}
  // Reconcile the same release and tag after the download/verification.
  // An older canonical release stays available but is not a current-main build.
  let after;
  try{after=releaseIdentity(await get(ROOT+'/releases/tags/'+tag),version);}
  catch{throw Error('WINDOWS_RELEASE_CHANGED');}
  require(same(retained,after)&&commitRef(await get(tagRoute),tagName)===boundTag,'CHANGED');
  await requireMain();
  return Object.freeze({state:'retain',version,sourceSha:retained.sourceSha,
    releaseId:retained.releaseId,immutable:retained.immutable,releaseMatchesMain});
}

function runCommand(file,args,{timeout=30_000}={}){
  try{
    return execFileSync(file,args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],
      timeout,maxBuffer:4*1024*1024,windowsHide:true,env:{...process.env,GH_HOST:'github.com',GH_PROMPT_DISABLED:'1'}});
  }catch{throw Error('WINDOWS_RELEASE_COMMAND_FAILED');}
}
function readGitHub(route){
  const args=['api','--hostname','github.com','--method','GET',route];
  // Release prose/other untrusted fields are unnecessary for this decision.
  const fields='{id,tag_name,draft,prerelease,immutable,target_commitish,published_at,assets:(.assets|if type=="array" then map({id,name,size,state,digest}) else null end)}';
  if(route.startsWith(ROOT+'/releases?'))args.push('--jq','map('+fields+')');
  if(route.startsWith(ROOT+'/releases/tags/'))args.push('--jq',fields);
  return JSON.parse(runCommand('gh',args));
}
async function verifyLocalAsset(directory,asset){
  const file=join(directory,asset.name);
  const stat=lstatSync(file);
  require(stat.isFile()&&!stat.isSymbolicLink()&&stat.size===asset.size,'DOWNLOAD_SIZE');
  const hash=createHash('sha256');
  let total=0;
  for await(const chunk of createReadStream(file)){
    total+=chunk.length;
    require(total<=asset.size,'DOWNLOAD_SIZE');
    hash.update(chunk);
  }
  require(total===asset.size,'DOWNLOAD_SIZE');
  require(hash.digest('hex')===asset.digest,'DOWNLOAD_DIGEST');
}
export async function verifyRetainedRelease(identity,{run=runCommand,tempRoot=process.env.RUNNER_TEMP}={}){
  require(record(identity)&&validVersion(identity.version)&&identity.tag==='v'+identity.version&&
    validSha(identity.sourceSha)&&typeof run==='function'&&typeof tempRoot==='string'&&tempRoot.length>0,
    'VERIFY_INPUT');
  for(const [asset,name,limit] of [[identity.zip,artifactName(identity.tag),MAX_ARCHIVE_BYTES],
    [identity.sums,'SHA256SUMS.txt',MAX_SUMS_BYTES]]){
    require(record(asset)&&asset.name===name&&positive(asset.size)&&asset.size<=limit&&validDigest(asset.digest),
      'VERIFY_INPUT');
  }
  // Download only the two validated asset names into a private, owned temporary
  // directory. No archive extraction or executable invocation is involved.
  const directory=mkdtempSync(join(tempRoot,'booksite-retained-release-'));
  try{
    await run('gh',['release','download',identity.tag,'--repo','github.com/'+REPO,
      '--dir',directory,'--pattern',identity.zip.name,'--pattern',identity.sums.name],{timeout:120_000});
    require(same(readdirSync(directory).sort(),[identity.zip.name,identity.sums.name].sort()),'DOWNLOAD_INVENTORY');
    await verifyLocalAsset(directory,identity.zip);
    await verifyLocalAsset(directory,identity.sums);
    // Verify the signed archive first, before parsing its ZIP inventory.
    await run('gh',['attestation','verify',join(directory,identity.zip.name),'--repo',REPO,
      '--hostname','github.com','--source-digest',identity.sourceSha,'--source-ref','refs/heads/main',
      '--signer-workflow',REPO+'/.github/workflows/booksite-windows.yml','--deny-self-hosted-runners'],
      {timeout:90_000});
    await run('python3',['desktop/release_package.py','verify','--product','HeavenBooksite',
      '--version',identity.version,'--source',identity.sourceSha,'--output',directory],{timeout:90_000});
    return true;
  }finally{rmSync(directory,{recursive:true,force:true});}
}

async function main(){
  const [version,...extra]=process.argv.slice(2),source=process.env.GITHUB_SHA;
  require(extra.length===0&&validVersion(version)&&validSha(source)&&process.env.GITHUB_REPOSITORY===REPO&&
    process.env.GITHUB_REF==='refs/heads/main'&&process.env.GITHUB_EVENT_NAME==='push','INPUT');
  require(runCommand('git',['rev-parse','HEAD']).trim()===source,'CHECKOUT');
  const result=await selectWindowsRelease({version,source,read:readGitHub,verifyRetained:verifyRetainedRelease});
  if(result.state==='build')process.stdout.write(result.version+'\n');
  else process.stderr.write('Retained verified Windows preview '+result.version+' at '+result.sourceSha+
    '; current main: '+result.releaseMatchesMain+'; provider immutable: '+result.immutable+'.\n');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  main().catch(error=>{
    const code=typeof error?.message==='string'&&/^WINDOWS_RELEASE_[A-Z_]+$/.test(error.message)
      ?error.message:'WINDOWS_RELEASE_SELECTION_FAILED';
    process.stderr.write(code+': refusing publication selection; reconcile the existing release.\n');
    process.exitCode=1;
  });
}
