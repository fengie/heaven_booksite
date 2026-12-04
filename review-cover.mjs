import { readFile } from 'node:fs/promises';
import { coverDesigns, publishedCover, reviewOrder } from './cover-design.mjs';
import { home } from './view.mjs';

const css = await readFile(new URL('./site.css', import.meta.url), 'utf8');
const escapeAttribute = html => html.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
  .replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const chapters = [{ slug: 'preview', number: 0, title: 'Synthetic chapter for layout review' }];
const alternatives = reviewOrder.map(variant => {
  const page = home(chapters, {}, variant)
    .replace('<link rel="stylesheet" href="/site.css">', () => `<style>${css}</style>`)
    .replace('<script src="/site.js" defer></script>', '');
  const frame = (width, label) => `<iframe sandbox title="${variant} on ${label}" width="${width}" height="790" srcdoc="${escapeAttribute(page)}"></iframe>`;
  return `<section><h2>${variant}${variant === publishedCover ? ' · current choice' : ''}</h2>
    <p>${coverDesigns[variant]}</p><div class="frames">${frame(1120, 'desktop')}${frame(390, 'phone')}</div></section>`;
});

process.stdout.write(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Shattered Dao Heart cover review</title>
<style>body{font:1rem system-ui,sans-serif;background:#f1ede5;color:#222c24;margin:2rem}section{margin-block:2.5rem}.frames{display:flex;gap:1rem;overflow:auto}iframe{flex:none;border:1px solid #aaa18d;background:white}</style>
</head><body><h1>Shattered Dao Heart cover review</h1><p>Desktop and phone previews with the same synthetic chapter.</p>
${alternatives.join('\n')}</body></html>\n`);
