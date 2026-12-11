// Server-side, read-only Google Drive source adapter. The caller must supply
// a fresh, author-authorized token and enforce its own selected-source/session
// binding. This module never stores tokens, requests consent, or writes to Drive.
const DRIVE = 'https://www.googleapis.com/drive/v3/';
const DOCS = 'https://docs.googleapis.com/v1/';
const FOLDER = 'application/vnd.google-apps.folder';
const DOC = 'application/vnd.google-apps.document';
const SHORTCUT = 'application/vnd.google-apps.shortcut';
const FILE_FIELDS = 'id,name,mimeType,version,size,modifiedTime,trashed,capabilities(canDownload)';
const MAX_BYTES = 16 * 1024 * 1024;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function fileId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(value)) fail('INVALID_DRIVE_ID');
  return value;
}

function positiveLimit(value, max) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) fail('INVALID_IMPORT_LIMIT');
  return value;
}

function metadata(value) {
  if (!value || typeof value.name !== 'string' || !value.name ||
      typeof value.mimeType !== 'string' || !value.mimeType ||
      value.trashed === true) fail('INVALID_DRIVE_METADATA');
  fileId(value.id);
  return {
    id: value.id, name: value.name, mimeType: value.mimeType,
    version: typeof value.version === 'string' ? value.version : null,
    size: typeof value.size === 'string' ? value.size : null,
    modifiedTime: typeof value.modifiedTime === 'string' ? value.modifiedTime : null,
    canDownload: value.capabilities?.canDownload !== false,
  };
}

async function boundedBytes(response, limit) {
  const advertised = response.headers.get('content-length');
  if (advertised !== null && /^\d+$/.test(advertised) && Number(advertised) > limit) {
    await response.body?.cancel();
    fail('DRIVE_RESPONSE_TOO_LARGE');
  }
  if (!response.body) fail('DRIVE_EMPTY_RESPONSE');
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        fail('DRIVE_RESPONSE_TOO_LARGE');
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, length);
  } finally {
    reader.releaseLock();
  }
}

