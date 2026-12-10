import assert from 'node:assert/strict';
import test from 'node:test';
import { compareChapterParagraphs } from '../chapter-differences.mjs';

test('separates paragraph changes, insertions and removals around known shared passages', () => {
  const left = ['Opening', 'The gate was locked.', 'At the river', 'At dawn', 'An obsolete ending', 'End'];
  const right = ['Opening', 'The gate was open.', 'At the river', 'They crossed.', 'At dawn', 'End'];
  assert.deepEqual(compareChapterParagraphs(left.join('\r\n\r\n'), right.join('\n\n')), {
    coarse: false,
    changes: [
      { left: ['The gate was locked.'], right: ['The gate was open.'] },
      { left: [], right: ['They crossed.'] },
      { left: ['An obsolete ending'], right: [] }
    ]
  });
});

test('identical and blank drafts keep additions and matches distinct', () => {
  assert.deepEqual(compareChapterParagraphs('Same\n\nSecond', 'Same\r\n \r\nSecond'), { coarse: false, changes: [] });
  assert.deepEqual(compareChapterParagraphs('', 'Only prose'), {
    coarse: false, changes: [{ left: [], right: ['Only prose'] }]
  });
});

test('ambiguous paragraph alignment follows one stable tie rule', () => {
  assert.deepEqual(compareChapterParagraphs('Opening\n\nFirst\n\nSecond\n\nEnd',
    'Opening\n\nSecond\n\nFirst\n\nEnd'), {
    coarse: false,
    changes: [{ left: ['First'], right: [] }, { left: [], right: ['First'] }]
  });
});

test('bounds alignment for long unmatched drafts without dropping changed text', () => {
  const left = Array.from({ length: 500 }, (_, i) => 'Left ' + i);
  const right = Array.from({ length: 500 }, (_, i) => 'Right ' + i);
  assert.deepEqual(compareChapterParagraphs(['Shared opening', ...left, 'Shared ending'].join('\n\n'),
    ['Shared opening', ...right, 'Shared ending'].join('\n\n')), {
    coarse: true, changes: [{ left, right }]
  });
});
