import { createHash } from 'node:crypto';

export const folderManifestName = 'booksite-import-manifest.json';
const schema = 'heaven-booksite/folder-import/v1';
const invalid = () => { const e = new Error('Invalid folder import manifest'); e.code = 'INVALID_FOLDER_MANIFEST'; throw e; };
const memberKey = member => member.path.join('/');
const safeLabel = part => typeof part === 'string' && part.length > 0 &&
  part.length <= 1024 && part !== '.' && part !== '..' && !/[\\/\u0000-\u001f\u007f]/.test(part);

// Metadata is a proposed mapping, not permission to write. The original
// archive remains the source of truth; every declared member is hash-bound.
export function readFolderImportManifest(members) {
  const manifests = members.filter(member => memberKey(member) === folderManifestName);
  if (!manifests.length) return null;
  if (manifests.length !== 1 || manifests[0].bytes.length > 256 * 1024) invalid();
  let data;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifests[0].bytes)); }
  catch { invalid(); }
  const actual = new Map(members.filter(member => memberKey(member) !== folderManifestName)
    .map(member => [memberKey(member), member]));
  if (!data || data.schema !== schema || !Array.isArray(data.files) ||
      data.files.length === 0 || data.files.length !== actual.size || actual.size !== members.length - 1) invalid();
  const entries = new Map(), chapters = new Set();
  for (const row of data.files) {
    if (!row || typeof row.path !== 'string' || !actual.has(row.path) || entries.has(row.path) ||
        typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256) ||
        !Array.isArray(row.originalPath) || !row.originalPath.length || row.originalPath.length > 128 ||
        !row.originalPath.every(safeLabel) || row.originalPath.join('/').length > 4096 ||
        !['chapter', 'reference'].includes(row.role)) invalid();
    const member = actual.get(row.path);
    if (createHash('sha256').update(member.bytes).digest('hex') !== row.sha256) invalid();
    const record = { originalPath: [...row.originalPath], role: row.role };
    if (row.role === 'chapter') {
      if (!Number.isSafeInteger(row.number) || row.number < 0 || row.number > 10000 ||
          chapters.has(row.number) || typeof row.title !== 'string' || !row.title.trim() ||
          row.title.length > 160 || /[\u0000-\u001f\u007f]/.test(row.title)) invalid();
      chapters.add(row.number);
      record.number = row.number;
      record.title = row.title;
    } else if (row.number !== undefined || row.title !== undefined) invalid();
    entries.set(row.path, record);
  }
  return entries;
}
