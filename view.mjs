import { createHash } from 'node:crypto';
import { coverDesigns, publishedCover } from './cover-design.mjs';
import { chapterOpenings, chapterSeal, selectChapterOpening } from './chapter-design.mjs';

export const title = 'Shattered Dao Heart';
const author = 'YouHui WuGui';
const safe = value => String(value ?? '').replace(/[&<>"']/g, character =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

export function layout(page, content, links, studio = false) {
  const link = (label, url) => url ? `<a href="${safe(url)}" rel="noopener noreferrer">${label}</a>` : '';
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="description" content="Read Shattered Dao Heart by YouHui WuGui.">
${studio ? '<meta name="robots" content="noindex,nofollow">' : ''}
<title>${safe(page)} · ${title}</title><link rel="stylesheet" href="/site.css">
<script src="/site.js" defer></script></head>
<body><a class="skip" href="#main">Skip to content</a>
<header class="mast"><a class="brand" href="/" aria-label="Shattered Dao Heart home"><span lang="zh">心</span> Shattered Dao Heart</a>
<nav aria-label="Main"><a href="/chapters">Chapters</a>${link('Patreon', links.patreon)}${link('Author links', links.author)}</nav></header>
<main id="main">${content}</main>
<footer class="foot"><a href="/">Shattered Dao Heart</a><span>Written and illustrated by ${author}</span><a href="/studio">Author studio</a></footer>
</body></html>`;
}

export const ordered = chapters => chapters.sort((a, b) => a.number - b.number || a.slug.localeCompare(b.slug));
const chapterName = chapter => chapter.number === 0 ? 'Prologue' : `Chapter ${chapter.number}`;
const chapterUrl = chapter => '/read/' + chapter.slug;
function folioMark(opening, slug) {
  const seal = slug ? `<span class="chapter-seal">${Array.from(chapterSeal(slug), cell =>
    cell === '1' ? '<b></b>' : '<i></i>').join('')}</span>` : '';
  return `<span class="folio-mark" data-opening="${opening}" aria-hidden="true">${seal}</span>`;
}
const chapterCard = chapter => `<li data-chapter-number="${chapter.number}"><a href="${chapterUrl(chapter)}">
${folioMark(selectChapterOpening(chapter), chapter.slug)}
<span class="index-entry"><span>${chapterName(chapter)}</span><strong>${safe(chapter.title)}</strong></span>
<span aria-hidden="true">→</span></a></li>`;

export function sitemap(chapters, origin) {
  const paths = ['/', '/chapters', ...chapters.map(chapterUrl)];
  const locations = paths.map(path => `<url><loc>${safe(new URL(path, origin).href)}</loc></url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${locations.join('\n')}\n</urlset>\n`;
}

export function home(chapters, links, cover = publishedCover) {
  if (!Object.hasOwn(coverDesigns, cover)) throw new TypeError('Unknown Booksite cover composition.');
  const first = chapters[0];
  const latest = chapters.at(-1);
  return layout('Home', `<section class="hero" data-cover="${cover}">
<div class="hero-text"><p class="edition">A cultivation novel</p><h1>Shattered<br>Dao Heart</h1>
<p class="byline">By ${author} <span lang="zh">有悔无归</span></p>
<div class="actions"><a class="button primary" href="${first ? chapterUrl(first) : '/chapters'}">${first ? 'Start reading' : 'Browse chapters'} <span aria-hidden="true">→</span></a>
${first ? `<a class="button quiet" data-resume="${safe(chapters.map(chapter => chapter.slug).join(' '))}" hidden>Continue reading</a>` : ''}
${latest && latest !== first ? `<a class="button quiet" href="${chapterUrl(latest)}">Latest chapter</a>` : ''}</div>
</div><figure class="art">
<div class="paper" aria-hidden="true"><div class="art-well"></div><span class="cover-seal" lang="zh">心</span></div>
<figcaption>Space for the author’s cover illustration</figcaption></figure>
</section><section class="catalog recent"><div class="section-head"><h2>Chapters</h2><a href="/chapters">Chapter index →</a></div>
${chapters.length ? `<ol class="chapter-list">${chapters.slice(-3).reverse().map(chapterCard).join('')}</ol>` : '<p class="empty">Chapters will appear here as they’re published.</p>'}</section>`, links);
}

export function index(chapters, links) {
  return layout('Chapters', `<section class="catalog chapter-index"><h1>Chapters</h1>
${chapters.length ? `<a class="chapter-turn index-resume" data-index-resume hidden>
<span class="folio-mark" aria-hidden="true"></span><span class="chapter-turn-copy">
<span class="edition">Continue reading</span><strong data-resume-title></strong></span></a>
<div class="index-search" data-index-search hidden>
<label for="chapter-search">Find a chapter</label><input type="search" id="chapter-search" placeholder="Title or chapter number" autocomplete="off">
</div><p class="index-status" role="status" data-index-status></p>
<ol class="chapter-list" data-chapter-index>${chapters.map(chapterCard).join('')}</ol>` : '<p class="empty">Chapters will appear here as they’re published.</p>'}</section>`, links);
}

function chapterProse(chapter, opening, trackPosition = false) {
  const revision = trackPosition ? createHash('sha256').update(chapter.body).digest('hex').slice(0, 12) : '';
  const scenes = [];
  const paragraphs = [];
  let startsScene = true;
  chapter.body.split(/\n\s*\n/).filter(block => block.trim()).forEach((block, index) => {
    if (/^(?:\*\s*){3}$/.test(block)) {
      startsScene = true;
      return;
    }
    const id = trackPosition ? `passage-${revision}-${index + 1}` : startsScene ? `scene-${scenes.length + 1}` : '';
    if (startsScene) {
      if (scenes.length) paragraphs.push('<hr>');
      scenes.push(id);
    }
    const anchor = id ? ` id="${id}"${startsScene ? ' tabindex="-1"' : ''}` : '';
    const fingerprint = trackPosition ? ` data-passage="${createHash('sha256').update(block).digest('hex').slice(0, 32)}"` : '';
    startsScene = false;
    paragraphs.push(`<p${anchor}${fingerprint}>${safe(block).replaceAll('\n', '<br>')}</p>`);
  });
  const sceneIndex = scenes.length > 1 ? `<details class="scene-index"><summary>Jump to a scene (${scenes.length})</summary>
<ol role="list">${scenes.map((id, index) =>
    `<li><a href="#${id}">${folioMark(opening)}<span>Scene ${index + 1}</span></a></li>`).join('')}</ol></details>` : '';
  return `${sceneIndex}<div class="prose">${paragraphs.join('')}</div>`;
}

function chapterHeading(chapter, opening, heading = 'h1') {
  if (!Object.hasOwn(chapterOpenings, opening)) throw new TypeError('Unknown Booksite chapter opening.');
  return `<header class="chapter-opening" data-opening="${opening}">
<p class="edition">${heading === 'h1' ? folioMark(opening, chapter.slug) : ''}${chapter.number === null ? 'Chapter' : chapterName(chapter)}</p>
<${heading} class="opening-title">${safe(chapter.title)}</${heading}></header>`;
}

const readingControls = `<div class="reading-controls" role="group" aria-label="Reading preferences" hidden>
<label>Text size <select data-text-size>
<option value="regular">Regular</option><option value="large">Large</option><option value="largest">Largest</option>
</select></label>
<label>Reading theme <select data-reading-theme>
<option value="device">Follow device</option><option value="paper">Paper</option><option value="ink">Ink</option>
</select></label></div>`;

function chapterIllustration(chapter, opening) {
  return chapter.illustration === true ? `<figure class="chapter-illustration">
<div class="chapter-art-well" aria-hidden="true">${folioMark(opening)}</div>
<figcaption>Chapter illustration placeholder</figcaption></figure>` : '';
}

function chapterTurn(chapter, direction) {
  return `<a class="chapter-turn" rel="${direction}" href="${chapterUrl(chapter)}">
${folioMark(selectChapterOpening(chapter), chapter.slug)}<span class="chapter-turn-copy"><span class="edition">${direction === 'prev' ? 'Previous chapter' : 'Next chapter'}</span>
<strong>${safe(chapter.title)}</strong></span></a>`;
}

export function reader(chapter, before, after, links, opening = selectChapterOpening(chapter)) {
  const navigation = `<nav class="chapter-nav" aria-label="Chapter navigation">
${before ? `<a rel="prev" href="${chapterUrl(before)}">← Previous</a>` : '<span></span>'}
<a href="/chapters">Chapter index</a>
${after ? `<a rel="next" href="${chapterUrl(after)}">Next →</a>` : '<span></span>'}</nav>`;
  const chapterTurns = `<nav class="chapter-turns" aria-label="Continue through the book">
${before || after ? `<div class="chapter-turn-list">${before ? chapterTurn(before, 'prev') : ''}
${after ? chapterTurn(after, 'next') : ''}</div>` : ''}<a href="/chapters">Chapter index</a></nav>`;
  return layout(chapter.title, `<article class="reader" data-reader data-chapter="${chapter.slug}">
${chapterHeading(chapter, opening)}${readingControls}
${navigation}${chapterIllustration(chapter, opening)}${chapterProse(chapter, opening, true)}${chapterTurns}</article>`, links);
}

export function draftPreview(chapter, links, { unsaved = false } = {}) {
  const opening = selectChapterOpening(chapter);
  const notice = unsaved ? 'Unsaved preview. Your changes are still in the editor tab.' :
    `Private draft preview · <a href="/studio?chapter=${chapter.slug}">Return to editor</a>`;
  return layout('Draft preview', `<article class="reader" data-reading-preview>
<p class="notice">${notice}</p>
${chapterHeading(chapter, opening)}${readingControls}
${chapterIllustration(chapter, opening)}${chapterProse(chapter, opening)}</article>`, links, true);
}

export function studioConflict(slug, submitted, links) {
  const copy = submitted ? `<p>Copy your unsaved text before leaving this page. The latest saved chapter is unchanged.</p>
<h2>${safe(submitted.title)}</h2>
<p>${chapterName(submitted)} · ${safe(submitted.opening ?? 'automatic')} opening</p>
${submitted.illustration === true ? '<p>Illustration space selected.</p>' : ''}
<label>Unsaved chapter text<textarea rows="14" readonly>${safe(submitted.body)}</textarea></label>` :
    '<p>Review the latest saved chapter before trying again.</p>';
  return layout('Chapter changed', `<section class="studio"><h1>Chapter changed</h1>
${copy}<a href="/studio?chapter=${safe(slug)}">Open latest saved chapter</a></section>`, links, true);
}

export function studio(records, selected, links, message = '') {
  const chapter = selected?.draft;
  const sample = chapter ?? { number: null, title: 'Chapter title' };
  const openingLabel = opening => opening[0].toUpperCase() + opening.slice(1);
  const openingOptions = Object.keys(chapterOpenings).map(opening =>
    `<option value="${opening}"${chapter?.opening === opening ? ' selected' : ''}>${openingLabel(opening)}</option>`).join('');
  const openingExamples = Object.keys(chapterOpenings).map(opening =>
    `<section class="opening-example"><div class="opening-example-label"><h2>${openingLabel(opening)}</h2>
<button type="button" class="button" data-choose-opening="${opening}" aria-pressed="${chapter?.opening === opening}" hidden>Use ${openingLabel(opening)}</button></div>
${chapterHeading(sample, opening, 'h3')}</section>`).join('');
  const chapterList = records.map(record => {
    const current = record.draft.slug === chapter?.slug ? ' aria-current="page"' : '';
    const state = record.hasUnpublishedChanges ? 'Published · unpublished changes' :
      record.published ? 'Published' : 'Private draft';
    return `<li><a href="/studio?chapter=${record.draft.slug}"${current}>${safe(record.draft.title)}</a>
<small class="publication-state">${state}</small></li>`;
  }).join('');
  return layout('Author studio', `<section class="studio"><a href="/chapters">← Chapter index</a><h1>Author studio</h1>
${message ? `<p role="status" class="notice">${safe(message)}</p>` : ''}
<div class="studio-layout"><aside><h2>Chapters</h2><p><a href="/studio">New chapter</a></p>
${records.length ? `<ul>${chapterList}</ul>` : '<p>No chapters yet.</p>'}</aside>
<div><form method="post" action="/studio" rel="noopener">
<input type="hidden" name="revision" value="${safe(selected?.revision)}">
<div class="fields"><label>Chapter number<input name="number" type="number" min="0" max="10000" required value="${safe(chapter?.number)}"></label>
<label>Chapter URL slug<input name="slug" required maxlength="96" pattern="[a-z0-9]+(-[a-z0-9]+)*" ${chapter ? 'readonly' : ''} value="${safe(chapter?.slug)}"></label></div>
<label>Title<input name="title" required maxlength="160" value="${safe(chapter?.title)}"></label>
<label>Chapter opening<select name="opening"><option value="">Automatic</option>${openingOptions}</select></label>
<details class="opening-comparison" data-opening-comparison>
<summary>Compare chapter openings</summary>${openingExamples}</details>
<label class="illustration-option"><input type="checkbox" name="illustration" value="yes"${chapter?.illustration === true ? ' checked' : ''}> Reserve space for a chapter illustration</label>
<label>Load manuscript file<input type="file" accept=".txt,.md,text/plain,text/markdown" data-import></label>
<p data-file-status role="status"></p>
<label>Chapter text<textarea name="body" rows="16" required maxlength="180000">${safe(chapter?.body)}</textarea></label>
<p>Use blank lines between paragraphs. A line of three asterisks makes a scene break.</p>
<div class="actions"><button class="button" name="intent" value="draft">Save draft</button>
<button class="button" name="intent" value="preview" formtarget="_blank">Preview unsaved chapter</button>
<button class="button primary" name="intent" value="publish">Publish chapter</button>
${chapter ? `<a href="/studio?chapter=${chapter.slug}&amp;view=preview">Preview saved draft</a>` : ''}
${selected?.published ? `<a href="${chapterUrl(selected.published)}">View published chapter</a>` : ''}</div>
</form>
${selected?.published ? `<details class="unpublish"><summary>Take the chapter offline</summary>
<form method="post" action="/studio"><input type="hidden" name="slug" value="${chapter.slug}">
<input type="hidden" name="revision" value="${safe(selected.revision)}">
<p>The public chapter will be removed. Your saved draft will remain in the studio.</p>
<button class="button" name="intent" value="unpublish">Unpublish chapter</button></form></details>` : ''}
</div></div></section>`, links, true);
}
