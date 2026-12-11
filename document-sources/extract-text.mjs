import { createHash } from 'node:crypto';

const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_TEXT = 1_000_000;
const MAX_NODES = 100_000;
const MAX_DEPTH = 32;
const MAX_TABS = 128;
const formats = new Map([
  ['text/plain', 'text'], ['text/markdown', 'markdown'], ['text/x-markdown', 'markdown'],
  ['application/pdf', 'pdf'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
  ['application/epub+zip', 'epub'],
]);
const extensions = new Map([
  ['txt', 'text'], ['md', 'markdown'], ['markdown', 'markdown'],
  ['pdf', 'pdf'], ['docx', 'docx'], ['epub', 'epub'],
]);

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function normalizeText(text) {
  if (typeof text !== 'string') fail('INVALID_EXTRACTED_TEXT');
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(normalized))
    fail('INVALID_EXTRACTED_TEXT');
  return normalized;
}

// Read all tabs in their returned document order. Keep tab bodies separate,
// so unrelated notes, rewrites and headings never become one chapter stream.
// The original provider snapshot must be retained by the caller.
export function extractGoogleDocument(document) {
  if (!document || !Array.isArray(document.tabs) || !document.tabs.length)
    fail('INCOMPLETE_GOOGLE_DOC');
  const warnings = new Set();
  const sections = [];
  const ids = new Set();
  let nodes = 0, chars = 0;
  function visit(depth) {
    if (depth > MAX_DEPTH || ++nodes > MAX_NODES) fail('DOCUMENT_STRUCTURE_LIMIT');
  }
  function chunk(text) {
    if (typeof text !== 'string') fail('INVALID_GOOGLE_DOC_TEXT');
    chars += text.length;
    if (chars > MAX_TEXT) fail('DOCUMENT_TEXT_LIMIT');
    return text;
  }
  function blocks(elements, depth) {
    if (!Array.isArray(elements)) fail('INCOMPLETE_GOOGLE_DOC');
    visit(depth);
    const out = [];
    for (const el of elements) {
      visit(depth);
      if (!el || typeof el !== 'object') fail('INVALID_GOOGLE_DOC_STRUCTURE');
      if (el.paragraph) {
        if (!Array.isArray(el.paragraph.elements)) fail('INCOMPLETE_GOOGLE_DOC');
        if (el.paragraph.bullet) warnings.add('LIST_FORMATTING_NOT_RETAINED');
        if (el.paragraph.positionedObjectIds?.length) warnings.add('NON_TEXT_ELEMENT');
        for (const part of el.paragraph.elements) {
          visit(depth + 1);
          if (!part || typeof part !== 'object') fail('INVALID_GOOGLE_DOC_STRUCTURE');
          if (part.textRun) {
            out.push(chunk(part.textRun.content));
            if (part.textRun.suggestedInsertionIds?.length || part.textRun.suggestedDeletionIds?.length)
              warnings.add('SUGGESTED_EDITS_REQUIRE_REVIEW');
          } else if (part.footnoteReference) {
            warnings.add('FOOTNOTE_REFERENCE_SEPARATE');
          } else {
            warnings.add('NON_TEXT_ELEMENT');
          }
        }
      } else if (el.table) {
        warnings.add('TABLE_FLATTENED');
        if (!Array.isArray(el.table.tableRows)) fail('INCOMPLETE_GOOGLE_DOC');
        for (const row of el.table.tableRows) {
          visit(depth + 1);
          if (!Array.isArray(row?.tableCells)) fail('INCOMPLETE_GOOGLE_DOC');
          for (const [index, cell] of row.tableCells.entries()) {
            if (index) out.push(chunk('\t'));
            out.push(blocks(cell?.content, depth + 2));
          }
          out.push(chunk('\n'));
        }
      } else if (el.tableOfContents) {
        warnings.add('TABLE_OF_CONTENTS_PRESENT');
        out.push(blocks(el.tableOfContents.content, depth + 1));
      } else if (!el.sectionBreak) {
        warnings.add('NON_TEXT_STRUCTURE');
      }
    }
    return out.join('');
  }
  function walk(tabs, parent, depth) {
    if (!Array.isArray(tabs)) fail('INCOMPLETE_GOOGLE_DOC');
    for (const tab of tabs) {
      visit(depth);
      if (sections.length >= MAX_TABS) fail('DOCUMENT_TAB_LIMIT');
      const props = tab?.tabProperties;
      const data = tab?.documentTab;
      if (typeof props?.tabId !== 'string' || !props.tabId || ids.has(props.tabId) ||
          typeof props.title !== 'string' || !data?.body)
        fail('INCOMPLETE_GOOGLE_DOC');
      ids.add(props.tabId);
      const path = [...parent, props.title];
      const body = normalizeText(blocks(data.body.content, depth + 1));
      const ancillary = [];
      for (const type of ['headers', 'footers', 'footnotes']) {
        const items = data[type];
        if (items == null) continue;
        if (typeof items !== 'object' || Array.isArray(items)) fail('INVALID_GOOGLE_DOC_STRUCTURE');
        for (const [id, item] of Object.entries(items)) {
          visit(depth + 1);
          ancillary.push({ type, id, text: normalizeText(blocks(item?.content, depth + 2)) });
        }
      }
      if (ancillary.length) warnings.add('ANCILLARY_TEXT_SEPARATE');
      if (Object.keys(data.inlineObjects ?? {}).length || Object.keys(data.positionedObjects ?? {}).length)
        warnings.add('NON_TEXT_ELEMENT');
      sections.push({ id: props.tabId, path, text: body, ancillary });
      if (tab.childTabs !== undefined) walk(tab.childTabs, path, depth + 1);
    }
  }
  walk(document.tabs, [], 0);
  if (!sections.some(section => section.text.trim())) warnings.add('NO_BODY_TEXT');
  warnings.add('PLAIN_TEXT_PROJECTION_RETAIN_ORIGINAL');
  return { sections, warnings: [...warnings] };
}

