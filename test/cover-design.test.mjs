import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { coverDesigns, publishedCover, reviewOrder } from '../cover-design.mjs';
import { chapterOpenings, chapterSeal, selectChapterOpening } from '../chapter-design.mjs';
import { rankDesignVariants } from '../design-variants.mjs';
import { draftPreview, home, index, reader } from '../view.mjs';

test('the shared ranking helper matches the recorded Toolbox source blob', () => {
  const manifest = JSON.parse(readFileSync(new URL('../.heaven/design-transfer.json', import.meta.url), 'utf8'));
  assert.equal(manifest.schema, 'heaven-booksite/design-transfer/v1');
  assert.equal(manifest.sourceRepository, 'fengie/heaven-toolbox');
  assert.equal(manifest.destinationRepository, 'fengie/heaven_booksite');
  assert.match(manifest.sourceRevision, /^[0-9a-f]{40}$/);
  assert.equal(manifest.entries.length, 1);
  const [entry] = manifest.entries;
  assert.equal(entry.parentPath, 'tools/app-platform/lib/design-variants.mjs');
  assert.equal(entry.childPath, 'design-variants.mjs');
  const helper = readFileSync(new URL('../design-variants.mjs', import.meta.url));
  const blob = createHash('sha1').update(`blob ${helper.length}\0`).update(helper).digest('hex');
  assert.equal(blob, entry.sourceGitBlob, 'Review Toolbox source parity before updating the shared design helper.');
});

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
  assert.equal(review, execFileSync(process.execPath, ['review-cover.mjs', 'paper'], { encoding: 'utf8' }));
  assert.match(home([], {}), new RegExp(`data-cover="${publishedCover}"`));
  assert.throws(() => home([], {}, 'unknown'), TypeError);
  assert.match(review, /title="Chapter index on desktop" width="1120"/);
  assert.match(review, /title="Chapter index on phone" width="320"/);
  let previous = -1;
  for (const variant of reviewOrder) {
    const phone = review.indexOf(`title="${variant} on phone" width="320"`);
    const desktop = review.indexOf(`title="${variant} on desktop" width="1120"`);
    assert.ok(phone > previous && desktop > phone);
    previous = desktop;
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

test('chapter seals preserve an edition identity across reader, preview and index', () => {
  const chapter = { slug: 'courtyard-at-dusk', title: 'Original', body: 'Example.', number: 4 };
  const edited = { ...chapter, title: 'Edited', body: 'New example.', number: 19, opening: 'register' };
  const seal = html => html.match(/<span class="chapter-seal">([^<]*(?:<[bi]><\/[bi]>){25})<\/span>/)?.[1]
    .replaceAll('<b></b>', '1').replaceAll('<i></i>', '0');
  const expected = '0001101110110000111010100';
  assert.equal(chapterSeal(chapter.slug), expected);
  assert.equal(seal(home([chapter], {})), expected);
  assert.equal(seal(index([chapter], {})), expected);
  assert.equal(seal(reader(chapter, null, null, {})), expected);
  assert.equal(seal(draftPreview(edited, {})), expected);
  const impressions = Array.from({ length: 128 }, (_, i) => chapterSeal(`chapter-${i}`));
  assert.equal(new Set(impressions).size, impressions.length);
  for (const impression of impressions) {
    assert.equal(impression.length, 25);
    for (const row of impression.match(/.{5}/g)) assert.match(row.replaceAll('0', ''), /^1{2,3}$/);
  }
});

test('scene navigation targets real paragraphs and keeps published links stable for a revision', () => {
  const chapter = { slug: 'scene-sample', number: 1, title: 'Scenes',
    body: ['***', 'First', '***', '***', 'Second <scene>', '***'].join('\n\n') };
  const publicPage = reader(chapter, null, null, {});
  const scenes = page => Array.from(page.matchAll(/href="#([^"]+)"><span class="folio-mark" data-opening="([^"]+)" aria-hidden="true"><\/span><span>Scene (\d+)<\/span><\/a>/g),
    ([, id, opening, number]) => [id, number, opening]);
  assert.deepEqual(scenes(publicPage).map(([, number]) => number), ['1', '2']);
  const [secondId] = scenes(publicPage)[1];
  assert.match(secondId, /^passage-[0-9a-f]{12}-5$/);
  const secondPassage = publicPage.match(new RegExp(`<p id="${secondId}" tabindex="-1" data-passage="([0-9a-f]{32})">Second &lt;scene&gt;</p>`));
  assert.ok(secondPassage);
  assert.deepEqual(scenes(reader({ ...chapter, title: 'Edited title' }, null, null, {})), scenes(publicPage));
  const revised = reader({ ...chapter, body: 'New paragraph.\n\n' + chapter.body }, null, null, {});
  assert.notEqual(scenes(revised)[1][0], secondId);
  assert.ok(revised.includes(`data-passage="${secondPassage[1]}">Second &lt;scene&gt;</p>`));
  const preview = draftPreview(chapter, {});
  assert.deepEqual(scenes(preview)[1], ['scene-2', '2', selectChapterOpening(chapter)]);
  assert.match(preview, /<p id="scene-2" tabindex="-1">Second &lt;scene&gt;<\/p>/);
  assert.doesNotMatch(preview, /data-passage/);
  assert.doesNotMatch(reader({ ...chapter, body: 'Single scene.' }, null, null, {}), /class="scene-index"/);
});
