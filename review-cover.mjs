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
const sample = { slug: 'courtyard-at-dusk', number: 4, title: 'The Courtyard at Dusk', illustration: true,
  body: 'The last light rested on the stone steps. Beyond the courtyard wall, the wind moved through the trees.\n\n***\n\nWhen the lamp was lit, the stones held a little of the day’s warmth.' };
function comparison(variant, description, html, selected) {
  const page = html
    .replace('<html lang="en">', `<html lang="en" data-theme="${palette}">`)
    .replace('<link rel="stylesheet" href="/site.css">', () => `<style>${css}</style>`)
    .replace('<script src="/site.js" defer></script>', '');
  const frame = (width, label) => `<iframe sandbox title="${variant} on ${label}" width="${width}" height="790" data-document="${escapeAttribute(page)}"></iframe>`;
  return `<section><h3>${variant}${selected ? ' · current choice' : ''}</h3>
    <p>${description}</p><div class="frames">
      <figure><figcaption>Phone · 320 px</figcaption><div class="preview">${frame(320, 'phone')}</div></figure>
      <figure><figcaption>Desktop · 1120 px</figcaption>
        <div class="preview" role="region" aria-label="${variant} desktop preview" tabindex="0">${frame(1120, 'desktop')}</div></figure>
    </div></section>`;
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
const chapterIndex = comparison('Chapter index', 'Each chapter’s seal is repeated on its opening and navigation links.', index(indexSample, {}), false);

process.stdout.write(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Shattered Dao Heart design review</title>
<style>
body{font:1rem system-ui,sans-serif;background:#f1ede5;color:#222c24;max-width:96rem;margin:2rem auto}
body>h1,body>h2,body>p,body>details,section>h3,section>p,figcaption{margin-inline:1rem}
section{margin-block:2.5rem}figure{margin:0}figcaption{margin-block-end:.5rem}
.frames{display:grid;grid-template-columns:minmax(0,320px) minmax(0,1120px);gap:1rem;padding-inline:1rem}
.preview{overflow:auto;border-block:1px solid #aaa18d}
.preview:focus-visible{outline:2px solid #873d33;outline-offset:-2px}
iframe{display:block;border:0;background:white}
pre{white-space:pre-wrap;overflow-wrap:anywhere}
@media(max-width:740px){.frames{grid-template-columns:minmax(0,1fr);padding-inline:0}}
</style>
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