function binaryFormat(metadata) {
  const mime = typeof metadata?.mimeType === 'string'
    ? metadata.mimeType.toLowerCase().split(';')[0].trim() : '';
  const name = typeof metadata?.name === 'string' ? metadata.name : '';
  const byMime = formats.get(mime);
  const byName = extensions.get(name.split('.').at(-1).toLowerCase());
  // A generic browser/Drive MIME type can be resolved by name. A known,
  // contradictory specific type is never silently reinterpreted.
  if (byMime && byName && byMime !== byName &&
      !(byMime === 'text' && byName === 'markdown')) fail('DOCUMENT_TYPE_MISMATCH');
  if (!byMime && mime && mime !== 'application/octet-stream') fail('UNSUPPORTED_DOCUMENT_FORMAT');
  const format = byName ?? byMime;
  if (!format) fail('UNSUPPORTED_DOCUMENT_FORMAT');
  return format;
}

function binarySignature(format, bytes) {
  if (format === 'pdf' && bytes.subarray(0, 5).toString('ascii') !== '%PDF-')
    fail('DOCUMENT_TYPE_MISMATCH');
  if (format === 'docx' || format === 'epub') {
    if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b ||
        bytes[2] !== 0x03 || bytes[3] !== 0x04) fail('DOCUMENT_TYPE_MISMATCH');
  }
}

function decodeText(bytes) {
  try {
    let encoding = 'utf-8';
    if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
    if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    fail('INVALID_DOCUMENT_ENCODING');
  }
}

// Shared extraction boundary for a local file or readSource() result. Native
// binary parsers must be trusted, bounded implementations supplied by the
// application, not user-selected commands or arbitrary uploaded code.
export async function extractDocumentSource(source, { binaryExtractors = {} } = {}) {
  if (source?.kind === 'google-docs') {
    let raw;
    try { raw = JSON.stringify(source.document); } catch { fail('INVALID_GOOGLE_DOC_STRUCTURE'); }
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_INPUT_BYTES) fail('DOCUMENT_INPUT_LIMIT');
    return { format: 'google-docs', sourceDigest: digest(raw), ...extractGoogleDocument(source.document) };
  }
  if (source?.kind !== 'binary' || !(source.bytes instanceof Uint8Array))
    fail('INVALID_DOCUMENT_SOURCE');
  if (source.bytes.byteLength > MAX_INPUT_BYTES) fail('DOCUMENT_INPUT_LIMIT');
  const bytes = Buffer.from(source.bytes);
  const format = binaryFormat(source.metadata);
  binarySignature(format, bytes);
  let text, warnings = [], ancillary = [];
  if (format === 'text' || format === 'markdown') {
    text = decodeText(bytes);
  } else {
    const parser = Object.hasOwn(binaryExtractors, format) && binaryExtractors[format];
    if (typeof parser !== 'function') fail('DOCUMENT_EXTRACTOR_UNAVAILABLE');
    // Never leak a parser error containing private source text or paths.
    let result;
    try { result = await parser(Buffer.from(bytes), { maxTextChars: MAX_TEXT }); }
    catch { fail('DOCUMENT_EXTRACTION_FAILED'); }
    if (!result || typeof result.text !== 'string' ||
        !Array.isArray(result.warnings) ||
        result.warnings.length > 128 ||
        result.warnings.some(w => typeof w !== 'string' || !/^[A-Z][A-Z0-9_]{0,79}$/.test(w)))
      fail('INVALID_EXTRACTOR_RESULT');
    text = result.text;
    warnings = result.warnings;
    if (result.ancillary !== undefined) {
      if (!Array.isArray(result.ancillary) || result.ancillary.length > 128 ||
          result.ancillary.some(item => !item || typeof item.type !== 'string' ||
            typeof item.id !== 'string' || item.id.length > 1024 || typeof item.text !== 'string'))
        fail('INVALID_EXTRACTOR_RESULT');
      ancillary = result.ancillary.map(({ type, id, text }) => ({ type, id, text: normalizeText(text) }));
    }
  }
  if (text.length + ancillary.reduce((n, item) => n + item.text.length, 0) > MAX_TEXT) fail('DOCUMENT_TEXT_LIMIT');
  text = normalizeText(text);
  if (!text.trim()) warnings = [...warnings, 'NO_BODY_TEXT'];
  return { format, sourceDigest: digest(bytes),
    sections: [{ id: 'body', path: [source.metadata?.name ?? 'Document'], text, ancillary }],
    warnings: [...new Set(warnings)] };
}
