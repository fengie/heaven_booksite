import { createHash } from 'node:crypto';
import { rankDesignVariants } from './design-variants.mjs';

export const chapterOpenings = Object.freeze({
  margin: 'The chapter number sits in the margin beside the title, as on a ruled folio.',
  inscription: 'The title is centered between short rules, with the chapter number above.',
  register: 'The chapter number and title are stacked inside an open frame, with a seal at the corner.'
});

export function selectChapterOpening(chapter, novel) {
  if (Object.hasOwn(chapterOpenings, chapter.opening)) return chapter.opening;
  if (chapter.number === 0) return 'inscription';
  // A public chapter address stays stable through title edits and chapter reordering.
  const address = createHash('sha256').update(novel ? novel.slug + '/' + chapter.slug : chapter.slug, 'utf8').digest('hex');
  return rankDesignVariants('shattered-dao-heart-v1', `chapter-${address}`, Object.keys(chapterOpenings))[0];
}

const sealRows = [
  '11000', '10100', '10010', '10001', '01100', '01010', '01001', '00110', '00101', '00011',
  '00111', '01011', '01101', '01110', '10011', '10101', '10110', '11001', '11010', '11100'
];

export function chapterSeal(slug) {
  // Each row has two or three inked cells. The public address fixes the
  // impression through manuscript edits and changes to the opening layout.
  const seed = createHash('sha256').update('shattered-dao-heart/chapter-seal/v1\0').update(slug).digest();
  return Array.from(seed.subarray(0, 5), byte => sealRows[byte % sealRows.length]).join('');
}
