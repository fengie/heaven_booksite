import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { coverDesigns, publishedCover, reviewOrder } from '../cover-design.mjs';
import { rankDesignVariants } from '../design-variants.mjs';
import { home } from '../view.mjs';

test('cover ranking keeps the same alternatives in stable order regardless of declaration order', () => {
  const reverseOrder = Object.keys(coverDesigns).reverse();
  assert.deepEqual(rankDesignVariants('shattered-dao-heart-v1', 'home-cover', reverseOrder), reviewOrder);
  assert.deepEqual(rankDesignVariants('shattered-dao-heart-v1', 'home-cover', [...reverseOrder, 'gatefold'])
    .filter(id => id !== 'gatefold'), reviewOrder);
  assert.throws(() => rankDesignVariants('test', 'home', ['folio', 'folio']), TypeError);
  assert.throws(() => rankDesignVariants('test', 'home', Array(2)), TypeError);
});

test('the published reader uses the pinned choice and the review shows every cover at both widths', () => {
  const sheet = () => execFileSync(process.execPath, ['review-cover.mjs'], { encoding: 'utf8' });
  const review = sheet();
  assert.equal(review, sheet());
  assert.match(home([], {}), new RegExp(`data-cover="${publishedCover}"`));
  assert.throws(() => home([], {}, 'unknown'), TypeError);
  let previous = -1;
  for (const variant of reviewOrder) {
    const desktop = review.indexOf(`title="${variant} on desktop" width="1120"`);
    assert.ok(desktop > previous);
    previous = review.indexOf(`title="${variant} on phone" width="390"`);
    assert.ok(previous > desktop);
  }
});
