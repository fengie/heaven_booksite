import { readFile } from 'node:fs/promises';
import { coverDesigns, publishedCover, reviewOrder } from './cover-design.mjs';
import { chapterOpenings, selectChapterOpening } from './chapter-design.mjs';
import { home, index, reader } from './view.mjs';

const [palette = 'paper', ...extraArguments] = process.argv.slice(2);
if (!['paper', 'ink'].includes(palette) || extraArguments.length) {
  throw new Error('Usage: node review-cover.mjs [paper|ink]');
}
const paletteLabel = palette === 'paper' ? 'Paper' : 'Ink';
const [stylesheet, font, license] = await Promise.all([
  readFile(new URL('./site.css', import.meta.url), 'utf8'),
  readFile(new URL('./newsreader-16pt-regular.woff2', import.meta.url)),
  readFile(new URL('./Newsreader-OFL.txt', import.meta.url), 'utf8')
]);
const css = stylesheet.replace('url(/newsreader-16pt-regular.woff2)', 'url(data:font/woff2;base64,BOOKSITE_REVIEW_FONT)');
const escapeAttribute = html => html.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
  .replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const chapters = [{ slug: 'preview', number: 0, title: 'Synthetic chapter for layout review' }];
const sample = { slug: 'courtyard-at-dusk', number: 4, title: 'The Courtyard at Dusk',
  body: 'The last light rested on the stone steps. Beyond the courtyard wall, the wind moved through the trees.\n\n***\n\nWhen the lamp was lit, the stones held a little of the day’s warmth.' };
function comparison(variant, description, html, selected) {
  const page = html
    .replace('<html lang="en">', `<html lang="en" data-theme="${palette}">`)
    .replace('<link rel="stylesheet" href="/site.css">', () => `<style>${css}</style>`)
    .replace('<script src="/site.js" defer></script>', '');
  const frame = (width, label) => `<iframe sandbox title="${variant} on ${label}" width="${width}" height="790" data-document="${escapeAttribute(page)}"></iframe>`;
  return `<section><h3>${variant}${selected ? ' · current choice' : ''}</h3>
    <p>${description}</p><div class="frames">${frame(1120, 'desktop')}${frame(320, 'phone')}</div></section>`;
}
const covers = reviewOrder.map(variant => comparison(variant, coverDesigns[variant], home(chapters, {}, variant), variant === publishedCover));
const indexSample = [
  { slug: 'first-light', number: 0, title: 'First Light' },
  { slug: 'stone-stair', number: 1, title: 'The Stone Stair' },
  { slug: 'still-water', number: 2, title: 'Still Water' },
  sample,
  { slug: 'the-paper-lantern', number: 5, title: 'The Paper Lantern' }
];
const openings = Object.entries(chapterOpenings).map(([variant, description]) =>
  comparison(variant, description, reader(sample, indexSample[2], indexSample[4], {}, variant), variant === selectChapterOpening(sample)));
const chapterIndex = comparison('Chapter index', 'The chapter marks echo their opening layouts.', index(indexSample, {}), false);

process.stdout.write(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Shattered Dao Heart design review</title>
<style>body{font:1rem system-ui,sans-serif;background:#f1ede5;color:#222c24;margin:2rem}section{margin-block:2.5rem}.frames{display:flex;gap:1rem;overflow:auto}iframe{flex:none;border:1px solid #aaa18d;background:white}</style>
</head><body><h1>Shattered Dao Heart design review</h1><p>${paletteLabel} palette. Desktop and phone previews with synthetic text.</p>
<noscript>The offline previews need JavaScript to load the bundled font.</noscript>
<h2>Covers</h2>${covers.join('\n')}
<h2>Chapter openings</h2>${openings.join('\n')}
${chapterIndex}
<details><summary>Newsreader font license</summary><pre>${escapeAttribute(license)}</pre></details>
<script type="application/octet-stream" id="review-font">${font.toString('base64')}</script>
<script>
  {
    const font = document.getElementById('review-font').textContent;
    for (const frame of document.querySelectorAll('iframe[data-document]')) {
      frame.srcdoc = frame.dataset.document.replace('BOOKSITE_REVIEW_FONT', font);
      frame.removeAttribute('data-document');
    }
  }
</script></body></html>\n`);