export function createGoogleDriveSource({ accessToken, fetchImpl = globalThis.fetch,
  maxBytes = MAX_BYTES, maxEntries = 128, maxDepth = 12, maxRequests = 512 } = {}) {
  if (typeof accessToken !== 'string' || !accessToken || /\s/.test(accessToken)) fail('DRIVE_AUTH_REQUIRED');
  positiveLimit(maxBytes, MAX_BYTES);
  positiveLimit(maxEntries, 1024);
  positiveLimit(maxDepth, 32);
  positiveLimit(maxRequests, 2048);
  if (typeof fetchImpl !== 'function') fail('DRIVE_FETCH_UNAVAILABLE');

  async function request(origin, path, params, asJson = true) {
    const url = new URL(path, origin);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + accessToken, Accept: asJson ? 'application/json' : '*/*' },
        redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30000),
      });
    } catch {
      fail('DRIVE_REQUEST_FAILED');
    }
    if (!response.ok) {
      // Do not return provider bodies, which may contain private names or IDs.
      await response.body?.cancel();
      if (response.status === 401) fail('DRIVE_AUTH_REQUIRED');
      if (response.status === 403 || response.status === 404) fail('DRIVE_ACCESS_DENIED');
      if (response.status === 429) fail('DRIVE_RATE_LIMITED');
      fail('DRIVE_REQUEST_FAILED');
    }
    const bytes = await boundedBytes(response, maxBytes);
    if (!asJson) return bytes;
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      fail('INVALID_DRIVE_RESPONSE');
    }
  }

  async function getFile(id) {
    id = fileId(id);
    const value = metadata(await request(DRIVE, 'files/' + id,
      { fields: FILE_FIELDS, supportsAllDrives: 'true' }));
    if (value.id !== id) fail('DRIVE_ID_MISMATCH');
    return value;
  }

  // List one explicit folder page for the owner-facing picker. The root alias
  // is only used in the provider's parents query, not as a stable file ID.
  async function browse(parent = 'root', pageToken) {
    if (parent !== 'root') {
      const folder = await getFile(parent);
      if (folder.mimeType !== FOLDER) fail('INVALID_DRIVE_FOLDER');
    }
    if (pageToken !== undefined && (typeof pageToken !== 'string' ||
        !pageToken || pageToken.length > 4096)) fail('INVALID_DRIVE_PAGINATION');
    const page = await request(DRIVE, 'files', {
      q: "'" + parent + "' in parents and trashed = false",
      fields: 'nextPageToken,incompleteSearch,files(' + FILE_FIELDS + ')',
      pageSize: '100', orderBy: 'name_natural',
      supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
      ...(pageToken ? { pageToken } : {}),
    });
    if (!page || !Array.isArray(page.files) || page.files.length > 100 ||
        page.incompleteSearch === true) fail('INCOMPLETE_DRIVE_INVENTORY');
    if (page.nextPageToken != null && (typeof page.nextPageToken !== 'string' ||
        !page.nextPageToken || page.nextPageToken.length > 4096 ||
        page.nextPageToken === pageToken)) fail('INVALID_DRIVE_PAGINATION');
    return { entries: page.files.map(metadata), nextPageToken: page.nextPageToken ?? null };
  }

  // Inventory only author-selected roots. Never follow shortcut targets or
  // silently truncate a folder on pagination, depth, or inventory exhaustion.
  async function inventory(selectedIds) {
    if (!Array.isArray(selectedIds) || !selectedIds.length || selectedIds.length > maxEntries)
      fail('INVALID_DRIVE_SELECTION');
    for (const id of selectedIds) fileId(id);
    const entries = [];
    const seen = new Set();
    let requests = 0;
    function reserveRequest() {
      if (++requests > maxRequests) fail('DRIVE_REQUEST_LIMIT');
    }
    async function visit(file, ancestors) {
      if (entries.length >= maxEntries) fail('DRIVE_ENTRY_LIMIT');
      if (ancestors.length > maxDepth) fail('DRIVE_DEPTH_LIMIT');
      const path = [...ancestors, file.name];
      const duplicate = seen.has(file.id);
      entries.push({ ...file, path, duplicate,
        kind: file.mimeType === FOLDER ? 'folder' : file.mimeType === SHORTCUT ? 'unsupported-shortcut' : 'file' });
      if (duplicate) return;
      seen.add(file.id);
      if (file.mimeType !== FOLDER) return;
      let pageToken;
      const tokens = new Set();
      do {
        reserveRequest();
        const page = await request(DRIVE, 'files', {
          q: "'" + file.id + "' in parents and trashed = false",
          fields: 'nextPageToken,incompleteSearch,files(' + FILE_FIELDS + ')',
          pageSize: '100', orderBy: 'name_natural',
          supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
          ...(pageToken ? { pageToken } : {}),
        });
        if (!page || !Array.isArray(page.files) || page.incompleteSearch === true)
          fail('INCOMPLETE_DRIVE_INVENTORY');
        for (const child of page.files) await visit(metadata(child), path);
        pageToken = page.nextPageToken;
        if (pageToken != null && (typeof pageToken !== 'string' || !pageToken || tokens.has(pageToken)))
          fail('INVALID_DRIVE_PAGINATION');
        if (pageToken) tokens.add(pageToken);
      } while (pageToken);
    }
    for (const id of selectedIds) {
      reserveRequest();
      await visit(await getFile(id), []);
    }
    return entries;
  }

  // Return a private, revision-tagged source snapshot. Google Docs' full tab
  // structure is retained; binary documents are returned as original bytes.
  // Format extraction, persistent import, and authorization UI belong to the
  // existing author studio pipeline, not to this retrieval adapter.
  async function readSource(id) {
    const before = await getFile(id);
    if (!before.version) fail('DRIVE_REVISION_UNAVAILABLE');
    if (!before.canDownload) fail('DRIVE_ACCESS_DENIED');
    if (before.mimeType === FOLDER || before.mimeType === SHORTCUT) fail('UNSUPPORTED_DRIVE_SOURCE');
    let source;
    if (before.mimeType === DOC) {
      const document = await request(DOCS, 'documents/' + before.id, { includeTabsContent: 'true' });
      if (document?.documentId !== before.id || !Array.isArray(document.tabs) || !document.tabs.length)
        fail('INCOMPLETE_GOOGLE_DOC');
      source = { kind: 'google-docs', document };
    } else {
      if (before.mimeType.startsWith('application/vnd.google-apps.')) fail('UNSUPPORTED_DRIVE_SOURCE');
      if (before.size !== null && (!/^\d+$/.test(before.size) || Number(before.size) > maxBytes))
        fail('DRIVE_RESPONSE_TOO_LARGE');
      const bytes = await request(DRIVE, 'files/' + before.id, { alt: 'media', supportsAllDrives: 'true' }, false);
      if (before.size !== null && BigInt(before.size) !== BigInt(bytes.length))
        fail('INCOMPLETE_DRIVE_SOURCE');
      source = { kind: 'binary', bytes };
    }
    const after = await getFile(id);
    if (after.version !== before.version || after.mimeType !== before.mimeType ||
        !after.canDownload) fail('DRIVE_SOURCE_CHANGED');
    return { ...source, metadata: before };
  }

  return Object.freeze({ browse, inventory, readSource });
}
