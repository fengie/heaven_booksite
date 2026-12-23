import { createHash, randomUUID } from 'node:crypto';
import { coverDesigns, publishedCover } from './cover-design.mjs';
import { chapterOpenings, chapterSeal, selectChapterOpening } from './chapter-design.mjs';
import { compareChapterParagraphs } from './chapter-differences.mjs';
import { maxManuscriptBytes, maxManuscriptLength } from './manuscript-import.mjs';
import { chapterReviewSnapshot, isChapterPlan, editionDigest, worldbuildingKinds } from './store.mjs';

export const title = 'Shattered Dao Heart';
const author = 'YouHui WuGui';
const safe = value => String(value ?? '').replace(/[&<>"']/g, character =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

const themeOptions = '<option value="device">Follow device</option><option value="paper">Light</option><option value="ink">Dark</option>';

export function layout(page, content, links, studio = false) {
  const link = (label, url) => url ? `<a href="${safe(url)}" rel="noopener noreferrer">${label}</a>` : '';
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="description" content="${safe(links.novel ? 'Read ' + links.novel.title + ' by ' + (links.novel.authorName ?? author) + '.' : 'Read Shattered Dao Heart by YouHui WuGui.')}">
${studio ? '<meta name="robots" content="noindex,nofollow">' : ''}
<title>${safe(page)} · ${title}</title><link rel="stylesheet" href="/site.css">
<link rel="manifest" href="/app.webmanifest"><link rel="apple-touch-icon" href="/app-icon-180.png">
<meta name="theme-color" content="#eee7da"><script src="/site.js" defer></script></head>
<body><a class="skip" href="#main">Skip to content</a>
<header class="mast"><a class="brand" href="/" aria-label="Shattered Dao Heart home"><span lang="zh">心</span> Shattered Dao Heart</a>
<nav aria-label="Main"><a href="/novels">Novels</a><a href="${bookUrl(links.novel)}">Chapters</a><a href="/profile">Profile</a>${links.accounts ? '<a href="/account">Account</a>' : ''}${link('Patreon', links.patreon)}${link('Author links', links.author)}<select data-app-theme aria-label="Appearance" hidden>${themeOptions}</select></nav></header>
<main id="main">${content}</main>
<footer class="foot"><a href="/">Shattered Dao Heart</a><a href="/install">Install app</a><a href="/studio">Author studio</a></footer>
</body></html>`;
}

export function installApp(links) {
  return layout('Install Booksite', `<section class="catalog">
<h1>Install Heaven Booksite</h1>
<p>Open Booksite from your home screen or desktop. The app connects to this site to load books, posts and your account.</p>
<h2>Windows preview · v0.1.0</h2>
<p><a class="button primary" href="https://github.com/fengie/heaven_booksite/releases/download/v0.1.0/HeavenBooksite-v0.1.0-win-x64.zip" rel="noopener noreferrer">Download Windows preview</a> Windows x64 · 44.2 MiB</p>
<div id="preview-check" hidden>
<label for="preview-zip">Check your downloaded ZIP</label>
<p id="preview-help">Your browser checks the file on this device without uploading it.</p>
<input type="file" id="preview-zip" accept=".zip" data-archive-bytes="46393649" aria-describedby="preview-help">
<p id="preview-result" role="status"></p>
</div>
<details><summary>Check manually with SHA-256</summary>
<p>In PowerShell, run <code>Get-FileHash HeavenBooksite-v0.1.0-win-x64.zip</code> in the download folder. Compare the hash with the value below and SHA256SUMS.txt on the <a href="https://github.com/fengie/heaven_booksite/releases/tag/v0.1.0">release page</a>.</p>
<code id="preview-digest">620b31e320bd24d76d98afe0c7575e57a0256a6debea7912472bbff2dfb84f53</code></details>
<p>Only after the hash matches, extract the entire ZIP and open HeavenBooksite.exe.</p>
<p>The Windows app needs a reachable Booksite HTTPS address trusted by Windows. Enter the address supplied by your Booksite host when prompted.</p>
<h2 data-install-instructions tabindex="-1">Install from your browser</h2>
<p><button class="button primary" type="button" data-install-app hidden>Install Booksite</button></p>
<h2>iPhone and iPad</h2>
<p>In Safari, open Share, choose Add to Home Screen, then turn on Open as Web App when shown.</p>
<h2>Android</h2>
<p>In Chrome, open the menu and choose Install app or Add to Home screen.</p>
<h2>Computer</h2>
<p>In Chrome or Edge, use the install icon in the address bar or the browser’s app menu.</p>
</section>`, links);
}

export const ordered = chapters => chapters.sort((a, b) => a.number - b.number || a.slug.localeCompare(b.slug));
const chapterName = chapter => chapter.number === 0 ? 'Prologue' : `Chapter ${chapter.number}`;
const bookUrl = novel => novel ? '/novels/' + novel.slug : '/chapters';
const studioUrl = novel => novel ? (novel.owner ? '/account/novels/' : '/studio/novels/') + novel.slug : '/studio';
const chapterUrl = (chapter, novel) => (novel ? bookUrl(novel) : '') + '/read/' + chapter.slug;
const chapterIdentity = (chapter, novel) => novel ? novel.slug + '/' + chapter.slug : chapter.slug;
function folioMark(opening, slug) {
  const seal = slug ? `<span class="chapter-seal">${Array.from(chapterSeal(slug), cell =>
    cell === '1' ? '<b></b>' : '<i></i>').join('')}</span>` : '';
  return `<span class="folio-mark" data-opening="${opening}" aria-hidden="true">${seal}</span>`;
}
const chapterCard = (chapter, novel) => `<li data-chapter-number="${chapter.number}"><a href="${chapterUrl(chapter, novel)}">
${folioMark(selectChapterOpening(chapter, novel), chapterIdentity(chapter, novel))}
<span class="index-entry"><span>${chapterName(chapter)}</span><strong>${safe(chapter.title)}</strong></span>
<span aria-hidden="true">→</span></a></li>`;

export function sitemap(chapters, origin, novels = []) {
  const paths = ['/', '/chapters', '/novels', '/profile', ...chapters.map(chapter => chapterUrl(chapter)),
    ...novels.flatMap(({ novel, chapters }) => [bookUrl(novel), ...chapters.map(chapter => chapterUrl(chapter, novel))])];
  const locations = paths.map(path => `<url><loc>${safe(new URL(path, origin).href)}</loc></url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${locations.join('\n')}\n</urlset>\n`;
}

export function home(chapters, links, cover = publishedCover) {
  if (!Object.hasOwn(coverDesigns, cover)) throw new TypeError('Unknown Booksite cover composition.');
  const first = chapters[0];
  const latest = chapters.at(-1);
  const artwork = links.coverArtwork;
  return layout('Home', `<section class="hero" data-cover="${cover}">
<div class="hero-text"><h1>Shattered<br>Dao Heart</h1>
<p class="byline">By ${author} <span lang="zh">有悔无归</span></p>
<div class="actions"><a class="button primary" href="${first ? chapterUrl(first) : '/chapters'}">${first ? 'Start reading' : 'Browse chapters'} <span aria-hidden="true">→</span></a>
${first ? `<a class="button quiet" data-resume="${safe(chapters.map(chapter => chapter.slug).join(' '))}" hidden>Continue reading</a>` : ''}
${latest && latest !== first ? `<a class="button quiet" href="${chapterUrl(latest)}">Latest chapter</a>` : ''}</div>
</div><figure class="art">
<div class="paper"${artwork ? '' : ' aria-hidden="true"'}><div class="art-well">${artwork ? postImage(artwork, '/profile') : ''}</div><span class="cover-seal" lang="zh" aria-hidden="true">心</span></div>
</figure>
</section><section class="catalog recent"><div class="section-head"><h2>Chapters</h2><a href="/chapters">Chapter index →</a></div>
${chapters.length ? `<ol class="chapter-list">${chapters.slice(-3).reverse().map(chapter => chapterCard(chapter)).join('')}</ol>` : '<p class="empty">0 chapters</p>'}</section>`, links);
}

export function index(chapters, links, cover) {
  const novel = links.novel;
  return layout(novel?.title ?? 'Chapters', `<section class="catalog chapter-index">${novel ?
    `<a href="/novels">← All novels</a><h1>${safe(novel.title)}</h1>
<div class="novel-introduction">
${cover ? `<figure class="novel-frontispiece">${postImage(cover, memberUrl(novel.owner ?? 'owner'))}</figure>` : ''}
<div>
<p>By ${novel.offline ? safe(novel.authorName) : `<a href="${memberUrl(novel.owner ?? 'owner')}">${safe(novel.authorName ?? author)}</a>`}</p>
<p class="synopsis">${safe(novel.synopsis)}</p></div></div><h2>Chapters</h2>` : '<h1>Chapters</h1>'}
${chapters.length ? `<div class="chapter-index-body">
<aside class="chapter-index-tools" aria-label="Chapter tools">
${novel?.offline ? '<a href="/local">Back to this device</a>' : `<a href="${bookUrl(novel)}?download=booksite" download>Download novel</a>`}
<a class="chapter-turn index-resume" data-index-resume hidden>
<span class="folio-mark" aria-hidden="true"></span><span class="chapter-turn-copy">
<span class="edition">Continue reading</span><strong data-resume-title></strong></span></a>
<div class="index-search" data-index-search hidden>
<label for="chapter-search">Find a chapter</label><input type="search" id="chapter-search" placeholder="Title or chapter number" autocomplete="off">
</div>
</aside>
<div class="chapter-index-results">
<p class="index-status" role="status" data-index-status></p>
<ol class="chapter-list" data-chapter-index>${chapters.map(chapter => chapterCard(chapter, novel)).join('')}</ol>
</div></div>` : '<p class="empty">0 chapters</p>'}</section>`, links);
}

export function novelShelf(novels, links) {
  const novelCard = (novel, href) => `<li><a href="${href}"><strong>${safe(novel.title)}</strong></a>
${novel.authorName ? `<p>By ${safe(novel.authorName)}</p>` : ''}
${novel.synopsis ? `<p class="synopsis">${safe(novel.synopsis)}</p>` : ''}</li>`;
  return layout('Novels', `<section class="catalog"><h1>Novels</h1><ul class="novel-shelf">
${novelCard({ title }, '/chapters')}${novels.map(({ novel }) => novelCard(novel, bookUrl(novel))).join('')}</ul></section>`, links);
}

export function novelStudio(novels, links, person) {
  const prefix = person ? '/account/novels' : '/studio/novels';
  return layout('Manage novels', `<section class="studio" data-novel-creation>${person ? '<a href="/account">← Account</a>' : ''}<h1>Manage novels</h1><ul>
${person ? '' : `<li><a href="/studio">${title}</a></li>`}${novels.map(novel =>
    `<li><a href="${studioUrl(novel)}">${safe(novel.title)}</a></li>`).join('')}</ul>
${novels.length >= (person ? 2 : 1) ? `<p><a href="${prefix}?view=editions">Compare editions</a></p>` : ''}
<p><a href="${prefix}?view=import-manuscript">Import manuscript</a>${person ? '' : ' · <a href="/studio/novels?view=bulk-sources">Import documents or Google Drive</a>'}</p>
<form method="post" action="${prefix}"><h2>Create a novel</h2>
<label>Novel URL slug<input name="slug" required maxlength="96" pattern="[a-z0-9]+(-[a-z0-9]+)*"></label>
<label>Novel title<input name="title" required maxlength="160"></label>
<label>Synopsis<textarea name="synopsis" rows="5" maxlength="1500"></textarea></label>
<label>Start from<select name="forkFrom"><option value="">Empty novel</option>
${person ? '' : `<option value=".original">${title}</option>`}${novels.map(novel =>
  `<option value="${novel.slug}">${safe(novel.title)}</option>`).join('')}</select></label>
<button class="button primary" type="submit">Create novel</button></form></section>`, links, true);
}

export function studioManuscriptImport(links, prefix, input = {}, { plan, proof, problem } = {}) {
  const field = key => safe(input[key] ?? '');
  const hasPendingInput = ['slug', 'title', 'synopsis', 'source'].some(key => input[key]);
  return layout('Import manuscript', `<section class="studio">
  <p><a href="${prefix}">← Manage novels</a></p><h1>Import manuscript</h1>
  <p>Create a new novel from plain text. Use <code>Prologue</code>, <code>Chapter 12: Title</code>, or <code>Chapter XII</code> with a blank line before and after each heading. Markdown chapter headings also work. Keep the chapter numbers in reading order.</p>
  ${problem ? `<p class="notice" role="alert">${safe(problem)}</p>` : ''}
  <form method="post" action="${prefix}?view=import-manuscript"${hasPendingInput ? ' data-unsaved-manuscript' : ''}>
  <label>New novel slug<input name="slug" required maxlength="96" pattern="[a-z0-9]+(-[a-z0-9]+)*" value="${field('slug')}"></label>
  <label>Novel title<input name="title" required maxlength="160" value="${field('title')}"></label>
  <label>Synopsis<textarea name="synopsis" rows="4" maxlength="1500">${field('synopsis')}</textarea></label>
  <label>Load manuscript files<input type="file" accept=".txt,.md,text/plain,text/markdown" data-import="source" data-max-file-bytes="${maxManuscriptBytes}" multiple></label>
  <p data-file-status role="status"></p>
  <label>Manuscript<textarea name="source" rows="18" maxlength="${maxManuscriptLength}" required>
${field('source')}</textarea></label>
  <button class="button" type="submit" name="action" value="preview">Preview manuscript</button>
  ${plan ? `<section><h2>Unpublished draft preview</h2>
  <ol>${plan.chapters.map(({ chapter, range }) => `<li><details>
  <summary>${chapterName(chapter)} · ${safe(chapter.title)} · Lines ${range.headingLine}–${range.lastLine}</summary>
  <label>Chapter text<textarea rows="10" readonly>
${safe(chapter.body)}</textarea></label></details></li>`).join('')}</ol>
  <input type="hidden" name="proof" value="${proof}">
  <button class="button primary" type="submit" name="action" value="commit">Create private drafts</button></section>` : ''}
  </form></section>`, links, true);
}

export function studioEditions(editions, selected, links, prefix, { mappings = [], mapping, proof, stale } = {}) {
  const options = active => editions.map(edition =>
    `<option value="${safe(edition.key)}"${edition.key === active?.key ? ' selected' : ''}>${safe(edition.title)}</option>`).join('');
  const side = (edition, input, label) => {
    const checked = new Set(edition.chapters.map(record => record.draft.slug));
    return `<fieldset><legend>${label} · ${safe(edition.title)}</legend>
    ${edition.outline.map(chapter => `<label class="illustration-option">
      <input type="checkbox" name="${input}" value="${chapter.slug}"${checked.has(chapter.slug) ? ' checked' : ''}>
      ${chapterName(chapter)} · ${safe(chapter.title)}</label>`).join('') || '<p>No saved chapters yet.</p>'}</fieldset>`;
  };
  const reading = edition => `<section><h2>${safe(edition.title)}</h2>
    ${edition.chapters.map(({ draft, revision }) => `<section><h3>${chapterName(draft)} · ${safe(draft.title)}</h3>
    <p><a href="${studioUrl(edition.novel)}?chapter=${draft.slug}">Open chapter editor</a></p>
    ${revision ? `<p class="edition">Saved revision <code>${safe(revision)}</code></p>` : ''}
    <label>Saved text<textarea rows="12" readonly>
${safe(draft.body)}</textarea></label></section>`).join('') || '<p>No chapter selected on this side.</p>'}</section>`;
  const hidden = (name, value) => `<input type="hidden" name="${name}" value="${safe(value)}">`;
  const drafts = selected.map(edition => ({ name: edition.title,
    body: edition.chapters.map(record => record.draft.body).join('\n\n') }));
  const hasComparison = selected.some(edition => edition.chapters.length > 0);
  const address = selected.length ? new URLSearchParams({
    view: 'editions', left: selected[0].key, right: selected[1].key
  }) : null;
  const selectionFields = hidden('proof', proof) + selected.map((edition, index) => edition.chapters.map(record =>
    hidden(index === 0 ? 'leftChapter' : 'rightChapter', record.draft.slug)).join('')).join('');
  const worldbuilding = selected.length && selected.every(edition => edition.worldbuilding);
  return layout('Compare editions', `<section class="studio"><p><a href="${prefix}">← Manage novels</a></p>
    <h1>Compare editions</h1>
    <form method="get" action="${prefix}" class="actions">
    ${hidden('view', 'editions')}
    <label>Left edition<select name="left" required><option value="">Choose edition</option>${options(selected[0])}</select></label>
    <label>Right edition<select name="right" required><option value="">Choose edition</option>${options(selected[1])}</select></label>
    <button class="button" type="submit">Open editions</button></form>
    ${mappings.length ? `<details${mapping ? ' open' : ''}><summary>Saved correspondences</summary><ul>${mappings.map(item =>
      `<li><a href="${prefix}?${safe(address)}&amp;mapping=${item.id}"${mapping?.id === item.id ? ' aria-current="page"' : ''}>
      ${safe(item.name)}</a></li>`).join('')}</ul></details>` : ''}
    ${mapping ? `<p class="notice">${stale ? 'The chapter revisions have changed since this correspondence was saved. The current text is shown below.' :
      'This correspondence matches the saved chapter revisions.'}</p>` : ''}
    ${selected.length ? `<form method="get" action="${prefix}">
      ${hidden('view', 'editions')}${hidden('left', selected[0].key)}${hidden('right', selected[1].key)}
      <p>Select up to four corresponding chapters per side. Leave one side empty to read unmatched material.</p>
      <div class="chapter-alternatives">${side(selected[0], 'leftChapter', 'Left')}${side(selected[1], 'rightChapter', 'Right')}</div>
      <label class="illustration-option"><input type="checkbox" name="worldbuilding" value="yes"${worldbuilding ? ' checked' : ''}>Compare worldbuilding</label>
      <p><button class="button primary" type="submit">Compare selected chapters</button></p></form>` : ''}
    ${hasComparison ? `<div class="chapter-alternatives">${selected.map(reading).join('')}</div>
      ${chapterDifferences(drafts[0], drafts[1])}
      <form method="post" action="${prefix}?${safe(address)}" class="actions">
      ${selectionFields}
      <label>Correspondence name<input name="name" maxlength="80" required></label>
      <button class="button" type="submit">Save correspondence</button>
      <button class="button" type="submit" name="format" value="json" formnovalidate
        formaction="${prefix}?${safe(address)}&amp;export=review">Download selected chapters for review</button>
      <button class="button" type="submit" name="format" value="text" formnovalidate
        formaction="${prefix}?${safe(address)}&amp;export=review">Download readable review copy</button></form>` : ''}
    ${worldbuilding ? editionWorldbuilding(selected) : ''}</section>`, links, true);
}

function editionWorldbuilding([left, right]) {
  const leftNotes = new Map(left.worldbuilding.map(note => [note.id, note]));
  const rightNotes = new Map(right.worldbuilding.map(note => [note.id, note]));
  const keys = new Set([...leftNotes.keys(), ...rightNotes.keys()]);
  const readNote = (note, edition) => `<div><h3>${safe(edition.title)}</h3>${note ?
    `<p><a href="${studioUrl(edition.novel)}?view=worldbuilding&amp;note=${note.id}">${safe(note.title)}</a> · ${worldbuildingKinds[note.kind]}</p>
    <p>${safe(note.body)}</p>` : '<p>No related note in this edition.</p>'}</div>`;
  return `<section><h2>Worldbuilding comparison</h2>${[...keys].map(id => {
    const a = leftNotes.get(id);
    const b = rightNotes.get(id);
    const heading = a && b ? (a.revision === b.revision ? 'Shared revision' : 'Diverged since the fork') : 'Edition-only note';
    return `<h3>${heading}</h3><div class="chapter-difference">${readNote(a, left)}${readNote(b, right)}</div>`;
  }).join('') || '<p>No worldbuilding notes in either edition.</p>'}</section>`;
}

export function studioWorldbuilding({ notes, base }, id, links, { saved, submitted } = {}) {
  const editor = studioUrl(links.novel);
  const address = editor + '?view=worldbuilding';
  const selected = notes.find(note => note.id === id);
  const inherited = base.find(note => note.id === id);
  const title = selected ? 'Edit note' : 'New note';
  return layout('Worldbuilding', `<section class="studio"><a href="${editor}">← Chapter studio</a><h1>Worldbuilding</h1>
  ${links.novel ? `<h2>${safe(links.novel.title)}</h2>` : ''}
  ${saved ? '<p role="status" class="notice">Worldbuilding note saved.</p>' : ''}
  ${submitted ? `<p class="notice">This note changed in another session. Copy your unsaved text before editing again.</p>
    <label>Unsaved title<input value="${safe(submitted.title)}" readonly></label>
    <label>Unsaved statement<textarea rows="8" readonly>
${safe(submitted.body)}</textarea></label><p><a href="${address}${selected ? '&amp;note=' + selected.id : ''}">Open latest note</a></p>` : ''}
  <div class="studio-layout"><aside><h2>Notes</h2><p><a href="${address}">New note</a></p>
  ${notes.length ? `<ul>${notes.map(note => `<li><a href="${address}&amp;note=${note.id}"${id === note.id ? ' aria-current="page"' : ''}>
    ${safe(note.title)}</a><small class="publication-state">${worldbuildingKinds[note.kind]}</small></li>`).join('')}</ul>` : '<p>No notes yet.</p>'}</aside>
  ${submitted ? '' : `<form method="post" action="${address}"><h2>${title}</h2>
  <input type="hidden" name="id" value="${safe(selected?.id)}"><input type="hidden" name="revision" value="${safe(selected?.revision)}">
  <label>Kind<select name="kind">${Object.entries(worldbuildingKinds).map(([kind, name]) =>
    `<option value="${kind}"${selected?.kind === kind ? ' selected' : ''}>${name}</option>`).join('')}</select></label>
  <label>Note title<input name="title" maxlength="120" value="${safe(selected?.title)}" required></label>
  <label>Statement<textarea name="body" rows="10" maxlength="8000" required>
${safe(selected?.body)}</textarea></label>
  <button class="button primary" type="submit">Save note</button></form>`}
  </div>
  ${inherited ? selected?.revision === inherited.revision ? '<p>This note is inherited from the fork base.</p>' :
    `<details><summary>Read the inherited note</summary><h2>${safe(inherited.title)}</h2><p>${safe(inherited.body)}</p></details>` : ''}
  </section>`, links, true);
}

export function editNovelDetails(novel, links, { saved, submitted, submittedCover, photos = [] } = {}) {
  const editor = studioUrl(novel);
  const settings = editor + '/settings';
  const details = submitted ?? novel;
  const coverBase = novel.owner ? memberUrl(novel.owner) : '/profile';
  const coverNote = submittedCover
    ? `<p>You selected <a href="${safe(postUrl(submittedCover, coverBase))}">${safe(submittedCover.alt)}</a> as the cover artwork.</p>`
    : submitted?.coverPostId === null ? '<p>You selected no cover artwork.</p>' : '';
  return layout('Novel settings', `<section class="studio"><a href="${editor}">← Chapter studio</a>
<h1>Novel settings</h1>
${saved ? '<p role="status">Novel details saved.</p>' : ''}
${submitted ? '<p>This novel has a newer saved version. Copy your changes before opening it.</p>' :
    '<p>Readers see these details when the novel has a published chapter.</p>'}
<form method="post" action="${settings}">
<input type="hidden" name="revision" value="${safe(novel.revision ?? '')}">
<label>Novel title<input name="title" required maxlength="160" value="${safe(details.title)}"${submitted ? ' readonly' : ''}></label>
<label>Synopsis<textarea name="synopsis" rows="5" maxlength="1500"${submitted ? ' readonly' : ''}>${safe(details.synopsis)}</textarea></label>
${!submitted && (photos.length || novel.coverPostId) ? coverSelect(photos, novel.coverPostId) : ''}
${coverNote}
${submitted ? `<a href="${settings}">Open latest saved details</a>` : '<button class="button primary" type="submit">Save novel details</button>'}
</form></section>`, links, true);
}

const postUrl = (post, base) => base + '/posts/' + post.id;
const postDate = post => `<time datetime="${safe(post.created)}">${safe(post.created.slice(0, 10))}</time>`;
const postImage = (post, base) => post.media ? `<img src="${postUrl(post, base)}/image.webp" alt="${safe(post.alt)}"
${post.short ? '' : ` width="${post.media.width}" height="${post.media.height}"`} loading="lazy" decoding="async">` : '';
const coverSelect = (photos, selectedId) => `<label>Cover artwork (optional)<select name="coverPostId">
<option value="">No cover artwork</option>${photos.map(post =>
    `<option value="${safe(post.id)}"${post.id === selectedId ? ' selected' : ''}>${safe(post.alt)}</option>`).join('')}
</select></label>`;

export function profilePage(bio, posts, links, person, novels = [], view = '') {
  const photosOnly = view === 'photos';
  const heading = view === 'shorts' ? 'Shorts' : view === 'text' ? 'Text posts' : photosOnly ? 'Photos' : 'Posts';
  const name = person?.name ?? author;
  const base = person ? memberUrl(person.handle) : '/profile';
  return layout(name, `<section class="catalog profile"><h1>${safe(name)}</h1>
${person ? `<p>@${safe(person.handle)}</p>` : '<p><a href="/novels">Browse novels</a></p>'}
${bio ? `<p class="synopsis">${safe(bio)}</p>` : ''}
${novels.length ? `<h2>Novels</h2><ul>${novels.map(({ novel }) =>
    `<li><a href="${bookUrl(novel)}">${safe(novel.title)}</a></li>`).join('')}</ul>` : ''}
<nav class="profile-views" aria-label="Profile posts">
<a href="${base}"${view ? '' : ' aria-current="page"'}>All posts</a>
<a href="${base}?view=photos"${photosOnly ? ' aria-current="page"' : ''}>Photos</a>
<a href="${base}?view=text"${view === 'text' ? ' aria-current="page"' : ''}>Text</a>
<a href="${base}?view=shorts"${view === 'shorts' ? ' aria-current="page"' : ''}>Shorts</a>
</nav>
${posts.items.length ? `<ol class="post-grid${photosOnly ? ' photo-grid' : ''}">${posts.items.map(post =>
    `<li><a href="${postUrl(post, base)}" aria-label="${safe((post.body || post.alt).slice(0, 120))}">${postImage(post, base)}
<span>${post.short ? '▶ Short · ' : ''}${safe((post.body || post.alt).slice(0, 160))}</span></a>${postDate(post)}</li>`).join('')}</ol>` :
    `<p class="empty">0 ${heading.toLowerCase()}</p>`}
${posts.next ? `<a href="${base}?${view ? 'view=' + view + '&amp;' : ''}before=${posts.next}">Older ${heading.toLowerCase()}</a>` : ''}</section>`, links);
}

export function profilePost(post, links, person, related) {
  const base = person ? memberUrl(person.handle) : '/profile';
  return layout((post.body || post.alt).slice(0, 100), `<article class="catalog profile"><p><a href="${base}">← ${safe(person?.name ?? author)}’s profile</a></p>
<h1>${post.short ? 'Short' : 'Post'}</h1><p>${postDate(post)}</p>${post.short ?
  `<video controls playsinline preload="metadata" aria-label="${safe(post.alt)}" poster="${postUrl(post, base)}/image.webp" src="${postUrl(post, base)}/clip.webm"></video><p>${safe(post.alt)}</p>` : postImage(post, base)}
${post.body ? `<p class="post-caption">${safe(post.body)}</p>` : ''}
${related ? `<p>Related novel <a href="${safe(related.path)}">${safe(related.title)}</a></p>` : ''}
${discussionView(links.discussion)}</article>`, links);
}

const memberUrl = handle => handle === 'owner' ? '/profile' : '/people/' + handle;

export function registerPage(links, message) {
  return layout('Create account', `<section class="studio"><h1>Create account</h1>
<p>This account stays in this Windows library. It does not sync across devices or lock the owner’s studio.</p>
${message ? `<p role="alert"><strong>ERROR</strong> ${safe(message)}</p>` : ''}
<form action="/account/create" method="post">
<label>Username<input name="handle" autocomplete="username" required minlength="3" maxlength="32"></label>
<label>Password (12–128 characters)<input type="password" name="key" autocomplete="new-password" required minlength="12" maxlength="128"></label>
<label>Confirm password<input type="password" name="confirm" autocomplete="new-password" required minlength="12" maxlength="128"></label>
<button class="button primary">Create account</button></form>
<p>Already registered? <a href="/account">Sign in</a></p></section>`, links, true);
}

export function signInPage(member, links, drafts = false) {
  return layout('Account', `<section class="studio"><h1>Account</h1>${drafts ?
      `<p>${member ? 'Sign out, then sign' : 'Sign'} in with the account you used to write. Choose your novel, then a chapter to reopen its draft.</p>` : ''}${member ?
    `<p>Signed in as <a href="${memberUrl(member.handle)}">${safe(member.name)}</a>.</p>
<p><a href="${member.handle === 'owner' ? '/studio/profile' : '/account/profile'}">Edit profile and posts</a></p>
<p><a href="${member.handle === 'owner' ? '/studio/novels' : '/account/novels'}">Manage novels</a></p>
${links.localEdition ? '<p>Local account · This device only</p><p><a href="/local/drive">Google Drive</a> imports to the device owner’s studio, separate from member novels.</p>' : ''}
<form action="/account/sign-out${drafts ? '?view=drafts' : ''}" method="post"><button class="button">Sign out</button></form>` :
    `<form action="/account${drafts ? '?view=drafts' : ''}" method="post">
<label>${links.localEdition ? 'Username' : 'Account handle'}<input name="handle" autocomplete="username" required maxlength="32"></label>
<label>${links.localEdition ? 'Password or access key' : 'Access key'}<input type="password" name="key" autocomplete="current-password" required maxlength="128"></label>
<button class="button primary">Sign in</button></form>${links.localEdition ? '<p><a class="button" href="/account/create">Create account</a></p><p>Forgot your password? <a href="/studio/accounts">Reset access</a></p>' : ''}`}${!member && links.guestBrowsing ? '<p><a href="/novels">Browse as guest</a></p>' : ''}</section>`, links, true);
}

export function inviteStudio(links, invited, message) {
  return layout('Invite a reader', `<section class="studio"><a href="/studio">← Author studio</a><h1>Invite a reader</h1>
${message ? `<p role="status" class="notice">${safe(message)}</p>` : ''}
${invited ? `<p>Give <strong>${safe(invited.handle)}</strong> this access key privately. It is shown once.</p>
<p><code>${safe(invited.key)}</code></p>` : ''}
<form action="/studio/accounts" method="post">
<label>Account handle<input name="handle" required minlength="3" maxlength="32" pattern="${links.localEdition ? '[a-zA-Z][a-zA-Z0-9' : '[a-z][a-z0-9'}\\-]{2,31}"></label>
<label>Display name<input name="name" required maxlength="80"></label>
<button class="button primary">Create account</button></form>
<form action="/studio/accounts" method="post"><h2>Reset a lost access key</h2>
${links.localEdition ? '<p>This replaces the password or previous key and signs the account out. Save the new access key to sign in.</p>' : ''}
<label>Existing handle<input name="handle" required minlength="3" maxlength="32" pattern="${links.localEdition ? '[a-zA-Z][a-zA-Z0-9' : '[a-z][a-z0-9'}\\-]{2,31}"></label>
<button name="intent" value="reset" class="button">Reset access key</button></form>
<form action="/studio/accounts" method="post"><h2>Account visibility</h2>
<p>Suspension signs the member out and hides their profile, posts, and novels. Restoring the account makes published work visible again.</p>
<label>Member handle<input name="handle" required minlength="3" maxlength="32" pattern="${links.localEdition ? '[a-zA-Z][a-zA-Z0-9' : '[a-z][a-z0-9'}\\-]{2,31}"></label>
<div class="actions"><button name="intent" value="suspend" class="button">Suspend account</button>
<button name="intent" value="restore" class="button">Restore account</button></div></form></section>`, links, true);
}

function discussionView(discussion) {
  if (!discussion) return '';
  const { target, targetOwner, member, rows, before, next, closed } = discussion;
  const action = safe(target) + '#discussion';
  const moderationAction = before ? safe(target) + '?beforeComment=' + safe(before) + '#discussion' : action;
  const canModerate = member && ['owner', targetOwner].includes(member.handle);
  const list = rows.length ? `<ol>${rows.map(comment => `<li><p><a href="${memberUrl(comment.member.handle)}">${safe(comment.member.name)}</a>
<time datetime="${safe(comment.created)}">${safe(comment.created.slice(0, 10))}</time></p>
<p class="post-caption">${safe(comment.body)}</p>
${member && ['owner', targetOwner, comment.member.handle].includes(member.handle) ?
    `<form method="post" action="${moderationAction}"><input type="hidden" name="id" value="${comment.id}">
<button name="intent" value="remove" class="button quiet">Remove comment</button></form>` : ''}</li>`).join('')}</ol>` :
    '<p>No comments yet.</p>';
  return `<section class="discussion" id="discussion"><h2>Comments</h2>
${before ? `<p><a href="${action}">Newest comments</a></p>` : ''}
${canModerate ? `<form method="post" action="${moderationAction}"><button name="intent" value="${closed ? 'reopen' : 'close'}" class="button quiet">
${closed ? 'Reopen comments' : 'Close comments'}</button></form>` : ''}
${closed ? '<p>Comments are closed.</p>' : member ? `<form method="post" action="${action}"><label>Comment<textarea name="body" required maxlength="1500" rows="3"></textarea></label>
<button name="intent" value="comment" class="button">Post comment</button></form>` : '<p><a href="/account">Sign in to comment</a></p>'}
${list}${next ? `<a href="${safe(target)}?beforeComment=${next}#discussion">Older comments</a>` : ''}</section>`;
}

const postWorkSelect = (works, selected) => works.length
  ? `<label>Related novel (optional)<select name="novelPath"><option value="">No related novel</option>
${works.map(work => `<option value="${safe(work.path)}"${work.path === selected ? ' selected' : ''}>${safe(work.title)}</option>`).join('')}</select></label>`
  : '';

export function profileStudio(bio, posts, links, message, person, works = [], frontCover) {
  const base = person ? memberUrl(person.handle) : '/profile';
  const editor = person ? '/account/profile' : '/studio/profile';
  return layout('Profile studio', `<section class="studio profile"><a href="${person ? '/account' : '/studio'}">← ${person ? 'Account' : 'Author studio'}</a><h1>Profile studio</h1>
${message ? `<p role="status">${safe(message)}</p>` : ''}
<form method="post" action="${editor}/bio"><h2>Bio</h2>
<label>Public bio<textarea name="body" rows="4" maxlength="600">${safe(bio)}</textarea></label>
<button class="button" type="submit">Save bio</button></form>
${frontCover && (frontCover.photos.length || frontCover.selectedId) ? `<form method="post" action="/studio/profile/cover">
<h2>Shattered Dao Heart cover</h2>${coverSelect(frontCover.photos, frontCover.selectedId)}
<button class="button" type="submit">Save front-page cover</button></form>` : ''}
<form method="post" action="${editor}/posts" enctype="multipart/form-data"><h2>New post</h2>
<label>Caption<textarea name="body" rows="5" maxlength="2000"></textarea></label>
<label>Photo or artwork<input type="file" name="image" accept="image/jpeg,image/png,image/webp"></label>
${links.shorts ? '<label>Short video<input type="file" name="video" accept="video/mp4,video/webm"></label><p>MP4 / WebM · 32 MB max · First 60 seconds only</p>' : ''}
<label>${links.shorts ? 'Image description or video description' : 'Image description'}<input name="alt" maxlength="300"></label>
<p>One photo or video · Description required for media</p>
${postWorkSelect(works)}
<button class="button primary" type="submit">Publish post</button></form>
${posts.items.length ? `<h2>Published posts</h2><ol>${posts.items.map(post =>
    `<li><a href="${postUrl(post, base)}">${safe((post.body || post.alt).slice(0, 100))}</a>
<a class="button" href="${editor}/posts/${post.id}">Edit post</a>
<form method="post" action="${editor}/withdraw"><input type="hidden" name="id" value="${post.id}">
<button class="button" type="submit">Withdraw post</button></form></li>`).join('')}</ol>` : ''}
${posts.next ? `<a href="${editor}?before=${posts.next}">Older posts</a>` : ''}</section>`, links, true);
}

export function editProfilePost(post, links, person, works = [], submitted) {
  const editor = person ? '/account/profile' : '/studio/profile';
  const path = editor + '/posts/' + post.id;
  const fields = submitted ?? post;
  const relatedNote = submitted?.relatedWork
    ? `<p>You linked <a href="${safe(submitted.relatedWork.path)}">${safe(submitted.relatedWork.title)}</a> as the related novel.</p>`
    : submitted?.novelPath === '' ? '<p>You selected no related novel.</p>' : '';
  return layout(submitted ? 'Post changed' : 'Edit post', `<section class="studio profile">
<a href="${editor}">← Profile studio</a><h1>${submitted ? 'Post changed' : 'Edit post'}</h1>
${submitted ? '<p>This post has a newer saved version. Copy your changes before opening it.</p>' : ''}
<form method="post" action="${path}">
<input type="hidden" name="revision" value="${safe(post.revision ?? '')}">
<label>Caption<textarea name="body" rows="5" maxlength="2000"${submitted ? ' readonly' : ''}>${safe(fields.body)}</textarea></label>
${post.media ? `<label>${post.short ? 'Video description' : 'Image description'}<input name="alt" maxlength="300" value="${safe(fields.alt)}" ${submitted ? 'readonly' : 'required'}></label>` : '<input type="hidden" name="alt" value="">'}
${submitted ? relatedNote : postWorkSelect(works, fields.novelPath)}
${submitted ? `<a href="${path}">Open latest saved post</a>` : '<button class="button primary" type="submit">Save post</button>'}
</form></section>`, links, true);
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

function chapterHeading(chapter, opening, heading = 'h1', novel) {
  if (!Object.hasOwn(chapterOpenings, opening)) throw new TypeError('Unknown Booksite chapter opening.');
  return `<header class="chapter-opening" data-opening="${opening}">
<p class="edition">${heading === 'h1' ? folioMark(opening, chapterIdentity(chapter, novel)) : ''}${chapter.number === null ? 'Chapter' : chapterName(chapter)}</p>
<${heading} class="opening-title">${safe(chapter.title)}</${heading}></header>`;
}

const readingControls = `<div class="reading-controls" role="group" aria-label="Reading preferences" hidden>
<label>Text size <select data-text-size>
<option value="regular">Regular</option><option value="large">Large</option><option value="largest">Largest</option>
</select></label>
<label>Reading theme <select data-reading-theme>
${themeOptions}
</select></label></div>`;

function chapterIllustration(chapter, opening) {
  return chapter.illustration === true ? `<figure class="chapter-illustration">
<div class="chapter-art-well" aria-hidden="true">${folioMark(opening)}</div>
</figure>` : '';
}

function chapterTurn(chapter, direction, novel) {
  return `<a class="chapter-turn" rel="${direction}" href="${chapterUrl(chapter, novel)}">
${folioMark(selectChapterOpening(chapter, novel), chapterIdentity(chapter, novel))}<span class="chapter-turn-copy"><span class="edition">${direction === 'prev' ? 'Previous chapter' : 'Next chapter'}</span>
<strong>${safe(chapter.title)}</strong></span></a>`;
}

export function reader(chapter, before, after, links, opening = selectChapterOpening(chapter, links.novel)) {
  const novel = links.novel;
  const navigation = `<nav class="chapter-nav" aria-label="Chapter navigation">
${before ? `<a rel="prev" href="${chapterUrl(before, novel)}">← Previous</a>` : ''}
<a href="${bookUrl(novel)}">Chapter index</a>
${after ? `<a rel="next" href="${chapterUrl(after, novel)}">Next →</a>` : ''}</nav>`;
  const chapterTurns = `<nav class="chapter-turns" aria-label="Continue through the book">
${before || after ? `<div class="chapter-turn-list">${before ? chapterTurn(before, 'prev', novel) : ''}
${after ? chapterTurn(after, 'next', novel) : ''}</div>` : ''}<a href="${bookUrl(novel)}">Chapter index</a></nav>`;
  return layout(chapter.title, `<article class="reader" data-reader data-chapter="${chapterIdentity(chapter, novel)}">
${novel ? `<p><a href="${bookUrl(novel)}">${safe(novel.title)}</a></p>` : ''}
${chapterHeading(chapter, opening, 'h1', novel)}${readingControls}
${navigation}${chapterIllustration(chapter, opening)}${chapterProse(chapter, opening, true)}${chapterTurns}${discussionView(links.discussion)}</article>`, links);
}

export function draftPreview(chapter, links, { unsaved = false, forkBase = false } = {}) {
  const opening = selectChapterOpening(chapter, links.novel);
  const notice = unsaved ? 'Unsaved preview. Your changes are still in the editor tab.' :
    `${forkBase ? 'Private edition base' : 'Private draft preview'} · <a href="${studioUrl(links.novel)}?chapter=${chapter.slug}">Return to editor</a>`;
  return layout('Draft preview', `<article class="reader" data-reading-preview>
<p class="notice">${notice}</p>
${chapterHeading(chapter, opening, 'h1', links.novel)}${readingControls}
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
${copy}<a href="${studioUrl(links.novel)}?chapter=${safe(slug)}">Open latest saved chapter</a></section>`, links, true);
}

function chapterDifferences(left, right, { summary = 'Highlighted differences',
  leftLabel = 'Only on the left · ' + left.name, rightLabel = 'Only on the right · ' + right.name,
  matchText = 'The saved paragraphs match.' } = {}) {
  const { changes, coarse } = compareChapterParagraphs(left.body, right.body);
  const side = (paragraphs, label, className) => paragraphs.length
    ? `<div class="${className}"><h3>${safe(label)}</h3>${paragraphs.map(paragraph => `<p>${safe(paragraph)}</p>`).join('')}</div>` : '';
  return `<details class="chapter-differences"><summary>${summary}</summary>
  ${coarse ? '<p>Long comparison. Some unchanged paragraphs may appear with nearby edits.</p>' : ''}
  ${changes.length ? changes.map(change => `<section class="chapter-difference">
    ${side(change.left, leftLabel, 'difference-left')}
    ${side(change.right, rightLabel, 'difference-right')}</section>`).join('') : `<p>${matchText}</p>`}</details>`;
}

export function studioAlternatives(record, links, left, right, { unsaved, composition } = {}) {
  const editor = studioUrl(links.novel);
  const { draft, alternatives = [], alternativeBases = [], revision, preferredAlternative } = record;
  const receipt = randomUUID();
  const preferred = preferredAlternative ?? 'draft';
  const choices = [{ id: 'draft', name: 'Current saved draft', body: draft.body, revision },
    ...alternatives.filter(choice => !choice.archived)];
  const first = choices.find(choice => choice.id === left) ?? choices.find(choice => choice.id === preferred);
  const otherChoices = choices.filter(choice => choice.id !== first.id);
  const second = otherChoices.find(choice => choice.id === right) ?? otherChoices[0];
  const comparison = new URLSearchParams({ chapter: draft.slug, view: 'alternatives',
    left: first.id, ...(second ? { right: second.id } : {}) });
  const snapshot = second && chapterReviewSnapshot(record, links.novel?.slug ?? '.original', first.id, second.id);
  const reviewDownload = snapshot ? `<details><summary>Share for review</summary>
  <p>Download just these two saved versions. Share the private file only with the reviewer you choose.</p>
  <form method="post" action="${editor}?${safe(comparison)}&amp;alternative=review-download">
  <input type="hidden" name="proof" value="${editionDigest(snapshot)}">
  <button class="button" type="submit">Download review copy</button></form></details>` : '';

  const management = (choice, action, label) =>
    `<form method="post" action="${editor}?${safe(comparison)}&amp;alternative=${action}">
    <input type="hidden" name="id" value="${choice.id}">
    <input type="hidden" name="revision" value="${safe(choice.id === 'draft' ? revision : choice.revision)}">
    <input type="hidden" name="preferred" value="${preferred}">
    <button class="button" type="submit">${safe(label)}</button></form>`;
  const archived = alternatives.filter(choice => choice.archived);
  const history = choice => choice.history?.length ? `<details><summary>Saved revisions (${choice.history.length})</summary>
    <ol reversed>${choice.history.slice().reverse().map(entry => {
      const address = new URLSearchParams({ chapter: draft.slug, view: 'alternative-history',
        id: choice.id, checkpoint: entry.revision });
      const date = entry.recordedAt.slice(0, 19).replace('T', ' ') + ' UTC';
      return `<li><a href="${editor}?${safe(address)}"><time datetime="${safe(entry.recordedAt)}">${safe(date)}</time></a></li>`;
    }).join('')}</ol></details>` : '';
  const options = current => choices.map(choice =>
    `<option value="${choice.id}"${choice.id === current ? ' selected' : ''}>${safe(choice.name)}</option>`).join('');
  // HTML discards the first newline immediately after a textarea start tag.
  const editorText = body => (body.startsWith('\n') ? '\n' : '') + safe(body);
  const pane = (choice, side) => {
    if (!choice) return '<section><p>Create an alternative to start comparing.</p></section>';
    const isDraft = choice.id === 'draft';
    const text = `<label>${side} text<textarea name="body" rows="20" maxlength="180000" data-comparison-text="${choice.id}"${isDraft ? ' required' : ''}>${editorText(choice.body)}</textarea></label>`;
    const base = choice.forkedFrom ?? alternativeBases.find(item => item.revision === choice.baseRevision)?.chapter;
    return `<section><h2 id="edit-${side}" tabindex="-1">${safe(choice.name)}</h2><p data-comparison-words>${choice.body.match(/\S+/g)?.length ?? 0} words</p>
    <form method="post" action="${editor}?${safe(comparison)}&amp;alternative=save" data-alternative-editor>
    <input type="hidden" name="id" value="${choice.id}"><input type="hidden" name="revision" value="${choice.revision}">
    ${isDraft ? `<input type="hidden" name="name" value="${safe(choice.name)}">`
      : `<label>${side} name<input name="name" value="${safe(choice.name)}" maxlength="80" required></label>`}
    ${text}<button class="button" type="submit">${isDraft ? 'Save draft' : 'Save ' + side.toLowerCase()}</button>
    <span role="status" data-alternative-save-status></span></form>
    <div class="actions">
    <button class="button" type="button" data-read-comparison hidden>Read ${side.toLowerCase()} version</button>
    ${second ? `<button class="button" type="button" data-compose-selection hidden>Add ${side.toLowerCase()} selection</button>` : ''}
    ${second ? `<button class="button" type="button" data-copy-selection hidden>Copy ${side.toLowerCase()} selection to ${side === 'Left' ? 'right' : 'left'}</button>` : ''}
    ${!isDraft ? `<form method="post" action="${editor}?${safe(comparison)}&amp;alternative=edit-draft">
    <input type="hidden" name="id" value="${choice.id}">
    <input type="hidden" name="revision" value="${choice.revision}">
    <input type="hidden" name="draftRevision" value="${safe(revision)}">
    <button class="button" type="submit">Open ${safe(choice.name)} in editor</button></form>` : ''}
    ${choice.id === preferred ? '<p>Preferred version</p>' : management(choice, 'prefer', 'Prefer ' + side.toLowerCase())}
    ${!isDraft && choice.id !== preferred ? management(choice, 'archive', 'Archive ' + side.toLowerCase()) : ''}
    </div>
    ${base ? `<details><summary>Read fork base</summary>
    ${choice.forkedFrom ? `<p>Saved alternative: ${safe(choice.forkedFrom.name)}</p>` : ''}
    <label>Original text<textarea rows="12" readonly>${editorText(base.body)}</textarea></label></details>` : ''}
    ${history(choice)}</section>`;
  };
  return layout('Chapter alternatives', `<section class="studio"><p><a href="${editor}?chapter=${draft.slug}">← Chapter editor</a></p>
  <h1>Chapter alternatives</h1><p>${safe(draft.title)}</p>
  <p class="notice" role="status" data-comparison-saved hidden>Changes saved privately.</p>
  ${unsaved ? `<section class="notice"><h2>${unsaved.length === 2 ? 'Comparison changed' : 'Alternative changed'}</h2>
  <p>Review the latest saved versions below. You can load your unsaved edits or copy the passages you want to keep. Save or copy your edits before leaving this page.</p>
  ${unsaved.map(({ id, name, body }, index) => {
    const side = unsaved.length === 1 ? '' : index === 0 ? 'left ' : 'right ';
    const saved = choices.find(choice => choice.id === id);
    return `<div data-comparison-recovery>
    <label>Unsaved ${side}name<input value="${safe(name)}" readonly></label>
    <label>Unsaved ${side}text<textarea rows="10" readonly>${editorText(body)}</textarea></label>
    ${saved && saved.name !== name ? `<p>Latest saved name: ${safe(saved.name)}</p>` : ''}
    ${saved ? chapterDifferences(saved, { body }, {
      summary: `Compare unsaved ${side}edit with the latest saved version`,
      leftLabel: 'Latest saved text', rightLabel: 'Unsaved text', matchText: 'The paragraphs match.'
    }) : ''}
    ${id === first.id || id === second?.id ? `<button class="button" type="button" data-load-recovery="${id}" hidden>Load unsaved ${side}edit</button>` : ''}
    <label class="illustration-option" hidden data-review-label><input type="checkbox" data-reviewed> I reviewed the ${side}edit and kept what I need.</label>
    <p role="status"></p></div>`;
  }).join('')}</section>` : ''}
  ${second ? `<form method="get" action="${editor}" class="actions">
  <input type="hidden" name="chapter" value="${draft.slug}"><input type="hidden" name="view" value="alternatives">
  <label>Left version<select name="left">${options(first.id)}</select></label>
  <label>Right version<select name="right">${options(second.id)}</select></label>
  <button class="button" type="submit">Compare versions</button></form>` : ''}
  ${second ? `${chapterDifferences(first, second, { summary: 'Highlighted differences in saved versions' })}
  <nav class="actions comparison-jumps" aria-label="Edit saved versions">
    <a href="#edit-Left">Edit left · ${safe(first.name)}</a>
    <a href="#edit-Right">Edit right · ${safe(second.name)}</a>
  </nav>
  <button class="button" type="button" data-preview-differences hidden>Compare current edits</button>
  <p data-preview-differences-status role="status"></p>
  <dialog class="comparison-reader comparison-difference-preview" aria-labelledby="comparison-difference-title">
    <header><h2 id="comparison-difference-title">Current paragraph differences</h2>
    <form method="dialog"><button class="button" autofocus>Back to comparison</button></form></header>
    <article data-preview-differences-result tabindex="0" aria-label="Paragraph differences"></article>
  </dialog>` : ''}
  <form method="post" action="${editor}?${safe(comparison)}&amp;alternative=fork" class="actions">
  <input type="hidden" name="revision" value="${safe(revision)}">
  <label>New alternative name<input name="name" maxlength="80" required></label>
  <label><span id="alternative-source-label">Start from</span><select name="from" aria-labelledby="alternative-source-label"><option value="saved">Current saved draft</option><option value="empty">Empty draft</option>
  ${choices.filter(choice => choice.id !== 'draft').map(choice =>
    `<option value="${choice.id}:${choice.revision}">Saved alternative: ${safe(choice.name)}</option>`).join('')}</select></label>
  <button class="button" type="submit">Create alternative</button></form>
  ${second ? '<label class="illustration-option"><input type="checkbox" data-sync-comparison> Scroll versions together</label>' : ''}
  ${second ? `<form method="post" action="${editor}?${safe(comparison)}&amp;alternative=save-both"
    data-save-both-alternatives hidden><button class="button" type="submit">${first.id === 'draft' || second.id === 'draft'
      ? 'Save draft and alternative' : 'Save both alternatives'}</button>
    <span role="status"></span></form>` : ''}
  <div class="chapter-alternatives" data-comparison-chapter="${draft.slug}">${pane(first, 'Left')}${pane(second, 'Right')}</div>
  <dialog class="comparison-reader" aria-labelledby="comparison-reader-title">
    <header><h2 id="comparison-reader-title"></h2>
    <form method="dialog"><button class="button" autofocus>Back to comparison</button></form></header>
    <article data-comparison-reading-text tabindex="0" aria-label="Version text"></article>
  </dialog>
  ${second ? '<p role="status" data-copy-status></p>' : ''}
  ${second || composition ? `<details data-composition${composition ? ' open' : ''}>
  <summary>Combine into a new alternative</summary>
  ${composition ? '<p class="notice">Check saved versions before retrying. This submission may already be saved, a version changed or the chapter reached its alternative limit. Your unsaved composition is below.</p>' : ''}
  <form method="post" action="${editor}?${safe(comparison)}&amp;alternative=compose" data-compose-alternative${composition ? ' data-unsaved-composition' : ''}>
  <input type="hidden" name="revision" value="${safe(revision)}">
  <input type="hidden" name="receipt" value="${receipt}">
  <label>Combined alternative name<input name="name" maxlength="80" value="${safe(composition?.name ?? '')}" required></label>
  <label>Combined text<textarea name="body" rows="12" maxlength="180000" required>
${safe(composition?.body ?? '')}</textarea></label>
  <p role="status" data-compose-status></p>
  <button class="button" type="submit">Save combined alternative</button>
  </form>
  ${composition ? '<label class="illustration-option" hidden data-separate-label><input type="checkbox" autocomplete="off" data-separate-composition> I kept the combined version elsewhere. Allow saving the other edits without it. Leaving this page will discard this copy.</label>' : ''}
  ${second ? `<form method="post" action="${editor}?${safe(comparison)}&amp;alternative=save-all" data-save-all hidden>
    <input type="hidden" name="receipt" value="${receipt}">
    <button class="button primary" type="submit">Save all three</button>
    <span role="status"></span>
  </form>` : ''}
  </details>` : ''}
  ${reviewDownload}
  ${archived.length ? `<details><summary>Archived alternatives (${archived.length})</summary><ul>${archived.map(choice =>
    `<li>${safe(choice.name)}${management(choice, 'restore', 'Restore ' + choice.name)}${history(choice)}</li>`).join('')}</ul></details>` : ''}
  </section>`, links, true);
}

export function studioAlternativeHistory(record, alternative, checkpoint, links) {
  const editor = studioUrl(links.novel);
  const comparison = new URLSearchParams({ chapter: record.draft.slug, view: 'alternatives',
    right: alternative.id });
  return layout('Saved revision', `<section class="studio"><p><a href="${editor}?${safe(comparison)}">← Chapter alternatives</a></p>
  <h1>Saved revision</h1><p>${safe(checkpoint.name)}</p>
  <label>Saved text<textarea rows="20" readonly>
${safe(checkpoint.body)}</textarea></label>
  ${alternative.archived ? '<p>Restore the archived alternative before applying an earlier revision.</p>' :
    `<form method="post" action="${editor}?${safe(comparison)}&amp;alternative=restore-checkpoint">
    <input type="hidden" name="id" value="${alternative.id}">
    <input type="hidden" name="revision" value="${alternative.revision}">
    <input type="hidden" name="checkpoint" value="${checkpoint.revision}">
    <p>This restores the saved text and name as a new revision. The current text remains in history.</p>
    <button class="button" type="submit">Restore as new revision</button></form>`}
  </section>`, links, true);
}

function nextChapter(records) {
  let number = 1;
  const slugs = new Set();
  for (const { draft, published } of records) {
    number = Math.max(number, draft.number + 1, (published?.number ?? 0) + 1);
    slugs.add(draft.slug);
  }
  if (number > 10000) return {};
  const base = 'chapter-' + number;
  let slug = base;
  for (let suffix = 2; slugs.has(slug); suffix++) slug = base + '-' + suffix;
  return { number, slug };
}

export function studio(records, selected, links, message = '', { loadedAlternative, recoveredDraft, previousDraft, rejected } = {}) {
  const novel = links.novel;
  const editor = studioUrl(novel);
  const chapter = selected?.draft;
  const fields = rejected?.chapter ?? recoveredDraft ?? previousDraft ?? chapter;
  const unsavedCopy = loadedAlternative || recoveredDraft || previousDraft;
  const draftReview = selected && chapterReviewSnapshot(selected, novel?.slug ?? '.original', 'draft');
  const editorText = loadedAlternative?.body ?? (isChapterPlan(fields) ? '' : fields?.body ?? '');
  const canPlan = !chapter || isChapterPlan(chapter);
  const address = rejected?.chapter ?? chapter ?? nextChapter(records);
  const sample = fields ?? { number: address.number ?? null, title: 'Chapter title' };
  const openingLabel = opening => opening[0].toUpperCase() + opening.slice(1);
  const openingOptions = Object.keys(chapterOpenings).map(opening =>
    `<option value="${opening}"${fields?.opening === opening ? ' selected' : ''}>${openingLabel(opening)}</option>`).join('');
  const openingExamples = Object.keys(chapterOpenings).map(opening =>
    `<section class="opening-example"><div class="opening-example-label"><h2>${openingLabel(opening)}</h2>
<button type="button" class="button" data-choose-opening="${opening}" aria-pressed="${fields?.opening === opening}" hidden>Use ${openingLabel(opening)}</button></div>
${chapterHeading(sample, opening, 'h3')}</section>`).join('');
  function versionsFor({ draft, versions }) {
    if (!versions?.length) return '';
    const preferred = versions.find(version => version.preferred);
    const preferredName = preferred ? safe(preferred.name) : 'Current saved draft';
    return `<details data-chapter-versions>
<summary>${versions.length} alternative${versions.length === 1 ? '' : 's'} · Preferred: ${preferredName}${(preferred ? preferred.empty : draft.planned) ? ' (empty)' : ''}</summary>
<small>Compare with the saved draft</small>
<ul>${versions.map(version =>
    `<li><a href="${editor}?chapter=${draft.slug}&amp;view=alternatives&amp;left=draft&amp;right=${version.id}"><span data-version-name>${safe(version.name)}</span>${version.empty ? ' · Empty' : ''}${version.preferred ? ' · Preferred' : ''}</a></li>`
  ).join('')}</ul></details>`;
  }
  const chapterList = records.map(record => {
    const current = record.draft.slug === chapter?.slug ? ' aria-current="page"' : '';
    const state = record.hasUnpublishedChanges ? 'Published · unpublished changes' :
      record.published ? 'Published' : record.draft.planned ? 'Planned' : 'Private draft';
    return `<li data-chapter-number="${record.draft.number}" data-studio-chapter="${safe(record.draft.slug)}"><a href="${editor}?chapter=${record.draft.slug}"${current}>${safe(record.draft.title)}</a>
<small class="publication-state">${state}</small>${versionsFor(record)}</li>`;
  }).join('');
  return layout('Author studio', `<section class="studio"><a href="${bookUrl(novel)}">← Chapter index</a><h1>Author studio</h1>
${novel ? `<h2>${safe(novel.title)}</h2>` : ''}<p class="actions">${novel?.owner ?
    '<a href="/account/novels">Manage novels</a><a href="/account/profile">Profile studio</a>' :
    '<a href="/studio/novels">Manage novels</a><a href="/studio/profile">Profile studio</a><a href="/studio/accounts">Invite a reader</a>'}
  ${novel ? `<a href="${editor}/settings">Novel settings</a>` : ''}<a href="${editor}?view=worldbuilding">Worldbuilding</a>${records.length ? `
  <a href="${editor}?view=draft-export&amp;draftSet=current">Download saved drafts</a>
  <a href="${editor}?view=draft-export">Download preferred versions</a>` : ''}${novel?.importedManuscript ? ` <a href="${editor}?view=import-source">Download imported source</a>` : ''}${novel?.importedSources && !novel.owner ? ` <a href="${editor}?view=bulk-import-sources">Imported documents and references</a>` : ''}</p>
${message ? `<p role="status" class="notice">${safe(message)}</p>` : ''}
${records.some(record => record.draft.planned) ? '<p>Manuscript downloads skip empty chapters. A preferred version with text is included in the preferred download.</p>' : ''}
${previousDraft ? `<section class="notice"><h2>Previous draft</h2>
<p>The earlier version is in the editor. Save draft to restore it privately. Readers will see no change.</p>
<p>Currently saved: ${chapterName(chapter)} · ${safe(chapter.title)} · ${safe(chapter.opening ?? 'automatic')} opening${chapter.illustration ? ' · illustration space reserved' : ''}</p>
${chapterDifferences(chapter, previousDraft, { summary: 'Compare with current draft',
  leftLabel: 'Current saved text', rightLabel: 'Previous saved text', matchText: 'The paragraphs match.' })}
<form method="get" action="${editor}" data-discard-draft-copy>
<input type="hidden" name="chapter" value="${chapter.slug}">
<button class="button" type="submit">Keep current draft</button></form></section>` : ''}
${recoveredDraft ? `<section class="notice" data-chapter-conflict><h2>Chapter changed in another session</h2>
<p>Your edits are in the editor below. Saving replaces the private draft. The published chapter stays as it is.</p>
<p>Latest saved: ${chapterName(chapter)} · ${safe(chapter.title)} · ${safe(chapter.opening ?? 'automatic')} opening${chapter.illustration ? ' · illustration space reserved' : ''}</p>
${chapterDifferences(chapter, recoveredDraft, { summary: 'Compare with the latest saved draft',
  leftLabel: 'Latest saved text', rightLabel: 'Your recovered text', matchText: 'The paragraphs match.' })}
<form method="get" action="${editor}" data-discard-draft-copy>
<input type="hidden" name="chapter" value="${chapter.slug}">
<button class="button" type="submit">Discard recovery and open saved draft</button></form></section>` : ''}
${loadedAlternative ? `<div class="notice"><p role="status">Unsaved text from ${safe(loadedAlternative.name)}. Save draft to replace the current draft.</p>
<form method="get" action="${editor}" data-discard-draft-copy>
<input type="hidden" name="chapter" value="${chapter.slug}">
<input type="hidden" name="view" value="alternatives">
<button class="button" type="submit">Discard unsaved copy</button></form></div>` : ''}
<div class="studio-layout"><aside><h2>Chapters</h2><p><a href="${editor}">New chapter</a></p>
${records.length && !chapter ? '<p><a data-resume-studio hidden></a></p>' : ''}
${records.length ? `<div class="index-search" data-studio-chapter-search hidden>
<label for="studio-chapter-search">Find a draft or chapter</label>
<input type="search" id="studio-chapter-search" placeholder="Title, number or alternative" autocomplete="off">
</div><p class="index-status" role="status" data-studio-chapter-status></p>
<ul data-studio-chapter-list>${chapterList}</ul>` : '<p>No chapters yet.</p>'}</aside>
<div><form method="post" action="${editor}" rel="noopener" data-chapter-editor${unsavedCopy || rejected ? ' data-unsaved-draft-copy' : ''}>
<input type="hidden" name="revision" value="${safe(rejected?.revision ?? selected?.revision)}">
${chapter ? '' : '<p>URL locked after first save.</p>'}
<div class="fields"><label>Chapter number<input name="number" type="number" min="0" max="10000" required value="${safe(fields?.number ?? address.number)}"></label>
<label>Chapter URL slug<input name="slug" required maxlength="96" pattern="[a-z0-9]+(-[a-z0-9]+)*" ${chapter ? 'readonly' : ''} value="${safe(address.slug)}"></label></div>
<label>Title<input name="title" maxlength="160" aria-describedby="title-help" value="${safe(fields?.untitled ? '' : fields?.title)}"></label>
<small id="title-help">Optional for drafts. Add a title before publishing.</small>
<label>Chapter opening<select name="opening"><option value="">Automatic</option>${openingOptions}</select></label>
<details class="opening-comparison" data-opening-comparison>
<summary>Compare chapter openings</summary>${openingExamples}</details>
<label class="illustration-option"><input type="checkbox" name="illustration" value="yes"${fields?.illustration === true ? ' checked' : ''}> Reserve space for a chapter illustration</label>
<label>Load manuscript file<input type="file" accept=".txt,.md,text/plain,text/markdown" data-import="body"></label>
<p data-file-status role="status"></p>
${canPlan ? '<p id="plan-help">To plan a chapter, leave the text blank and choose Save draft. Planned chapters are private.</p>' : ''}
<label>Chapter text<textarea name="body" rows="16" ${canPlan ? 'aria-describedby="plan-help"' : 'required'} maxlength="180000">${editorText.startsWith('\n') ? '\n' : ''}${safe(editorText)}</textarea></label>
<details data-scene-order hidden><summary>Reorder scenes</summary>
<label>Scene<select></select></label>
<div class="actions"><button class="button" type="button" data-go-to-scene>Go to scene</button>
<button class="button" type="button" data-earlier>Move earlier</button>
<button class="button" type="button" data-later>Move later</button>
<button class="button" type="button" data-split>Split before paragraph</button>
<button class="button" type="button" data-join>Join previous scene</button>
<button class="button" type="button" data-undo>Undo move</button></div>
<p role="status"></p></details>
<details><summary>Formatting</summary>Blank line between paragraphs · *** for scene breaks</details>
<p role="status" data-save-status></p>
<div class="actions"><button class="button" name="intent" value="draft">${recoveredDraft ? 'Save recovered draft' : 'Save draft'}</button>
<button class="button" name="intent" value="preview" formtarget="_blank">Preview unsaved chapter</button>
${unsavedCopy ? '' : '<button class="button primary" name="intent" value="publish">Publish chapter</button>'}
${selected?.previousDraft && !unsavedCopy && !rejected ? `<a href="${editor}?chapter=${chapter.slug}&amp;view=previous-draft&amp;revision=${encodeURIComponent(selected.revision)}">Review previous draft</a>` : ''}
${chapter ? `<a href="${editor}?chapter=${chapter.slug}&amp;view=preview">Preview saved draft</a>
<a href="${editor}?chapter=${chapter.slug}&amp;view=alternatives">Chapter alternatives</a>` : ''}
${selected?.sourceDigest ? `<a href="${editor}?chapter=${chapter.slug}&amp;view=fork-base">Preview edition base</a>` : ''}
${selected?.published ? `<a href="${chapterUrl(selected.published, novel)}">View published chapter</a>` : ''}</div>
</form>
${draftReview ? `<form method="post" action="${editor}?chapter=${chapter.slug}&amp;view=review-draft&amp;alternative=review-download">
<input type="hidden" name="proof" value="${editionDigest(draftReview)}">
<button class="button" type="submit">Download saved draft for review</button></form>` : ''}
${selected?.published ? `<details class="unpublish"><summary>Take the chapter offline</summary>
<form method="post" action="${editor}"><input type="hidden" name="slug" value="${chapter.slug}">
<input type="hidden" name="revision" value="${safe(selected.revision)}">
<p>The public chapter will be removed. Your saved draft will remain in the studio.</p>
<button class="button" name="intent" value="unpublish">Unpublish chapter</button></form></details>` : ''}
</div></div></section>`, links, true);
}
