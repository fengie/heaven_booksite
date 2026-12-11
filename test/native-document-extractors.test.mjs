import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createNativeBinaryExtractors } from '../document-sources/binary-extractors.mjs';
import { extractDocumentSource } from '../document-sources/extract-text.mjs';

const python = process.platform === 'win32' ? 'python' : 'python3';
const pythonAvailable = spawnSync(python, ['--version'], { stdio: 'ignore' }).status === 0;
const popplerAvailable = spawnSync('pdftotext', ['-v'], { stdio: 'ignore' }).status === 0;
const required = process.env.BOOKSITE_REQUIRE_NATIVE_DOCUMENT_PARSERS === '1';
const parsers = createNativeBinaryExtractors();
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const types = '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>';
function zip(entries) {
  const result = spawnSync(python, ['-c', 'import io,json,sys,zipfile\nout=io.BytesIO()\nwith zipfile.ZipFile(out,"w",zipfile.ZIP_DEFLATED) as z:\n for name,data in json.load(sys.stdin.buffer): z.writestr(name,data)\nsys.stdout.buffer.write(out.getvalue())'], {
    input: JSON.stringify(entries), maxBuffer: 1024 * 1024,
  });
  assert.equal(result.status, 0);
  return result.stdout;
}
const source = (name, bytes) => ({ kind: 'binary', metadata: { name, mimeType: 'application/octet-stream' }, bytes });

function pdfFixture() {
  const stream = 'BT /F1 12 Tf 50 700 Td (Chapter 1) Tj 0 -36 Td (A synthetic passage.) Tj ET\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + 'endstream',
  ];
  let text = '%PDF-1.4\n';
  const offsets = [];
  for (const [i, body] of objects.entries()) {
    offsets.push(Buffer.byteLength(text));
    text += (i + 1) + ' 0 obj\n' + body + '\nendobj\n';
  }
  const start = Buffer.byteLength(text);
  text += 'xref\n0 6\n0000000000 65535 f \n' +
    offsets.map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF\n';
  return Buffer.from(text);
}

test('required native parser runtime is available', { skip: !required }, () => {
  assert.ok(pythonAvailable, 'python3 is required');
  assert.ok(popplerAvailable, 'pdftotext is required');
});

test('real DOCX archive extracts paragraphs and Unicode, not ZIP bytes', { skip: !pythonAvailable && !required }, async () => {
  const bytes = zip([
    ['[Content_Types].xml', types],
    ['word/document.xml', '<w:document xmlns:w="' + word + '"><w:body><w:p><w:r><w:t>Chapter 1</w:t></w:r></w:p><w:p><w:r><w:t>天地 — text</w:t></w:r></w:p></w:body></w:document>'],
    ['word/footnotes.xml', '<w:footnotes xmlns:w="' + word + '"><w:footnote><w:p><w:r><w:t>Private note</w:t></w:r></w:p></w:footnote></w:footnotes>'],
  ]);
  const result = await extractDocumentSource(source('book.docx', bytes), { binaryExtractors: parsers });
  assert.equal(result.sections[0].text, 'Chapter 1\n\n天地 — text\n\n');
  assert.ok(result.warnings.includes('DOCX_TEXT_PROJECTION'));
  assert.ok(result.warnings.includes('ANCILLARY_TEXT_SEPARATE'));
  assert.deepEqual(result.sections[0].ancillary, [{ type: 'docx-part', id: 'word/footnotes.xml', text: 'Private note\n\n' }]);
});

test('real EPUB archive follows OPF spine order, not filename or ZIP order', { skip: !pythonAvailable && !required }, async () => {
  const html = text => '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>' + text + '</h1><p>Passage.</p></body></html>';
  const bytes = zip([
    ['mimetype', 'application/epub+zip'],
    ['META-INF/container.xml', '<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>'],
    ['OPS/book.opf', '<package><manifest><item id="a" href="z.xhtml" media-type="application/xhtml+xml"/><item id="b" href="a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>'],
    ['OPS/a.xhtml', html('Chapter 2')],
    ['OPS/z.xhtml', html('Chapter 1')],
  ]);
  const result = await extractDocumentSource(source('book.epub', bytes), { binaryExtractors: parsers });
  assert.ok(result.sections[0].text.indexOf('Chapter 1') < result.sections[0].text.indexOf('Chapter 2'));
  assert.ok(result.sections[0].text.includes('Passage.'));
  assert.ok(result.warnings.includes('EPUB_SPINE_TEXT_PROJECTION'));
});

test('real PDF uses Poppler text extraction and preserves original bytes', { skip: !(pythonAvailable && popplerAvailable) && !required }, async () => {
  const bytes = pdfFixture();
  const original = Buffer.from(bytes);
  const result = await extractDocumentSource(source('book.pdf', bytes), { binaryExtractors: parsers });
  assert.match(result.sections[0].text, /Chapter 1/);
  assert.match(result.sections[0].text, /A synthetic passage\./);
  assert.ok(result.warnings.includes('PDF_LAYOUT_APPROXIMATE'));
  assert.deepEqual(bytes, original);
  await assert.rejects(extractDocumentSource(source('corrupt.pdf', Buffer.from('%PDF-1.7\nbroken')), { binaryExtractors: parsers }),
    { code: 'DOCUMENT_EXTRACTION_FAILED' });
});

test('Office parser rejects traversal, duplicate names, DTDs and malformed XML', { skip: !pythonAvailable && !required }, async () => {
  for (const entries of [
    [['../private.txt', 'escape']],
    [['duplicate', 'first'], ['duplicate', 'second']],
    [['[Content_Types].xml', '<!DOCTYPE x [<!ENTITY y "secret">]><x>&y;</x>']],
    [['[Content_Types].xml', types], ['word/document.xml', '<broken>']],
  ]) {
    await assert.rejects(extractDocumentSource(source('bad.docx', zip(entries)), { binaryExtractors: parsers }),
      { code: 'DOCUMENT_EXTRACTION_FAILED' });
  }
});
