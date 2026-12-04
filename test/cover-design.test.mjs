import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { coverDesigns, publishedCover, reviewOrder } from '../cover-design.mjs';
import { chapterOpenings, selectChapterOpening } from '../chapter-design.mjs';
import { rankDesignVariants } from '../design-variants.mjs';
import { draftPreview, home, index, reader } from '../view.mjs';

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
  assert.match(review, /title="Chapter index on desktop" width="1120"/);
  assert.match(review, /title="Chapter index on phone" width="390"/);
  let previous = -1;
  for (const variant of reviewOrder) {
    const desktop = review.indexOf(`title="${variant} on desktop" width="1120"`);
    assert.ok(desktop > previous);
    previous = review.indexOf(`title="${variant} on phone" width="390"`);
    assert.ok(previous > desktop);
  }
});

test('one edition has stable, distinct chapter openings and shares them across preview and publication', () => {
  const chapter = { slug: 'courtyard-at-dusk', title: 'A chapter title', body: 'Example prose.', number: 4 };
  const opening = selectChapterOpening(chapter);
  assert.equal(selectChapterOpening({ ...chapter, title: 'Edited', body: 'Different length.', number: 21 }), opening);
  assert.equal(selectChapterOpening({ ...chapter, number: 0 }), 'inscription');
  assert.ok(Object.hasOwn(chapterOpenings, selectChapterOpening({ ...chapter, slug: 'a'.repeat(96) })));
  assert.deepEqual(new Set(Array.from({ length: 32 }, (_, index) =>
    selectChapterOpening({ ...chapter, slug: `chapter-${index}` }))), new Set(Object.keys(chapterOpenings)));
  assert.match(reader(chapter, null, null, {}), new RegExp(`data-opening="${opening}"`));
  assert.match(draftPreview(chapter, {}), new RegExp(`data-opening="${opening}"`));
  assert.match(index([chapter], {}), new RegExp(`class="folio-mark" data-opening="${opening}"`));
  assert.match(index([{ ...chapter, title: 'Example <title>' }], {}), /Example &lt;title&gt;/);
  assert.throws(() => reader(chapter, null, null, {}, 'unknown'), TypeError);
});
