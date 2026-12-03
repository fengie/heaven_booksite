import { rankDesignVariants } from './design-variants.mjs';

export const coverDesigns = Object.freeze({
  folio: 'Facing pages with a tall illustration well and a left-aligned title.',
  scroll: 'A centered title above a wide illustration well.',
  colophon: 'A tall illustration well on the left with the title and reading links on the right.'
});

export const publishedCover = 'folio';
export const reviewOrder = rankDesignVariants('shattered-dao-heart-v1', 'home-cover', Object.keys(coverDesigns));
