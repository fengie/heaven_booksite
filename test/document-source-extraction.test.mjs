import test from 'node:test';
import assert from 'node:assert/strict';
import { extractDocumentSource, extractGoogleDocument } from '../document-sources/extract-text.mjs';

const paragraph = (...parts) => ({ paragraph: { elements: parts.map(content =>
  typeof content === 'string' ? { textRun: { content } } : content) } });
const tab = (id, title, content, childTabs = []) => ({
  tabProperties: { tabId: id, title }, documentTab: { body: { content } }, childTabs,
});
const binary = (name, bytes, mimeType = 'application/octet-stream') => ({
  kind: 'binary', metadata: { name, mimeType }, bytes: Buffer.from(bytes),
});

test('extracts nested tabs in order without combining editions or losing table text', async () => {
  const first = tab('a', 'Edition A', [
    paragraph('Chapter 1\n', 'First passage.\n', { inlineObjectElement: { inlineObjectId: 'image' } }),
    { table: { tableRows: [{ tableCells: [
      { content: [paragraph('First cell\n')] },
      { content: [paragraph('Second cell\n')] },
    ] }] } },
    paragraph({ footnoteReference: { footnoteId: 'foot' } }),
  ], [tab('b', 'Ideas', [paragraph('Alternative idea.\n')])]);
  first.documentTab.footnotes = { foot: { content: [paragraph('Original note.\n')] } };
  const doc = { tabs: [first, tab('c', 'Edition B', [paragraph('Chapter 1\nDifferent opening.\n')])] };
  const original = JSON.stringify(doc);
  const result = await extractDocumentSource({ kind: 'google-docs', document: doc });
  assert.deepEqual(result.sections.map(s => [s.id, s.path]), [
    ['a', ['Edition A']], ['b', ['Edition A', 'Ideas']], ['c', ['Edition B']],
  ]);
  assert.equal(result.sections[0].text, 'Chapter 1\nFirst passage.\nFirst cell\n\tSecond cell\n\n');
  assert.equal(result.sections[1].text, 'Alternative idea.\n');
  assert.equal(result.sections[2].text, 'Chapter 1\nDifferent opening.\n');
  assert.deepEqual(result.sections[0].ancillary, [{ type: 'footnotes', id: 'foot', text: 'Original note.\n' }]);
  assert.ok(result.warnings.includes('NON_TEXT_ELEMENT'));
  assert.ok(result.warnings.includes('TABLE_FLATTENED'));
  assert.equal(JSON.stringify(doc), original);
  assert.match(result.sourceDigest, /^[a-f0-9]{64}$/);
});

test('rejects incomplete and repeated Google Docs tab identity', () => {
  assert.throws(() => extractGoogleDocument({ body: { content: [] } }), { code: 'INCOMPLETE_GOOGLE_DOC' });
  assert.throws(() => extractGoogleDocument({ tabs: [tab('a', 'One', []), tab('a', 'Two', [])] }),
    { code: 'INCOMPLETE_GOOGLE_DOC' });
  assert.throws(() => extractGoogleDocument({ tabs: [tab('a', 'One', [paragraph('x'.repeat(1000001))])] }),
    { code: 'DOCUMENT_TEXT_LIMIT' });
});

test('reads local and Drive plain-text sources through the same strict decoder', async () => {
  const utf8 = binary('chapter.md', '\uFEFF# Chapter 1\r\nA draft.\r\n', 'text/plain');
  const result = await extractDocumentSource(utf8);
  assert.equal(result.format, 'markdown');
  assert.equal(result.sections[0].text, '# Chapter 1\nA draft.\n');
  const utf16 = binary('chapter.txt', Buffer.concat([Buffer.from([255, 254]), Buffer.from('Chapter 1\nText', 'utf16le')]));
  assert.equal((await extractDocumentSource(utf16)).sections[0].text, 'Chapter 1\nText');
  assert.equal((await extractDocumentSource({ ...utf8, metadata: { ...utf8.metadata, name: 'renamed.md' } })).sourceDigest,
    result.sourceDigest);
  await assert.rejects(extractDocumentSource(binary('broken.txt', [255])), { code: 'INVALID_DOCUMENT_ENCODING' });
});

test('binary files need an actual parser and are never misdecoded as prose', async () => {
  const pdf = binary('book.pdf', '%PDF-1.7\nfixture');
  await assert.rejects(extractDocumentSource(pdf), { code: 'DOCUMENT_EXTRACTOR_UNAVAILABLE' });
  const result = await extractDocumentSource(pdf, { binaryExtractors: { pdf: async (bytes, limits) => {
    assert.deepEqual(bytes, pdf.bytes);
    assert.equal(limits.maxTextChars, 1000000);
    bytes.fill(0);
    return { text: 'Chapter 1\nA page', warnings: ['LAYOUT_APPROXIMATE'] };
  } } });
  assert.equal(result.format, 'pdf');
  assert.equal(result.sections[0].text, 'Chapter 1\nA page');
  assert.deepEqual(result.warnings, ['LAYOUT_APPROXIMATE']);
  assert.equal(pdf.bytes.toString(), '%PDF-1.7\nfixture');
  await assert.rejects(extractDocumentSource(binary('fake.pdf', 'not PDF')), { code: 'DOCUMENT_TYPE_MISMATCH' });
  await assert.rejects(extractDocumentSource(binary('fake.docx', 'not ZIP')), { code: 'DOCUMENT_TYPE_MISMATCH' });
  await assert.rejects(extractDocumentSource(binary('wrong.txt', '%PDF-1.7', 'application/pdf')),
    { code: 'DOCUMENT_TYPE_MISMATCH' });
  await assert.rejects(extractDocumentSource(binary('unknown.exe', 'not prose')), { code: 'UNSUPPORTED_DOCUMENT_FORMAT' });
});

test('reports empty extraction and rejects oversized or private parser errors', async () => {
  const pdf = binary('book.pdf', '%PDF-1.7\nfixture');
  const extract = parser => extractDocumentSource(pdf, { binaryExtractors: { pdf: parser } });
  assert.ok((await extract(async () => ({ text: '', warnings: [] }))).warnings.includes('NO_BODY_TEXT'));
  await assert.rejects(extract(async () => ({ text: 'x'.repeat(1000001), warnings: [] })), { code: 'DOCUMENT_TEXT_LIMIT' });
  await assert.rejects(extract(async () => { throw Error('private source content'); }), error =>
    error.code === 'DOCUMENT_EXTRACTION_FAILED' && !error.message.includes('private'));
  await assert.rejects(extract(async () => ({ text: 'ok', warnings: ['private content'] })), { code: 'INVALID_EXTRACTOR_RESULT' });
});
