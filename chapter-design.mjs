import { createHash } from 'node:crypto';
import { rankDesignVariants } from './design-variants.mjs';

export const chapterOpenings = Object.freeze({
  margin: 'The chapter number sits in the margin beside the title, as on a ruled folio.',
  inscription: 'The title is centered between short rules, with the chapter number above.',
  register: 'The chapter number and title are stacked inside an open frame, with a seal at the corner.'
});

export function selectChapterOpening(chapter) {
  if (Object.hasOwn(chapterOpenings, chapter.opening)) return chapter.opening;
  if (chapter.number === 0) return 'inscription';
  // A public chapter address stays stable through title edits and chapter reordering.
  const address = createHash('sha256').update(chapter.slug, 'utf8').digest('hex');
  return rankDesignVariants('shattered-dao-heart-v1', `chapter-${address}`, Object.keys(chapterOpenings))[0];
}
