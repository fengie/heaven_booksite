import { createHash, randomBytes } from 'node:crypto';
import { createDriveAuthorization, googleCallbackUri, parseGoogleWebClient } from './google-authorization.mjs';
import { createGoogleDriveSource } from './google-drive.mjs';
import { createNativeBinaryExtractors, unpackFolderExport } from './binary-extractors.mjs';
import { extractDocumentSource } from './extract-text.mjs';
import { folderManifestName, readFolderImportManifest } from './folder-manifest.mjs';
import { maxManuscriptLength, maxManuscriptBytes, maxManuscriptChapters, planManuscript } from '../manuscript-import.mjs';
import { validSlug, validEditionDigest, editionDigest } from '../store.mjs';
import { layout } from '../view.mjs';

const ROUTE = '/studio/novels?view=bulk-sources';
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_FILES = 128;
const MAX_SECTIONS = 256;
const MAX_TEXT = 2_000_000;
// The browser submits every section's fields. A 160-unit title can occupy
// up to 1,440 bytes after UTF-8 percent encoding.
const MAX_REVIEW_FORM_BYTES = 512 * 1024;
const TTL = 15 * 60 * 1000;
const TEMP_CONFIG_TTL = 2 * 60 * 60 * 1000;
const PERSONAL_SETUP_URL = 'https://console.cloud.google.com/auth/overview/personal';
const idPattern = /^[a-f0-9]{48}$/;
const folderType = 'application/vnd.google-apps.folder';
const safe = value => String(value ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
// Preserve Origin on same-origin form submissions for the existing CSRF guard.
const noStore = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin' };
const errorCode = err => typeof err?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(err.code)
  ? err.code : 'IMPORT_FAILED';
function fail(code) { const error = new Error(code); error.code = code; throw error; }
function scalar(form, key) {
  const values = form?.getAll(key) ?? [];
  return values.length === 1 && typeof values[0] === 'string' ? values[0] : null;
}
function sourceName(name) {
  if (typeof name !== 'string' || !name || name.length > 1024 || /[\u0000-\u001F\u007F]/.test(name)) fail('INVALID_SOURCE_NAME');
  return name;
}
function driveId(input) {
  if (/^[A-Za-z0-9_-]{1,256}$/.test(input)) return input;
  const url = URL.parse(input);
  if (!url || url.protocol !== 'https:' || url.username || url.password ||
      !['docs.google.com', 'drive.google.com'].includes(url.hostname) || url.port) fail('INVALID_DRIVE_SELECTION');
  const path = url.pathname.split('/').filter(Boolean);
  let id;
  const i = path.findIndex(part => part === 'folders' || part === 'd');
  if (i >= 0) id = path[i + 1];
  else if (url.hostname === 'drive.google.com' && url.pathname === '/open') id = url.searchParams.get('id');
  if (!id || !/^[A-Za-z0-9_-]{1,256}$/.test(id)) fail('INVALID_DRIVE_SELECTION');
  return id;
}

function propose(section, name) {
  if (!section.text.trim()) return { plan: null, title: '', number: '' };
  const plan = planManuscript(section.text);
  if (!plan.problem) return { plan, title: '', number: '' };
  // A clearly numbered filename is a suggestion, not an automatic write.
  const match = /^(?:chapter[ _-]+)([0-9]{1,5})(?:[ .:_-]+(.+))?$/i.exec(name.replace(/\.[a-z0-9]+$/i, ''));
  return { plan: null, number: match && Number(match[1]) <= 10000 ? String(Number(match[1])) : '',
    title: match?.[2]?.slice(0, 160) ?? '' };
}

function makePlan(batch, form, defaults = false) {
  const chapters = [];
  const mappings = [];
  const values = {};
  const used = new Set();
  const proposals = batch.files.flatMap(file => file.sections.map((section, index) => {
    const id = file.id + '-' + index;
    const proposed = propose(section, section.path?.at(-1) ?? file.metadata.name);
    const mapping = file.metadata.importMapping;
    const mappedChapter = mapping?.role === 'chapter' && !file.problem &&
      file.sections.length === 1 && section.text.trim().length > 0 && section.text.trim().length <= 180000;
    if (mappedChapter) {
      proposed.number = String(mapping.number);
      proposed.title = mapping.title;
    }
    // Equal source bytes do not erase two distinct prepared chapter mappings.
    const duplicateReference = Boolean(file.duplicateOf && !mappedChapter);
    const defaultNumbers = duplicateReference || file.problem ? [] : mapping
      ? (mappedChapter ? [mapping.number] : [])
      : (proposed.plan?.chapters.map(({ chapter }) => chapter.number) ?? []);
    return { id, section, file, ...proposed, mappedChapter, duplicateReference, defaultNumbers };
  }));
  const numberCounts = new Map();
  for (const p of proposals)
    for (const n of p.defaultNumbers) numberCounts.set(n, (numberCounts.get(n) ?? 0) + 1);
  for (const p of proposals) {
    const defaultUse = p.defaultNumbers.length > 0 &&
      p.defaultNumbers.every(n => numberCounts.get(n) === 1);
    const use = defaults ? Boolean(defaultUse) : scalar(form, 'use-' + p.id) === 'yes';
    const number = defaults ? p.number : scalar(form, 'number-' + p.id) ?? '';
    const title = defaults ? p.title : scalar(form, 'title-' + p.id) ?? '';
    values[p.id] = { use, number, title };
    mappings.push({ ...p, conflict: p.defaultNumbers.some(n => numberCounts.get(n) > 1) });
  }
  for (const p of proposals) {
    const { use, number, title } = values[p.id];
    if (!use) continue;
    if (p.duplicateReference || !p.section.text.trim()) return { values, mappings, problem: 'Duplicate or empty sources must remain references.' };
    let items;
    if (number !== '') {
      if (!/^(0|[1-9][0-9]{0,4})$/.test(number) || Number(number) > 10000 ||
          /[\r\n\u0000-\u001F\u007F]/.test(title) || title.length > 160)
        return { values, mappings, problem: 'Use a chapter number from 0 through 10000 and a short single-line title.' };
      const n = Number(number);
      const body = p.section.text.trim();
      if (!body || body.length > 180000)
        return { values, mappings, problem: 'A single chapter must have 1–180000 characters.' };
      items = [{ number: n, slug: n ? 'chapter-' + n : 'prologue',
        title: title.trim() || (n ? 'Chapter ' + n : 'Prologue'), body }];
    } else {
      if (!p.plan) return { values, mappings, problem: 'Assign a chapter number or keep this section as a reference.' };
      items = p.plan.chapters.map(item => item.chapter);
    }
    for (const chapter of items) {
      if (used.has(chapter.number)) return { values, mappings, problem: 'Chapter numbers conflict. Keep an alternative as a reference or assign a different number.' };
      used.add(chapter.number);
      chapters.push({ chapter, source: { file: p.file.id, section: p.section.id } });
    }
  }
  chapters.sort((a, b) => a.chapter.number - b.chapter.number);
  if (chapters.length > maxManuscriptChapters) return { values, mappings, problem: 'Too many chapters for one import.' };
  let line = 1;
  const parts = [];
  const records = chapters.map(({ chapter, source }) => {
    const heading = chapter.number === 0 ? '# Prologue: ' + chapter.title : '# Chapter ' + chapter.number + ': ' + chapter.title;
    const part = heading + '\n\n' + chapter.body;
    const lines = part.split('\n').length;
    const range = { headingLine: line, lastLine: line + lines - 1 };
    parts.push(part);
    line += lines + 1;
    return { chapter, range, source };
  });
  const source = parts.join('\n\n');
  if (source.length > maxManuscriptLength || Buffer.byteLength(source) > maxManuscriptBytes)
    return { values, mappings, problem: 'Selected chapters exceed the manuscript limit; import fewer chapters in one edition.' };
  return { values, mappings, plan: { source, chapters: records } };
}

function sourceLabel(file) {
  return Array.isArray(file.metadata.path) ? file.metadata.path.join(' / ') : file.metadata.name;
}
function statusText(file) {
  return [file.problem, file.duplicateOf ? 'Duplicate of ' + file.duplicateOf : null,
    ...file.warnings].filter(Boolean).join(' · ') || 'Ready';
}
function renderBatch(batch, navigation, input = {}, result = makePlan(batch, null, true), proof = null, problem = null) {
  // The full source list stays visible on every preview or validation failure.
  const defaults = makePlan(batch, null, true);
  const maps = defaults.mappings;
  const values = { ...defaults.values, ...result.values };
  const rows = batch.files.map(file => '<li><strong>' + safe(sourceLabel(file)) + '</strong><p>' +
    safe(statusText(file)) + '</p><p>' + (file.raw ? 'Original retained on commit.' : 'No original bytes retrieved.') + '</p>' +
    maps.filter(p => p.file.id === file.id).map(p => {
      const v = values[p.id] ?? { use: false, number: '', title: '' };
      const disabled = p.duplicateReference || !p.section.text.trim();
      return '<fieldset><legend>' + safe(p.section.path?.join(' / ') ?? 'Body') + '</legend>' +
        '<p>' + (p.mappedChapter ? 'Prepared chapter mapping' : p.file.metadata.importMapping?.role === 'reference' ? 'Prepared reference mapping' : p.plan ? p.plan.chapters.length + ' detected chapter(s)' : 'Unclassified source') +
        (p.conflict ? ' — overlaps another chapter number' : '') + '</p>' +
        '<label><input type="checkbox" name="use-' + p.id + '" value="yes"' +
        (v.use && !disabled ? ' checked' : '') + (disabled ? ' disabled' : '') +
        '> Include as chapter text</label><label>Single-chapter number (optional)<input type="number" min="0" max="10000" name="number-' +
        p.id + '" value="' + safe(v.number) + '"></label><label>Single-chapter title<input name="title-' + p.id +
        '" maxlength="160" value="' + safe(v.title) + '"></label><details><summary>Extracted text</summary><textarea rows="8" readonly>\n' +
        safe(p.section.text) + '</textarea></details></fieldset>';
    }).join('') + '</li>').join('');
  const plan = proof ? result.plan : null;
  return layout('Review imported documents', '<section class="studio"><p><a href="' + ROUTE + '">← Import documents</a></p>' +
    '<h1>Review imported documents</h1>' + (batch.recoveryProof ? '' :
      '<p>Nothing has been saved. Unselected sections stay as private references. Originals never overwrite an existing novel.</p>') +
    (problem ? '<p role="alert" class="notice">' + safe(problem) + '</p>' : '') +
    '<form method="post" action="' + ROUTE + '&amp;action=review"><input type="hidden" name="batch" value="' + batch.id + '">' +
    '<label>New novel or edition slug<input name="slug" required maxlength="96" pattern="[a-z0-9]+(-[a-z0-9]+)*" value="' + safe(input.slug) + '"></label>' +
    '<label>Title<input name="title" required maxlength="160" value="' + safe(input.title) + '"></label>' +
    '<label>Synopsis<textarea name="synopsis" rows="4" maxlength="1500">' + safe(input.synopsis) + '</textarea></label>' +
    '<h2>Sources (' + batch.files.length + ')</h2><ol>' + rows + '</ol><button class="button" name="action" value="preview">Preview private import</button>' +
    (plan ? '<h2>Proposed chapters (' + plan.chapters.length + ')</h2><ol>' + plan.chapters.map(({ chapter }) =>
      '<li><details><summary>' + safe(chapter.number + ' · ' + chapter.title) + '</summary><textarea readonly rows="8">\n' +
      safe(chapter.body) + '</textarea></details></li>').join('') + '</ol>' +
      '<p>All retrieved originals and reference sections will be retained. No chapter will be published.</p>' +
      (batch.files.some(file => file.problem) ? '<label><input type="checkbox" name="acknowledge" value="yes"> I reviewed unavailable or failed extractions and accept this partial import.</label>' : '') +
      '<input type="hidden" name="proof" value="' + proof + '"><button class="button primary" name="action" value="commit">' +
      (batch.recoveryProof ? 'Verify the saved edition' : 'Create private edition and retain sources') + '</button>' : '') +
    '</form><form method="post" action="' + ROUTE + '&amp;action=cancel"><input type="hidden" name="batch" value="' +
    batch.id + '"><button class="button" type="submit">Cancel import</button></form></section>', navigation, true);
}

function browseHref(folder, page) {
  const params = new URLSearchParams({ view: 'bulk-sources', folder });
  if (page) params.set('page', page);
  return '/studio/novels?' + safe(params.toString());
}
function renderStart(navigation, auth, connected, { listing, folder = 'root', problem, connectUrl,
  callbackUri, temporary = false, setupAllowed = false } = {}) {
  const setup = setupAllowed && callbackUri ? '<details><summary>Set up one-time Google authorization</summary>' +
    '<p>Create a personal-use Web application client using your author Google account. Google Personal mode is restricted to the account that creates it.</p>' +
    '<p><a href="' + PERSONAL_SETUP_URL + '" rel="noopener noreferrer">Open Google Personal mode setup</a>. Enable Google Drive API and Google Docs API.</p>' +
    '<label>Authorized redirect URI<input readonly value="' + safe(callbackUri) + '"></label>' +
    '<form method="post" enctype="multipart/form-data" action="/studio/novels?view=drive-setup">' +
    '<p>Upload the downloaded Web client JSON directly here. The client and access tokens remain in server memory only, for at most two hours or until restart or explicit removal. Never paste credentials into chat or GitHub.</p>' +
    '<label>OAuth client JSON<input type="file" name="oauth" required accept=".json,application/json"></label>' +
    '<button class="button">Load client and connect</button></form></details>' : '';
  const clearSetup = temporary ? '<form method="post" action="/studio/novels?view=drive-clear-setup">' +
    '<p>Temporary migration client loaded in memory.</p><button class="button">Remove temporary Google client</button></form>' : '';
  const browse = listing ? '<h3>Select files or folders</h3><p><a href="' + browseHref('root') + '">My Drive root</a></p>' +
    '<form method="post" action="' + ROUTE + '&amp;action=stage-drive"><ul>' +
    listing.entries.map(file => '<li><label><input type="checkbox" name="selected" value="' + safe(file.id) + '">' +
      safe(file.name) + (file.mimeType === folderType ? ' (folder)' : '') + '</label>' +
      (file.mimeType === folderType ? ' <a href="' + browseHref(file.id) + '">Browse folder</a>' : '') + '</li>').join('') +
    '</ul>' + (listing.nextPageToken ? '<p><a href="' + browseHref(folder, listing.nextPageToken) + '">Next page</a></p>' : '') +
    '<label>Additional file or folder links / IDs<textarea name="roots" rows="3"></textarea></label>' +
    '<button class="button primary" type="submit">Review selected Drive sources</button></form>' : '';
  return layout('Import documents', '<section class="studio"><p><a href="/studio/novels">← Manage novels</a></p><h1>Import documents</h1>' +
    '<p>Import a batch of existing manuscripts and reference documents into a new private edition. Preview everything before saving. Up to 128 sources and 64 MiB per batch; 16 MiB per file or expanded ZIP folder.</p>' +
    (problem ? '<p class="notice" role="alert">' + safe(problem) + '</p>' : '') +
    '<form method="post" enctype="multipart/form-data" action="' + ROUTE + '&amp;action=stage-local">' +
    '<h2>Upload local files</h2><label>Documents<input type="file" name="files" multiple required accept=".pdf,.docx,.epub,.txt,.md,.markdown,.zip"></label>' +
    '<p>For an entire Drive folder, download it as a ZIP and upload that archive directly, without connecting an account. Folder paths and the original ZIP are retained.</p><button type="submit" class="button primary">Review uploaded files</button></form>' +
    '<h2>Google Drive</h2>' +
    (connectUrl ? '<p><a class="button primary" rel="noreferrer noopener" href="' + safe(connectUrl) + '">Continue to Google in this browser</a></p><p>Start and finish the connection in your ordinary system browser; imported editions appear in the desktop app too.</p>' :
      auth.desktop && !connected ? '<p>Choose Google Drive in the desktop toolbar. Sign in through your system browser for read-only access.</p>' :
      !auth.enabled ? '<p>Google Drive connection is not configured on this server. Local uploads still work.</p>' + setup :
      connected ? '<p>Connected for this short-lived browser session. Drive is read-only.</p><p><a href="' + browseHref('root') + '">Browse Google Drive</a></p>' +
        '<form method="post" action="' + ROUTE + '&amp;action=stage-drive"><label>Paste one or more Google Docs / Drive file or folder links<textarea name="roots" rows="4" required></textarea></label>' +
        '<button class="button">Review Drive sources</button></form>' + browse +
        '<form method="post" action="/studio/novels?view=drive-disconnect"><button class="button">Disconnect</button></form>' :
      '<form method="post" action="/studio/novels?view=drive-connect"><p>Google will ask for read-only Drive access. No refresh token is retained. Use a regular browser for sign-in.</p><button class="button">Connect Google Drive</button></form>') +
    clearSetup + '</section>', navigation, true);
}

export function renderImportedSources(novel, manifest, navigation) {
  const editor = '/studio/novels/' + novel.slug;
  return layout('Imported sources', '<section class="studio"><p><a href="' + editor + '">← Author studio</a></p><h1>Imported sources</h1>' +
    '<p>Original snapshots and extracted references. These records are private and independent of published chapters.</p>' +
    '<div class="index-search" data-source-search hidden><label for="source-find">Find in imported sources</label>' +
    '<input type="search" id="source-find" autocomplete="off" spellcheck="false" placeholder="File name, heading or passage">' +
    '<p role="status"></p><button type="button" disabled>Next passage</button></div><ol data-source-list>' +
    manifest.files.map(file => '<li><strong>' + safe(sourceLabel(file)) + '</strong><p>' + safe(statusText(file)) + '</p>' +
      (file.hasOriginal ? '<p><a href="' + editor + '?view=bulk-import-original&amp;source=' + safe(file.id) + '">Download original snapshot</a></p>' : '') +
      file.sections.map(section => '<details><summary>' + safe(section.path?.join(' / ') ?? 'Body') + '</summary><textarea rows="12" readonly>\n' +
        safe(section.text) + '</textarea>' + (section.ancillary ?? []).map(part => '<details><summary>' + safe(part.type + ' · ' + part.id) +
        '</summary><textarea rows="6" readonly>\n' + safe(part.text) + '</textarea></details>').join('') + '</details>').join('') + '</li>').join('') +
    '</ol></section>', navigation, true);
}

// A bounded ephemeral preview is never persisted until an explicit author
// commit uses the existing atomic novel import. Restart/cancel discards previews,
// not original source files. No task, background sync or provider write occurs.
export function createBulkWorkspace({ origin, clientId, clientSecret, deviceDrive, fetchImpl = globalThis.fetch,
  binaryExtractors = createNativeBinaryExtractors(), now = Date.now } = {}) {
  const configuredAuth = deviceDrive ?? createDriveAuthorization({ origin, clientId, clientSecret, fetchImpl, now });
  const hostConfigured = Boolean(clientId || clientSecret);
  const callbackUri = googleCallbackUri(origin);
  let temporaryAuth = null;
  function activeAuth() {
    if (temporaryAuth && temporaryAuth.expires <= now()) temporaryAuth = null;
    return temporaryAuth?.auth ?? configuredAuth;
  }
  function startOptions(options) {
    return { callbackUri, setupAllowed: !hostConfigured && !temporaryAuth && Boolean(callbackUri),
      temporary: Boolean(temporaryAuth), ...options };
  }
  const batches = new Map();
  let staging = false;
  function sweep() {
    for (const [id, batch] of batches) if (!batch.committing && batch.expires <= now()) batches.delete(id);
  }
  async function collect(items) {
    const files = [], seen = new Map();
    let bytes = 0, text = 0, sections = 0;
    for await (const item of items) {
      if (files.length >= MAX_FILES) fail('IMPORT_FILE_LIMIT');
      const id = 'source-' + (files.length + 1);
      const metadata = { ...item.metadata, name: sourceName(item.metadata?.name) };
      const file = { id, metadata, raw: null, originalKind: null, sourceDigest: null,
        sections: [], warnings: [], problem: item.problem ?? null, duplicateOf: null };
      if (item.source) {
        const raw = item.source.kind === 'google-docs'
          ? Buffer.from(JSON.stringify(item.source.document), 'utf8') : Buffer.from(item.source.bytes);
        if (raw.length > MAX_FILE_BYTES || (bytes += raw.length) > MAX_BYTES) fail('IMPORT_BYTE_LIMIT');
        file.raw = raw;
        file.originalKind = item.source.kind;
        file.sourceDigest = hash(raw);
        file.duplicateOf = seen.get(file.sourceDigest) ?? null;
        if (!file.duplicateOf) seen.set(file.sourceDigest, id);
        if (item.folderExport === true) {
          file.format = 'zip';
          file.warnings = ['FOLDER_EXPORT_ORIGINAL_RETAINED'];
        } else {
          try {
            const projection = await extractDocumentSource(item.source, { binaryExtractors });
            file.sections = metadata.origin === 'local-zip'
              ? projection.sections.map(section => ({ ...section, path: [metadata.name] }))
              : projection.sections;
            file.warnings = projection.warnings;
            file.format = projection.format;
          } catch (error) { file.problem = errorCode(error); }
        }
        if (metadata.importMapping?.role === 'chapter' && !file.problem &&
            (file.sections.length !== 1 || !file.sections[0].text.trim() || file.sections[0].text.trim().length > 180000))
          file.problem = 'FOLDER_MANIFEST_CHAPTER_UNMAPPED';
        sections += file.sections.length;
        text += file.sections.reduce((sum, part) => sum + part.text.length +
          (part.ancillary ?? []).reduce((n, p) => n + p.text.length, 0), 0);
        if (sections > MAX_SECTIONS || text > MAX_TEXT) fail('IMPORT_TEXT_LIMIT');
      }
      files.push(file);
    }
    if (!files.length) fail('EMPTY_IMPORT');
    return { id: randomBytes(24).toString('hex'), expires: now() + TTL, files, committing: false };
  }
  async function* localItems(request, readBytes) {
    const contentType = request.headers['content-type'];
    if (typeof contentType !== 'string' || contentType.split(';')[0] !== 'multipart/form-data') fail('INVALID_UPLOAD');
    const data = await readBytes(request, MAX_BYTES + 256 * 1024);
    if (!data) fail('IMPORT_BYTE_LIMIT');
    const form = await new Response(data, { headers: { 'Content-Type': contentType } }).formData().catch(() => null);
    if (!form || [...form.keys()].some(key => key !== 'files')) fail('INVALID_UPLOAD');
    const files = form.getAll('files');
    if (!files.length || files.length > MAX_FILES || files.some(file => !(file instanceof File))) fail('INVALID_UPLOAD');
    for (const file of files) {
      if (file.size > MAX_FILE_BYTES) fail('IMPORT_FILE_LIMIT');
      const metadata = { name: sourceName(file.name), mimeType: file.type || 'application/octet-stream', origin: 'local' };
      const bytes = Buffer.from(await file.arrayBuffer());
      const source = { kind: 'binary', metadata, bytes };
      if (!/\.zip$/i.test(metadata.name)) {
        yield { metadata, source };
        continue;
      }
      // Validate the entire archive before staging any of its entries. Never
      // expand a nested ZIP. The exact outer ZIP remains privately recoverable.
      const members = await unpackFolderExport(bytes);
      const manifest = readFolderImportManifest(members);
      yield { metadata, source, folderExport: true };
      const archiveDigest = hash(bytes);
      // Mapped chapters precede references, so an exact duplicate reference
      // cannot displace the explicitly selected chapter's retained source.
      const ordered = manifest ? members.filter(m => m.path.join('/') !== folderManifestName)
        .sort((a, b) => Number(manifest.get(b.path.join('/')).role === 'chapter') -
          Number(manifest.get(a.path.join('/')).role === 'chapter')) : members;
      for (const member of ordered) {
        const mapping = manifest?.get(member.path.join('/'));
        const originalPath = mapping?.originalPath ?? member.path;
        const child = { name: originalPath.at(-1), path: [metadata.name, ...originalPath],
          mimeType: 'application/octet-stream', origin: 'local-zip', archiveDigest,
          ...(mapping ? { archivePath: member.path, importMapping: mapping } : {}) };
        const extractionMetadata = { ...child, name: member.path.at(-1) };
        yield { metadata: child, source: { kind: 'binary', metadata: extractionMetadata, bytes: member.bytes } };
      }
    }
  }
  async function* driveItems(form, accessToken) {
    if (!form) fail('INVALID_DRIVE_SELECTION');
    const pasted = scalar(form, 'roots') ?? '';
    if (pasted.length > 32768) fail('INVALID_DRIVE_SELECTION');
    const selected = form.getAll('selected');
    if (selected.some(id => typeof id !== 'string')) fail('INVALID_DRIVE_SELECTION');
    const roots = [...new Set([...selected, ...pasted.split(/\s+/).filter(Boolean)].map(driveId))];
    if (!roots.length || roots.length > MAX_FILES) fail('INVALID_DRIVE_SELECTION');
    const drive = createGoogleDriveSource({ accessToken, fetchImpl: deviceDrive?.forToken(accessToken) ?? fetchImpl, maxEntries: MAX_FILES });
    const entries = await drive.inventory(roots);
    const retrieved = new Set();
    for (const entry of entries) {
      if (entry.kind === 'folder') continue;
      const metadata = { ...entry, origin: 'google-drive' };
      if (entry.duplicate && retrieved.has(entry.id)) continue;
      if (entry.kind !== 'file') { yield { metadata, problem: 'UNSUPPORTED_DRIVE_SHORTCUT' }; continue; }
      let source;
      try {
        source = await drive.readSource(entry.id);
        if (source.metadata.version !== entry.version) fail('DRIVE_SOURCE_CHANGED');
      } catch (error) { yield { metadata, problem: errorCode(error) }; continue; }
      retrieved.add(entry.id);
      yield { metadata: { ...metadata, ...source.metadata }, source };
    }
  }

  async function handle({ request, url, reading, writing, send, allowRead, readBytes, readFields, novelDetails, navigation, novels }) {
    sweep();
    let auth = activeAuth();
    const connected = () => auth.accessToken(request.headers.cookie);
    const startPage = (status, options = {}) => send(status, renderStart(navigation, auth, Boolean(connected()), startOptions(options)), noStore);
    const view = url.searchParams.get('view');
    const action = url.searchParams.get('action');
    try {
      if (deviceDrive && ['drive-setup', 'drive-connect', 'drive-clear-setup', 'drive-callback'].includes(view))
        return startPage(400, { problem: 'Use Google Drive in the desktop toolbar.' });
      if (view === 'drive-setup') {
        if (!writing) return allowRead();
        if (hostConfigured || temporaryAuth || !callbackUri)
          return startPage(409, { problem: 'A Google client is already configured, or this origin cannot safely configure one.' });
        const contentType = request.headers['content-type'];
        if (typeof contentType !== 'string' || contentType.split(';')[0] !== 'multipart/form-data')
          fail('DRIVE_CONFIG_INVALID');
        const body = await readBytes(request, 65536);
        const form = body ? await new Response(body, { headers: { 'Content-Type': contentType } }).formData().catch(() => null) : null;
        const files = form?.getAll('oauth') ?? [];
        if (files.length !== 1 || !(files[0] instanceof File) || files[0].size > 32768 ||
            [...form.keys()].some(name => name !== 'oauth')) fail('DRIVE_CONFIG_INVALID');
        const credentials = parseGoogleWebClient(await files[0].text(), origin);
        // Recheck after asynchronous upload; never replace another setup.
        activeAuth();
        if (temporaryAuth) return startPage(409, { problem: 'A temporary Google client is already loaded.' });
        auth = createDriveAuthorization({ ...credentials, origin, fetchImpl, now });
        const started = auth.start(request.headers.cookie);
        temporaryAuth = { auth, expires: now() + TEMP_CONFIG_TTL };
        return send(200, renderStart(navigation, auth, false, startOptions({ connectUrl: started.location })),
          { ...noStore, 'Set-Cookie': started.cookie });
      }
      if (view === 'drive-clear-setup') {
        if (!writing) return allowRead();
        if (!temporaryAuth) return startPage(409, { problem: 'No temporary Google client is loaded.' });
        const cookie = auth.disconnect(request.headers.cookie);
        temporaryAuth = null;
        return send(303, '', { ...noStore, 'Set-Cookie': cookie, Location: ROUTE });
      }
      if (view === 'drive-connect') {
        if (!writing) return allowRead();
        const started = auth.start(request.headers.cookie);
        return send(200, renderStart(navigation, auth, false, startOptions({ connectUrl: started.location })),
          { ...noStore, 'Set-Cookie': started.cookie });
      }
      if (view === 'drive-callback') {
        if (request.method !== 'GET') return allowRead();
        const completed = await auth.complete(url.searchParams, request.headers.cookie);
        if (activeAuth() !== auth) fail('DRIVE_CONFIG_EXPIRED');
        return send(303, '', { ...noStore, 'Referrer-Policy': 'no-referrer', 'Set-Cookie': completed.cookie, Location: ROUTE });
      }
      if (view === 'drive-disconnect') {
        if (!writing) return allowRead();
        return send(303, '', { ...noStore, 'Set-Cookie': auth.disconnect(request.headers.cookie), Location: ROUTE });
      }
      if (reading) {
        if (action) return allowRead();
        const folder = url.searchParams.get('folder');
        if (request.method === 'GET' && folder) {
          const token = connected();
          if (!token) fail('DRIVE_AUTH_REQUIRED');
          const listing = await createGoogleDriveSource({ accessToken: token, fetchImpl: deviceDrive?.forToken(token) ?? fetchImpl })
            .browse(folder, url.searchParams.get('page') ?? undefined);
          return startPage(200, { listing, folder });
        }
        return startPage(200);
      }
      if (!writing) return allowRead();
      if (action === 'stage-local' || action === 'stage-drive') {
        if (staging || batches.size >= 2) return startPage(503, { problem: 'Import previews are busy. Finish or cancel an existing import.' });
        staging = true;
        try {
          let items;
          if (action === 'stage-local') items = localItems(request, readBytes);
          else {
            const token = connected();
            if (!token) fail('DRIVE_AUTH_REQUIRED');
            items = driveItems(await readFields(request, 65536), token);
          }
          const batch = await collect(items);
          batches.set(batch.id, batch);
          return send(200, renderBatch(batch, navigation), noStore);
        } finally { staging = false; }
      }
      if (!['review', 'cancel'].includes(action)) return startPage(400, { problem: 'Unknown import action.' });
      const form = await readFields(request, MAX_REVIEW_FORM_BYTES);
      if (!form) return startPage(400, { problem: 'The import review form is invalid or too large. Return to the review and try again.' });
      const id = scalar(form, 'batch');
      const slug = scalar(form, 'slug');
      const intent = scalar(form, 'action');
      const submittedProof = scalar(form, 'proof');
      const isCommit = action === 'review' && intent === 'commit' && idPattern.test(id ?? '') &&
        validSlug(slug) && validEditionDigest(submittedProof);
      const savedEdition = () => send(303, '', { ...noStore, Location: '/studio/novels/' + slug });
      let receipt;
      if (isCommit) {
        // Bind recovery to the exact submitted form, without saving the form or source payload.
        const ordered = new URLSearchParams(form);
        ordered.sort();
        receipt = editionDigest(['booksite/manuscript-import-receipt/v1', ordered.toString()]);
      }
      const batch = idPattern.test(id ?? '') ? batches.get(id) : null;
      if (!batch && receipt) {
        try {
          if (await novels.recoverManuscriptImport(slug, receipt)) return savedEdition();
        } catch (error) {
          if (error?.code !== 'IMPORT_DURABILITY_UNVERIFIED') throw error;
          return startPage(503, { problem: 'The private edition is visible in the author studio. Storage did not confirm it. Retry the same confirmation to verify this edition.' });
        }
      }
      if (!batch || batch.committing) return startPage(409, { problem: 'This import preview is unavailable. Check your private editions before starting a new import.' });
      if (action === 'cancel') {
        if (batch.recoveryProof) return startPage(409, { problem: 'Open the existing edition in the author studio or return to the import and verify it.' });
        batches.delete(id);
        return send(303, '', { ...noStore, Location: ROUTE });
      }
      const novel = { slug, ...novelDetails(form) };
      const result = makePlan(batch, form);
      const page = (status, proof, problem) => send(status, renderBatch(batch, navigation, novel, result, proof, problem), noStore);
      if (!validSlug(novel.slug) || !novel.title || !['preview', 'commit'].includes(intent))
        return page(400, null, 'Enter a valid new edition slug and title.');
      if (result.problem) return page(400, null, result.problem);
      const proof = editionDigest([batch.id, novel, result.plan, result.values]);
      if (batch.recoveryProof && (intent !== 'commit' || proof !== batch.recoveryProof))
        return page(409, null, 'Return to the original import confirmation to verify the existing edition.');
      if (intent === 'preview') {
        if (await novels.read(novel.slug)) return page(409, null, 'This novel address already exists.');
        return page(200, proof, null);
      }
      if (!receipt || submittedProof !== proof) return page(409, null, 'The selection changed. Preview it again.');
      if (batch.files.some(file => file.problem) && scalar(form, 'acknowledge') !== 'yes')
        return page(400, proof, 'Review and acknowledge failed source extractions before committing.');
      batch.committing = true;
      try {
        if (!await novels.importManuscript(novel, result.plan, batch.files, batch.recoveryReceipt ?? receipt))
          return page(409, null, 'This novel address already exists.');
        batches.delete(id);
        return savedEdition();
      } catch (error) {
        if (error?.code !== 'IMPORT_DURABILITY_UNVERIFIED') throw error;
        batch.recoveryProof = proof;
        batch.recoveryReceipt ??= receipt;
        return page(503, proof, 'The private edition is visible in the author studio. Storage did not confirm it. Verify this edition before starting another import.');
      } finally { batch.committing = false; }
    } catch (error) {
      return startPage(400, { problem: 'Import did not complete: ' + errorCode(error) + '. No existing novel was overwritten.' });
    }
  }
  return Object.freeze({ handle });
}
