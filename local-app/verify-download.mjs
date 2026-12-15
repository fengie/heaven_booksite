import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, open, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const repo = 'fengie/heaven_booksite';
const zip = 'BooksiteLocal-win-x64.zip';
const sums = 'SHA256SUMS.txt';
const url = 'https://github.com/' + repo + '/releases/latest/download/';
const run = args => execFileSync('gh', args, {encoding: 'utf8', timeout: 90000, stdio: ['ignore', 'pipe', 'pipe']});

function snapshot(gh) {
  const api = path => JSON.parse(gh(['api', '--hostname', 'github.com', 'repos/' + repo + '/' + path]));
  const release = api('releases/latest');
  const sha = release.target_commitish;
  if (!/^[a-f0-9]{40}$/.test(sha) || release.tag_name !== 'local-' + sha ||
      release.draft || release.prerelease || api('git/ref/tags/local-' + sha).object.sha !== sha ||
      api('commits/main').sha !== sha) throw Error('Latest release, tag and main disagree. Check publication on #96.');
  const assets = [zip, sums].map(name => {
    const matches = release.assets.filter(asset => asset.name === name);
    const asset = matches[0];
    if (matches.length !== 1 || asset.state !== 'uploaded' || !Number.isSafeInteger(asset.size) ||
        asset.size <= 0 || asset.size > (name === zip ? 512 * 1024 ** 2 : 4096) ||
        !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) throw Error('Invalid release metadata for ' + name);
    return {name, id: asset.id, size: asset.size, digest: asset.digest};
  });
  return {sha, release: release.id, assets};
}

export async function verifyDownload({gh = run, download = fetch} = {}) {
  const before = snapshot(gh);
  const {sha, assets} = before;
  const readme = JSON.parse(gh(['api', '--hostname', 'github.com', 'repos/' + repo + '/contents/README.md?ref=' + sha]));
  if (!Buffer.from(readme.content, 'base64').toString().includes('](' + url + zip + ')'))
    throw Error('README is missing the stable Windows download.');
  const dir = await mkdtemp(join(tmpdir(), 'booksite-check-'));
  const file = join(dir, zip);
  let output;
  try {
    for (const asset of assets) {
      const response = await download(url + asset.name, {signal: AbortSignal.timeout(120000)});
      if (!response.ok || !response.body) throw Error('Download failed for ' + asset.name + ' HTTP ' + response.status);
      const hash = createHash('sha256');
      let bytes = 0;
      async function* checked() {
        for await (const chunk of response.body) {
          bytes += chunk.length;
          if (bytes > asset.size) throw Error('Oversize download for ' + asset.name);
          hash.update(chunk);
          yield chunk;
        }
        if (bytes !== asset.size || 'sha256:' + hash.digest('hex') !== asset.digest)
          throw Error('Size or digest mismatch for ' + asset.name);
      }
      if (asset.name === zip) {
        output = await open(file, 'wx', 0o600);
        try { await output.writeFile(checked()); }
        finally { await output.close(); }
      } else {
        const chunks = [];
        for await (const chunk of checked()) chunks.push(chunk);
        if (Buffer.concat(chunks).toString().trimEnd() !== assets[0].digest.slice(7) + '  ' + zip)
          throw Error('Published checksum disagrees with ZIP.');
      }
    }
    gh(['attestation', 'verify', file, '-R', repo, '--source-digest', sha, '--source-ref', 'refs/heads/main',
      '--signer-workflow', repo + '/.github/workflows/booksite-local.yml']);
    if (JSON.stringify(snapshot(gh)) !== JSON.stringify(before)) throw Error('Release changed during verification.');
    return {source: sha, bytes: assets[0].size, digest: assets[0].digest, attested: true};
  } finally {
    if (output) await unlink(file);
    await rmdir(dir);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { console.log(JSON.stringify(await verifyDownload())); }
  catch (error) {
    console.error('ERROR verifying Booksite Local download.', error.message);
    process.exitCode = 1;
  }
}
