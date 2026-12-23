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

test('chapter comparison preserves a maximum common subsequence across all short repeated-paragraph drafts', () => {
  const alphabet = ['The bell rang.', 'The door opened.'];
  const drafts = [[]];
  for (let length = 1; length <= 5; length++) {
    for (let bits = 0; bits < 2 ** length; bits++) {
      drafts.push(Array.from({ length }, (_, index) => alphabet[(bits >> index) & 1]));
    }
  }
  // Enumerate subsequences of the source text. This small reference does
  // not share the alignment table or the tie-breaking rule of the editor.
  const subsequences = draft => new Set(Array.from({ length: 2 ** draft.length }, (_, mask) =>
    JSON.stringify(draft.filter((_, index) => mask & (1 << index)))));
  const cases = drafts.map(draft => ({ draft, subsequences: subsequences(draft) }));
  for (const left of cases) {
    for (const right of cases) {
      const { changes, coarse } = compareChapterParagraphs(left.draft.join('\n\n'), right.draft.join('\n\n'));
      // Repeated blocks can match more than one position. Check whether
      // the edits and shared paragraphs can reconstruct both drafts in order.
      const reconstructs = (i, j, edit) => {
        if (i === left.draft.length && j === right.draft.length) return edit === changes.length;
        const change = changes[edit];
        if (change && change.left.every((text, offset) => text === left.draft[i + offset]) &&
          change.right.every((text, offset) => text === right.draft[j + offset]) &&
          reconstructs(i + change.left.length, j + change.right.length, edit + 1)) return true;
        return i < left.draft.length && left.draft[i] === right.draft[j] && reconstructs(i + 1, j + 1, edit);
      };
      const removed = changes.reduce((count, change) => count + change.left.length, 0);
      const expectedLength = Math.max(...[...left.subsequences]
        .filter(sequence => right.subsequences.has(sequence))
        .map(sequence => JSON.parse(sequence).length));
      assert.equal(coarse, false);
      assert.ok(reconstructs(0, 0, 0));
      assert.equal(left.draft.length - removed, expectedLength);
      assert.deepEqual(compareChapterParagraphs(left.draft.join('\n\n'), right.draft.join('\n\n')),
        { changes, coarse });
    }
  }
});

test('long drafts rejoin after distant edits even across a repeated refrain', () => {
  const middle = Array.from({length:1198}, (_, i) => i === 600 ? 'Crossing' : 'Refrain');
  const text = label => [label + ' opening', ...middle, label + ' ending'].join('\n\n');
  assert.deepEqual(compareChapterParagraphs(text('A'), text('B')), {
    coarse: true, changes: [
      {left:['A opening'], right:['B opening']},
      {left:['A ending'], right:['B ending']}
    ]
  });
});

test('isolate distant edits even when no shared passage is unique', () => {
  const recurring = Array.from({length:1198}, (_, i) => i % 2 ? 'Again' : 'Silence.');
  const left = ['First', ...recurring, 'End'];
  const right = ['Start', ...recurring, 'Last'];
  right.splice(18, 0, 'New');
  const expected = [
    {left:['First'], right:['Start']},
    {left:[], right:['New']},
    {left:['End'], right:['Last']}
  ];
  const compare = (a,b) => compareChapterParagraphs(a.join('\n\n'), b.join('\n\n')).changes;
  assert.deepEqual(compare(left, right), expected);
  assert.deepEqual(compare(right, left), expected.map(pair => ({left:pair.right, right:pair.left})));
  // A rewrite exceeding the edit limit must retain every paragraph.
  right.splice(18, 1, ...Array(40).fill('New'));
  assert.deepEqual(compare(left, right), [{left, right}]);
});

test('crossing passages keep moved prose visible on both sides', () => {
  const scenes = Array.from({length:600}, (_, i) => 'Scene ' + i);
  const moved = [...scenes.slice(300), ...scenes.slice(0,300)];
  const {changes} = compareChapterParagraphs(scenes.join('\n\n'), moved.join('\n\n'));
  assert.deepEqual(changes.flatMap(c => c.left), changes.flatMap(c => c.right));
  assert.equal(changes.flatMap(c => c.left).length, 300);
});

test('fragmented edits cap output without losing a changed paragraph', () => {
  const text = label => Array.from({length:600}, (_, i) =>
    'Shared ' + i + '\n\n' + label + i).join('\n\n');
  const {changes} = compareChapterParagraphs(text('A'), text('B'));
  assert.equal(changes.length,64);
  for (const [side, tag] of [['left','A'],['right','B']]) {
    assert.deepEqual(changes.flatMap(group => group[side]).filter(line => line.startsWith(tag)),
      Array.from({length:600}, (_, i) => tag + i));
  }
});
