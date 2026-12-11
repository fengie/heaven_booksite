import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const helper = fileURLToPath(new URL('./parse-document.py', import.meta.url));
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_OUTPUT = 8 * 1024 * 1024;
const MAX_ARCHIVE_OUTPUT = 24 * 1024 * 1024;
const MAX_ACTIVE = 2;
let active = 0;

function failure(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function invoke(format, bytes, { timeoutMs = 15000, python = process.platform === 'win32' ? 'python' : 'python3' } = {}) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_BYTES)
    return Promise.reject(failure('DOCUMENT_INPUT_LIMIT'));
  if (active >= MAX_ACTIVE) return Promise.reject(failure('DOCUMENT_PARSERS_BUSY'));
  active++;
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(python, [helper, format], { stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true, shell: false,
        env: { PATH: process.env.PATH, LANG: 'C.UTF-8', PYTHONUTF8: '1',
          ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) } });
    } catch { reject(failure('DOCUMENT_EXTRACTOR_UNAVAILABLE')); return; }
    let timer, reason, length = 0;
    const chunks = [];
    function stop(error) {
      reason ??= error;
      child.kill('SIGKILL');
      child.stdin.destroy();
    }
    child.on('error', () => { reason ??= failure('DOCUMENT_EXTRACTOR_UNAVAILABLE'); });
    child.stdin.on('error', () => { /* exit status determines the result */ });
    child.stdout.on('data', bytes => {
      if (reason) return;
      length += bytes.length;
      if (length > (format === 'zip' ? MAX_ARCHIVE_OUTPUT : MAX_OUTPUT)) { stop(failure('DOCUMENT_TEXT_LIMIT')); return; }
      chunks.push(bytes);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (reason || code !== 0 || signal) {
        reject(reason ?? failure('DOCUMENT_EXTRACTION_FAILED')); return;
      }
      try {
        const output = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        resolve(format === 'pdf' ? { text: output, warnings: ['PDF_LAYOUT_APPROXIMATE'], ancillary: [] }
          : JSON.parse(output));
      } catch { reject(failure('DOCUMENT_EXTRACTION_FAILED')); }
    });
    timer = setTimeout(() => stop(failure('DOCUMENT_EXTRACTION_TIMEOUT')), timeoutMs);
    child.stdin.end(bytes);
  }).finally(() => { active--; });
}

// The caller supplies limits from extractDocumentSource; every parser has an
// input/output cap, process deadline, fixed executable, and no shell.
export function createNativeBinaryExtractors(options = {}) {
  return Object.freeze(Object.fromEntries(['pdf', 'docx', 'epub'].map(format =>
    [format, (bytes) => invoke(format, bytes, options)])));
}


// Decode the fixed parser's bounded archive transport and validate the
// complete member list before handing it to the import transaction.
export async function unpackFolderExport(bytes, options = {}) {
  const result = await invoke('zip', bytes, options);
  if (!Array.isArray(result?.members) || !result.members.length || result.members.length > 127)
    throw failure('INVALID_ARCHIVE');
  const seen = new Set();
  let total = 0;
  return result.members.map(member => {
    const path = member?.path;
    if (!Array.isArray(path) || !path.length || path.length > 128 ||
        path.some(part => typeof part !== 'string' || !part || part === '.' || part === '..' ||
          /[\\\/:\u0000-\u001f\u007f]/.test(part)) ||
        path.join('/').length > 1024 || seen.has(path.join('/')) ||
        !Number.isSafeInteger(member.size) || member.size < 0 ||
        (total += member.size) > MAX_BYTES ||
        typeof member.base64 !== 'string' ||
        member.base64.length !== Math.ceil(member.size / 3) * 4)
      throw failure('INVALID_ARCHIVE');
    seen.add(path.join('/'));
    const data = Buffer.from(member.base64, 'base64');
    if (data.length !== member.size || data.toString('base64') !== member.base64)
      throw failure('INVALID_ARCHIVE');
    return { path: [...path], bytes: data };
  });
}
