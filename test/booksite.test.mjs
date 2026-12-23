import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBooksite } from '../server.mjs';
import { studio } from '../view.mjs';
import { combineManuscriptFiles, maxManuscriptChapters, maxManuscriptLength, planManuscript } from '../manuscript-import.mjs';

test('new chapter defaults follow both edition numbers and avoid occupied addresses', () => {
  const fields = records => {
    const html = studio(records, null, {});
    return ['number', 'slug'].map(name => html.match(new RegExp('name="' + name + '"[^>]*value="([^"]*)"'))[1]);
  };
  assert.deepEqual(fields([]), ['1', 'chapter-1']);
  const records = [
    { draft: { number: 3, slug: 'chapter-9' }, published: { number: 8, slug: 'chapter-9' } },
    { draft: { number: 0, slug: 'chapter-9-2' } }
  ];
  assert.deepEqual(fields(records), ['9', 'chapter-9-3']);
  assert.deepEqual(fields([{ draft: { number: 10000, slug: 'last' } }]), ['', '']);
});

test('author studio HTTP is available only as an explicitly selected loopback preview', () => {
  const ownerToken = 'synthetic-owner-token-for-test-only-1234';
  const directory = tmpdir();
  const origin = 'http://127.0.0.1:4173';
  assert.throws(() => createBooksite({ directory, origin, ownerToken }), /HTTPS origin/);
  assert.doesNotThrow(() => createBooksite({ directory, origin, ownerToken, allowLoopbackPreview: true }));
  assert.doesNotThrow(() => createBooksite({ directory, origin: 'https://booksite.example.test', ownerToken }));
  for (const invalid of ['https://booksite.example.test/studio', 'https://owner@booksite.example.test',
    'https://booksite.example.test/?studio=1', 'https://booksite.example.test/#studio']) {
    assert.throws(() => createBooksite({ directory, origin: invalid, ownerToken }), /HTTPS origin/);
  }
});

test('chapter alternatives are private, editable independently and survive a restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-alternatives-'));
  const ownerToken = 'synthetic-owner-token-for-test-only-1234';
  const authorization = 'Basic ' + Buffer.from('owner:' + ownerToken).toString('base64');
  const origin = 'https://booksite.example.test';
  let site;
  const stop = () => new Promise(resolve => site.close(resolve));
  t.after(async () => {
    if (site?.listening) await stop();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  async function start() {
    site = createBooksite({ directory, origin, ownerToken });
    await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + site.address().port;
  }
  let url = await start();
  const post = (path, fields, headers = { authorization, origin }) => fetch(url + path, {
    method: 'POST', redirect: 'manual', headers, body: new URLSearchParams(fields)
  });
  const openPrivate = async path => (await fetch(url + path, { headers: { authorization } })).text();
  const chapter = { number: '0', slug: 'opening', title: 'Opening', body: 'Published river checkpoint',
    revision: '', intent: 'publish' };
  assert.equal((await post('/studio', chapter)).status, 303);
  const chapterPath = '/studio?chapter=opening';
  const chapterEditor = await openPrivate(chapterPath);
  const revision = chapterEditor.match(/name="revision" value="([^"]+)"/)[1];
  const draftReview = chapterPath + '&view=review-draft&alternative=review-download';
  assert.match(chapterEditor, /Download saved draft for review/);
  const draftProof = chapterEditor.match(/name="proof" value="([a-f0-9]{64})"/)[1];
  assert.equal((await post(draftReview, { proof: draftProof }, { origin })).status, 401);
  assert.equal((await post(draftReview, { proof: draftProof }, { authorization, origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await post(draftReview + '&left=draft', { proof: draftProof })).status, 400);
  assert.equal((await fetch(url + draftReview, { headers: { authorization } })).headers.get('content-disposition'), null);
  const savedDraftCopy = await post(draftReview, { proof: draftProof });
  assert.equal(savedDraftCopy.status, 200);
  assert.equal(savedDraftCopy.headers.get('cache-control'), 'no-store');
  assert.equal(savedDraftCopy.headers.get('content-disposition'), 'attachment; filename="booksite-saved-draft-review.json"');
  const draftPacket = await savedDraftCopy.json();
  assert.equal(draftPacket.schema, 'heaven-booksite/saved-draft-review/v1');
  assert.deepEqual(draftPacket.versions.map(({ side, name, body }) => ({ side, name, body })), [
    { side: 'draft', name: 'Current saved draft', body: 'Published river checkpoint' }
  ]);
  const fork = chapterPath + '&alternative=fork';
  assert.equal((await post(fork, { revision, name: 'Secret', from: 'saved' }, { origin })).status, 401);
  assert.equal((await post(fork, { revision, name: 'Secret', from: 'saved' },
    { authorization, origin: 'https://elsewhere.example' })).status, 403);
  async function createAlternative(name, from) {
    const result = await post(fork, { revision, name, from });
    assert.equal(result.status, 303);
    return new URL(result.headers.get('location'), url).searchParams.get('right');
  }
  const first = await createAlternative('First <private>', 'saved');
  const second = await createAlternative('Second private', 'empty');
  assert.notEqual(first, second);
  const binder = await openPrivate('/studio');
  assert.ok(binder.includes('view=alternatives&amp;left=draft&amp;right=' + first));
  assert.match(binder, /First &lt;private&gt;/);
  assert.match(binder, /Second private<\/span> · Empty/);
  assert.doesNotMatch(binder, /Published river checkpoint/);
  assert.doesNotMatch(await (await fetch(url + '/')).text(), /First &lt;private&gt;|Second private/);
  const compare = chapterPath + '&view=alternatives&left=' + first + '&right=' + second;
  const page = await openPrivate(compare);
  const createFromComparison = page.match(/action="([^"]+&amp;alternative=fork)"/)[1].replaceAll('&amp;', '&');
  assert.equal(new URL(createFromComparison, url).searchParams.get('left'), first);
  const emptyFork = await post(createFromComparison, { revision, name: 'Blank beside reference', from: 'empty' });
  assert.equal(emptyFork.status, 303);
  const emptyForkLocation = new URL(emptyFork.headers.get('location'), url);
  assert.equal(emptyForkLocation.searchParams.get('left'), first);
  assert.notEqual(emptyForkLocation.searchParams.get('right'), second);
  const reopenedFork = await openPrivate(emptyForkLocation.pathname + emptyForkLocation.search);
  assert.match(reopenedFork, /Left text<textarea[^>]*>Published river checkpoint<\/textarea>/);
  assert.match(reopenedFork, /Right text<textarea[^>]*><\/textarea>/);
  assert.match(page, /First &lt;private&gt;/);
  assert.match(page, /<textarea name="body"[^>]*>Published river checkpoint<\/textarea>/);
  assert.match(page, /<textarea name="body"[^>]*><\/textarea>/);
  const download = compare + '&alternative=review-download';
  const proof = page.match(/name="proof" value="([a-f0-9]{64})"/)[1];
  assert.equal((await post(download, { proof }, { origin })).status, 401);
  assert.equal((await post(download, { proof },
    { authorization, origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await fetch(url + download, { headers: { authorization } }))
    .headers.get('content-disposition'), null);
  assert.equal((await post(download + '&right=' + second, { proof })).status, 400);
  assert.equal((await post(download, [['proof', proof], ['proof', proof]])).status, 400);
  const review = await post(download, { proof });
  assert.equal(review.status, 200);
  assert.equal(review.headers.get('cache-control'), 'no-store');
  assert.equal(review.headers.get('content-disposition'), 'attachment; filename="booksite-chapter-review.json"');
  const reviewBody = await review.text();
  assert.equal(Number(review.headers.get('content-length')), Buffer.byteLength(reviewBody));
  const packet = JSON.parse(reviewBody);
  assert.deepEqual(Object.keys(packet), ['schema', 'chapter', 'versions']);
  assert.equal(packet.schema, 'heaven-booksite/chapter-review/v1');
  assert.deepEqual(packet.chapter, { number: 0, title: 'Opening' });
  assert.deepEqual(packet.versions.map(({ side, name, body }) => ({ side, name, body })), [
    { side: 'left', name: 'First <private>', body: 'Published river checkpoint' },
    { side: 'right', name: 'Second private', body: '' }
  ]);
  assert.ok(packet.versions.every(version => /^[a-f0-9]{64}$/.test(version.revision)));

  const altRevision = page.match(new RegExp('name="id" value="' + first + '"><input type="hidden" name="revision" value="([^"]+)"'))[1];
  const edit = { id: first, revision: altRevision, name: 'Renamed option', body: 'Private alternate passage' };
  const blockedHistory = join(directory, '.chapter-revisions');
  await writeFile(blockedHistory, 'Synthetic storage obstruction', { flag: 'wx' });
  assert.equal((await post(compare + '&alternative=save', edit)).status, 500);
  assert.doesNotMatch(await openPrivate(compare), /Private alternate passage/);
  await rm(blockedHistory);
  const saves = await Promise.all([post(compare + '&alternative=save', edit),
    post(compare + '&alternative=save', { ...edit, body: 'Other unsaved passage' })]);
  assert.deepEqual(saves.map(response => response.status).sort(), [303, 409]);
  assert.equal((await post(download, { proof })).status, 409);
  const conflict = await saves.find(response => response.status === 409).text();
  assert.match(conflict, /You can load your unsaved edits or copy the passages you want to keep/);
  assert.match(conflict, /Load unsaved edit/);
  assert.match(conflict, /Private alternate passage|Other unsaved passage/);
  assert.equal((await post('/studio', { ...chapter, revision, intent: 'draft', body: 'New current draft' })).status, 303);
  assert.equal((await post(fork, { revision, name: 'Stale fork', from: 'saved' })).status, 409);
  await stop();
  url = await start();
  const restored = await openPrivate(compare);
  assert.match(restored, /Renamed option/);
  assert.match(restored, /Second private/);
  assert.match(restored, /Original text<textarea[^>]*>Published river checkpoint<\/textarea>/);
  const currentRevision = (await openPrivate(chapterPath)).match(/name="revision" value="([^"]+)"/)[1];
  const alternativeRevision = restored.match(new RegExp('name="id" value="' + first + '"><input type="hidden" name="revision" value="([^"]+)"'))[1];
  const manage = (action, fields) => post(compare + '&alternative=' + action, fields);
  const openCopy = { id: first, revision: alternativeRevision, draftRevision: currentRevision };
  const copyRoute = compare + '&alternative=edit-draft';
  assert.equal((await post(copyRoute, openCopy, { origin })).status, 401);
  assert.equal((await post(copyRoute, openCopy, { authorization, origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await manage('edit-draft', { ...openCopy, draftRevision: revision })).status, 409);
  assert.equal((await manage('edit-draft', { ...openCopy, revision: altRevision })).status, 409);
  const copy = await manage('edit-draft', openCopy);
  assert.equal(copy.status, 200);
  assert.equal(copy.headers.get('cache-control'), 'no-store');
  const copyEditor = await copy.text();
  assert.match(copyEditor, /data-unsaved-draft-copy/);
  assert.match(copyEditor, /<textarea name="body"[^>]*>(Private alternate passage|Other unsaved passage)<\/textarea>/);
  assert.doesNotMatch(copyEditor, /name="intent" value="publish"/);
  assert.match(await openPrivate(chapterPath), /<textarea name="body"[^>]*>New current draft<\/textarea>/);
  assert.equal((await manage('prefer', { id: first, revision: alternativeRevision, preferred: 'draft' })).status, 303);
  assert.match(await openPrivate(chapterPath + '&view=alternatives'), /Left name<input name="name" value="Renamed option"/);
  assert.equal((await manage('archive', { id: first, revision: alternativeRevision, preferred: first })).status, 409);
  assert.equal((await manage('prefer', { id: 'draft', revision: currentRevision, preferred: 'draft' })).status, 409);
  assert.equal((await manage('prefer', { id: 'draft', revision: currentRevision, preferred: first })).status, 303);
  assert.equal((await manage('archive', { id: first, revision: alternativeRevision, preferred: 'draft' })).status, 303);
  assert.equal((await manage('save', { ...edit, revision: alternativeRevision })).status, 409);
  assert.equal((await manage('edit-draft', openCopy)).status, 409);
  const archivePage = await openPrivate(compare);
  assert.match(archivePage, /Archived alternatives \(1\)/);
  assert.doesNotMatch(archivePage, /name="name" value="Renamed option"/);
  const archiveRevision = archivePage.match(new RegExp('name="id" value="' + first +
    '">\\s*<input type="hidden" name="revision" value="([^"]+)"'))[1];
  assert.equal((await manage('restore', { id: first, revision: archiveRevision, preferred: 'draft' })).status, 303);
  const restoredComparison = await openPrivate(compare);
  assert.match(restoredComparison, /name="name" value="Renamed option"/);
  const revisionAfterArchive = restoredComparison.match(new RegExp('name="id" value="' + first +
    '"><input type="hidden" name="revision" value="([^"]+)"'))[1];
  const revisionUrl = (id, checkpoint) => chapterPath + '&view=alternative-history&id=' + id + '&checkpoint=' + checkpoint;
  assert.equal((await fetch(url + revisionUrl(first, altRevision))).status, 401);
  assert.equal((await fetch(url + revisionUrl(second, altRevision), { headers: { authorization } })).status, 404);
  const historyResponse = await fetch(url + revisionUrl(first, altRevision), { headers: { authorization } });
  assert.equal(historyResponse.status, 200);
  assert.equal(historyResponse.headers.get('cache-control'), 'no-store');
  assert.match(await historyResponse.text(), /Saved text<textarea[^>]*>\s*Published river checkpoint<\/textarea>/);
  const revisedProof = restoredComparison.match(/name="proof" value="([a-f0-9]{64})"/)[1];
  const revisedReview = await post(download, { proof: revisedProof });
  assert.equal(revisedReview.status, 200);
  assert.notEqual((await revisedReview.json()).versions[0].revision, packet.versions[0].revision);
  const restoreCheckpoint = { id: first, revision: revisionAfterArchive, checkpoint: altRevision };
  assert.equal((await manage('restore-checkpoint', { ...restoreCheckpoint, revision: altRevision })).status, 409);
  assert.equal((await manage('restore-checkpoint', restoreCheckpoint)).status, 303);
  assert.match(await openPrivate(compare), /name="name" value="First &lt;private&gt;"/);
  assert.match(await openPrivate(revisionUrl(first, revisionAfterArchive)), /Private alternate passage|Other unsaved passage/);
  const currentComparison = await openPrivate(compare);
  const revisionOf = (id, html = currentComparison) => html.match(new RegExp('name="id" value="' + id +
    '"><input type="hidden" name="revision" value="([^"]+)"'))[1];
  const pair = {
    'left-id': first, 'left-revision': revisionOf(first), 'left-name': 'Paired first',
    'left-body': 'Private paired opening',
    'right-id': second, 'right-revision': revisionOf(second), 'right-name': 'Paired second',
    'right-body': 'Private paired ending'
  };
  assert.equal((await post(compare + '&alternative=save-both', pair, { origin })).status, 401);
  assert.equal((await manage('save-both', { ...pair, 'right-id': first })).status, 400);
  const triple = { ...pair, revision: currentRevision, name: 'Third choice', body: '\nThird private text' };
  assert.equal((await post(compare + '&alternative=save-all', triple, { origin })).status, 401);
  assert.equal((await manage('save-all', { ...triple, body: '  ' })).status, 400);
  for (const stale of [{ revision }, { 'right-revision': altRevision }]) {
    const refused = await manage('save-all', { ...triple, ...stale });
    assert.equal(refused.status, 409);
    assert.equal(refused.headers.get('cache-control'), 'no-store');
    const recovered = await refused.text();
    assert.match(recovered, /Unsaved left text<textarea[^>]*>Private paired opening/);
    assert.match(recovered, /Unsaved right text<textarea[^>]*>Private paired ending/);
    assert.match(recovered, /data-unsaved-composition[\s\S]*Third private text/);
    assert.doesNotMatch(await openPrivate(compare), /Private paired|Third choice/);
  }
  const stalePair = await manage('save-both', { ...pair, 'right-revision': altRevision });
  assert.equal(stalePair.status, 409);
  assert.equal(stalePair.headers.get('cache-control'), 'no-store');
  const recoverPair = await stalePair.text();
  assert.match(recoverPair, /Unsaved left text<textarea[^>]*>Private paired opening/);
  assert.match(recoverPair, /Unsaved right text<textarea[^>]*>Private paired ending/);
  assert.match(recoverPair, /Compare unsaved right edit with the latest saved version/);
  assert.match(recoverPair, /Latest saved text<\/h3>[\s\S]*?Unsaved text<\/h3><p>Private paired ending<\/p>/);
  assert.doesNotMatch(await openPrivate(compare), /Private paired/);
  assert.equal((await manage('save-both', pair)).status, 303);
  await stop();
  url = await start();
  const savedPair = await openPrivate(compare);
  assert.match(savedPair, /Left text<textarea[^>]*>Private paired opening/);
  assert.match(savedPair, /Right text<textarea[^>]*>Private paired ending/);
  assert.match(await openPrivate(revisionUrl(first, pair['left-revision'])), /Published river checkpoint/);
  assert.equal((await fetch(url + revisionUrl(second, pair['right-revision']), { headers: { authorization } })).status, 200);
  const composer = { revision: currentRevision, name: 'Combined option', receipt: crypto.randomUUID(),
    body: 'Private paired opening\n\nPrivate paired ending <unique>' };
  assert.equal((await post(compare + '&alternative=compose', composer, { origin })).status, 401);
  assert.equal((await manage('compose', { ...composer, body: '   ' })).status, 400);
  const staleComposition = await manage('compose', { ...composer, revision });
  assert.equal(staleComposition.status, 409);
  assert.equal(staleComposition.headers.get('cache-control'), 'no-store');
  const recoveredComposition = await staleComposition.text();
  assert.match(recoveredComposition, /data-unsaved-composition/);
  assert.match(recoveredComposition, /Private paired opening\s+Private paired ending &lt;unique&gt;/);
  assert.doesNotMatch(await openPrivate(compare), /Combined option/);
  const receipts = [...savedPair.matchAll(/name="receipt" value="([^"]+)"/g)].map(match => match[1]);
  assert.equal(receipts.length, 2);
  assert.equal(receipts[0], receipts[1]);
  composer.receipt = receipts[0];
  const completedComposition = await manage('compose', composer);
  assert.equal(completedComposition.status, 303);
  const composedPath = completedComposition.headers.get('location');
  const combinedId = new URL(composedPath, url).searchParams.get('right');
  assert.notEqual(combinedId, first);
  assert.notEqual(combinedId, second);
  await stop();
  url = await start();
  assert.match(await openPrivate(composedPath), /Combined option[\s\S]*Private paired ending &lt;unique&gt;/);
  // Simulate a lost redirect followed by the same POST after restart.
  const replay = await manage('compose', composer);
  assert.equal(replay.status, 409);
  assert.match(await replay.text(), /data-unsaved-composition/);
  const sourcesAfterComposition = await openPrivate(compare);
  assert.match(sourcesAfterComposition, /Left text<textarea[^>]*>Private paired opening<\/textarea>/);
  assert.match(sourcesAfterComposition, /Right text<textarea[^>]*>Private paired ending<\/textarea>/);
  const draftComparison = chapterPath + '&view=alternatives&left=draft&right=' + first;
  const beforeDraftPair = await openPrivate(draftComparison);
  const baselineRevision = (await openPrivate(chapterPath)).match(/name="revision" value="([^"]+)"/)[1];
  const pairedRevision = beforeDraftPair.match(new RegExp('name="id" value="' + first +
    '"><input type="hidden" name="revision" value="([^"]+)"'))[1];
  const forkFields = { revision: baselineRevision, name: 'Branch from paired opening', from: first + ':' + pairedRevision };
  assert.equal((await post(fork, { ...forkFields, from: first + ':' + altRevision })).status, 409);
  const branched = await post(fork, forkFields);
  assert.equal(branched.status, 303);
  const branchPath = branched.headers.get('location');
  const branchAddress = new URL(branchPath, url);
  assert.equal(branchAddress.searchParams.get('left'), first);
  const child = branchAddress.searchParams.get('right');
  const branchPage = await openPrivate(branchPath);
  assert.match(branchPage, /Right text<textarea[^>]*>Private paired opening<\/textarea>/);
  const childRevision = branchPage.match(new RegExp('name="id" value="' + child +
    '"><input type="hidden" name="revision" value="([^"]+)"'))[1];
  assert.equal((await post(branchPath + '&alternative=save', { id: child, revision: childRevision,
    name: forkFields.name, body: 'Independent child change' })).status, 303);
  const draftPair = {
    'left-id': 'draft', 'left-revision': baselineRevision, 'left-name': 'Current saved draft',
    'left-body': 'Private revised baseline',
    'right-id': first, 'right-revision': pairedRevision, 'right-name': 'Paired first',
    'right-body': 'Private paired revision'
  };
  const draftPairRoute = draftComparison + '&alternative=save-both';
  for (const stale of [
    { 'left-revision': revision },
    { 'right-revision': altRevision }
  ]) {
    const rejected = await post(draftPairRoute, { ...draftPair, ...stale });
    assert.equal(rejected.status, 409);
    const recovery = await rejected.text();
    assert.match(recovery, /Unsaved left text<textarea[^>]*>Private revised baseline/);
    assert.match(recovery, /Unsaved right text<textarea[^>]*>Private paired revision/);
    assert.doesNotMatch(await openPrivate(draftComparison), /Private revised baseline|Private paired revision/);
  }
  assert.equal((await post(draftPairRoute, draftPair)).status, 303);
  assert.equal((await post(draftReview, { proof: draftProof })).status, 409);
  await stop();
  url = await start();
  const reopenedPair = await openPrivate(draftComparison);
  assert.match(reopenedPair, /Left text<textarea[^>]*>Private revised baseline<\/textarea>/);
  assert.match(reopenedPair, /Right text<textarea[^>]*>Private paired revision<\/textarea>/);
  const reopenedBranch = await openPrivate(branchPath);
  assert.match(reopenedBranch, /Left text<textarea[^>]*>Private paired revision<\/textarea>/);
  assert.match(reopenedBranch, /Right text<textarea[^>]*>Independent child change<\/textarea>/);
  assert.match(reopenedBranch, /Saved alternative: Paired first<\/p>\s*<label>Original text<textarea[^>]*>Private paired opening<\/textarea>/);
  assert.match(await openPrivate(chapterPath), /Title<input name="title"[^>]*value="Opening"/);
  const updatedTriple = { ...triple, ...draftPair, revision: revisionOf('draft', reopenedPair),
    'left-revision': revisionOf('draft', reopenedPair), 'right-revision': revisionOf(first, reopenedPair),
    'left-body': 'Private triple baseline', 'right-body': 'Private triple alternative' };
  const saveAll = () => post(draftComparison + '&alternative=save-all', updatedTriple);
  const repeated = await post(draftComparison + '&alternative=save-all', { ...updatedTriple, receipt: composer.receipt });
  assert.equal(repeated.status, 409);
  assert.doesNotMatch(await openPrivate(draftComparison), /Private triple baseline/);
  const complete = await saveAll();
  assert.equal(complete.status, 303);
  assert.equal((await saveAll()).status, 409);
  await stop();
  url = await start();
  const reopenedSources = await openPrivate(draftComparison);
  assert.match(reopenedSources, /Left text<textarea[^>]*>Private triple baseline/);
  assert.match(reopenedSources, /Right text<textarea[^>]*>Private triple alternative/);
  assert.match(await openPrivate(complete.headers.get('location')), /Right text<textarea[^>]*>\s+Third private text/);
  const publicPage = await (await fetch(url + '/read/opening')).text();
  assert.doesNotMatch(publicPage, /Private triple|Third private text/);
  assert.match(publicPage, /Published river checkpoint/);
  assert.doesNotMatch(publicPage, /alternate passage|unsaved passage|Renamed option|New current draft|Private paired|Private revised baseline/);
  assert.equal((await fetch(url + compare)).status, 401);
});

test('compiled manuscript plans preserve text and refuse uncertain destinations', () => {
  const source = '\uFEFF\r\nPrologue\r\n\r\nAn opening.\r\n\r\n***\r\n\r\nSecond scene.\r\n\r\n# Chapter 3: Rain\r\nA <storm>.\r\n';
  const plan = planManuscript(source);
  assert.equal(plan.source, source.slice(1).replaceAll('\r\n', '\n'));
  assert.deepEqual(plan.chapters, [
    { chapter: { slug: 'prologue', number: 0, title: 'Prologue', body: 'An opening.\n\n***\n\nSecond scene.' },
      range: { headingLine: 2, lastLine: 9 } },
    { chapter: { slug: 'chapter-3', number: 3, title: 'Rain', body: 'A <storm>.' },
      range: { headingLine: 10, lastLine: 12 } }
  ]);
  assert.deepEqual(planManuscript(plan.source), plan);
  assert.equal(planManuscript('# Chapter 2\nTitleless prose.').chapters[0].chapter.title, 'Chapter 2');
  const literal = '# Chapter 1\n\n~~~text\n# Chapter 90\n~~~\n\nMore prose.\n\n# Chapter 2\nSecond.';
  assert.equal(planManuscript(literal).chapters.length, 2);
  assert.match(planManuscript(literal).chapters[0].chapter.body, /# Chapter 90/);
  const roman = 'CHAPTER I.\n\nFirst scene.\n\n# Chapter ii: Rain\nSecond scene.\n\n# Chapter 3\nThird scene.';
  const parsedRoman = planManuscript(roman);
  assert.equal(parsedRoman.source, roman);
  assert.deepEqual(parsedRoman.chapters.map(({ chapter }) => chapter), [
    { slug: 'chapter-1', number: 1, title: 'Chapter 1', body: 'First scene.' },
    { slug: 'chapter-2', number: 2, title: 'Rain', body: 'Second scene.' },
    { slug: 'chapter-3', number: 3, title: 'Chapter 3', body: 'Third scene.' }
  ]);

  for (const text of [
    'Unmapped contents\n\n# Chapter 1\nScene', '# Chapter 1\nScene\n# Chapter 1\nDuplicate',
    '# Chapter 2\nScene\n# Chapter 1\nOut of order', '# Chapter 1 No separator\nScene',
    '# Chapter II\nScene\n# Chapter 2\nDuplicate', '# Chapter 1\nScene\n# Chapter IIX\nMalformed',
    '# Chapter 1\nScene\n# Chapter II Missing separator\nUncertain title',
    '# Chapter 1\n', '# Chapter 10001\nBeyond limit', '# Chapter 1\n' + 'x'.repeat(180001),
    '# Chapter 1\nInvalid\u0000', Array.from({ length: maxManuscriptChapters + 1 }, (_, i) =>
      '# Chapter ' + (i + 1) + '\nScene').join('\n')
  ]) assert.ok(planManuscript(text).problem);
  assert.match(planManuscript('x'.repeat(maxManuscriptLength + 1)).problem, /1,000,000/);
  assert.equal(planManuscript('# Chapter 1\n' + 'x'.repeat(180000)).chapters[0].chapter.body.length, 180000);
});

test('separate manuscript files are assembled by headings without changing their chapter text', () => {
  const first = '\uFEFF# Chapter I: First\r\nOpening text.';
  const second = '# Chapter 2: Second\nSecond text.';
  const last = '# Chapter III\nClosing text.';
  const combined = combineManuscriptFiles([last, first, second]);
  assert.equal(combined.source, first.slice(1).replaceAll('\r\n', '\n') + '\n\n' + second + '\n\n' + last);
  assert.deepEqual(combined.chapters.map(({ chapter }) => [chapter.number, chapter.body]),
    [[1, 'Opening text.'], [2, 'Second text.'], [3, 'Closing text.']]);
  assert.match(combineManuscriptFiles([second, '# Chapter II\nDifferent edition.']).problem, /overlap/);
  assert.match(combineManuscriptFiles([first + '\n\n' + last, second]).problem, /overlap/);
  assert.equal(combineManuscriptFiles([last, 'No heading.']).fileIndex, 1);
  assert.match(combineManuscriptFiles([first + '\n\n```\nUnclosed code.', second]).problem, /changes a chapter boundary/);
});

test('author reviews and atomically imports a manuscript into a new private novel', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-manuscript-'));
  const ownerToken = 'synthetic-owner-token-for-test-only-1234';
  const authorization = 'Basic ' + Buffer.from('owner:' + ownerToken).toString('base64');
  const origin = 'https://novels.example.test';
  let site, url;
  async function start() {
    site = createBooksite({ directory, origin, ownerToken });
    await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
    url = 'http://127.0.0.1:' + site.address().port;
  }
  const stop = () => new Promise(resolve => site.close(resolve));
  t.after(async () => {
    if (site?.listening) await stop();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  await start();
  const route = '/studio/novels?view=import-manuscript';
  const privateNovel = '/studio/novels/synthetic-import';
  const publicNovel = '/novels/synthetic-import';
  const extraChapters = Array.from({ length: 52 }, (_, index) =>
    '# Chapter ' + (index + 4) + '\n\n' + '文'.repeat(8500)).join('\n\n');
  const source = 'Prologue\n\nHidden opening.\n\n# Chapter 3: Rain\nPrivate <rain>.\n\n' + extraChapters;
  const fields = { slug: 'synthetic-import', title: 'Synthetic import', synopsis: '', source };
  const post = (action, changes = {}, headers = { authorization, origin }) => fetch(url + route, {
    method: 'POST', redirect: 'manual', headers, body: new URLSearchParams({ ...fields, action, ...changes })
  });
  assert.equal((await post('preview', {}, { origin })).status, 401);
  assert.equal((await post('preview', {}, { authorization, origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await post('commit')).status, 409);
  assert.equal((await post('preview', { source: 'Unassigned notes.\n\n' + source })).status, 400);
  const preview = await post('preview');
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('cache-control'), 'no-store');
  const html = await preview.text();
  assert.match(html, /Private &lt;rain&gt;/);
  assert.ok(html.includes('Lines 5–7'));
  const proof = html.match(/name="proof" value="([a-f0-9]{64})"/)[1];
  assert.equal((await post('commit', { source: source + ' Changed.', proof })).status, 409);
  assert.equal((await fetch(url + privateNovel, { headers: { authorization } })).status, 404);

  const commits = await Promise.all([post('commit', { proof }), post('commit', { proof })]);
  assert.deepEqual(commits.map(result => result.status).sort(), [303, 409]);
  assert.equal(commits.find(result => result.status === 303).headers.get('location'), privateNovel);
  assert.equal((await fetch(url + publicNovel)).status, 404);
  await stop();
  await start();
  const editor = await (await fetch(url + privateNovel, { headers: { authorization } })).text();
  assert.match(editor, /chapter=prologue/);
  assert.match(editor, /chapter=chapter-3/);
  assert.match(editor, /chapter=chapter-55/);
  const saved = await (await fetch(url + privateNovel + '?chapter=chapter-3', { headers: { authorization } })).text();
  assert.match(saved, /Private &lt;rain&gt;/);
  const sourcePath = privateNovel + '?view=import-source';
  assert.equal((await fetch(url + sourcePath)).status, 401);
  const download = await fetch(url + sourcePath, { headers: { authorization } });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('cache-control'), 'no-store');
  assert.equal(Number(download.headers.get('content-length')), Buffer.byteLength(source));
  assert.equal(await download.text(), source);
  assert.equal((await fetch(url + publicNovel + '/read/chapter-3')).status, 404);
});

test('a saved draft export uses chapter order, current text and the selected private edition', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-draft-export-'));
  const ownerToken = 'synthetic-owner-token-for-test-only-1234';
  const authorization = 'Basic ' + Buffer.from('owner:' + ownerToken).toString('base64');
  const origin = 'https://draft-export.example.test';
  const site = createBooksite({ directory, origin, ownerToken });
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => site.close(resolve));
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const url = 'http://127.0.0.1:' + site.address().port;
  const post = (path, fields) => fetch(url + path, {
    method: 'POST', redirect: 'manual', headers: { authorization, origin }, body: new URLSearchParams(fields)
  });
  const get = path => fetch(url + path, { headers: { authorization } });
  const draftRoute = '?view=draft-export';
  assert.equal((await get('/studio' + draftRoute)).status, 404);
  assert.equal((await post('/studio/novels', { slug: 'edition', title: 'Edition', synopsis: '' })).status, 303);
  const editor = '/studio/novels/edition';
  const plan = { slug: 'middle', number: '1', title: 'Planned middle', body: '', revision: '', intent: 'draft' };
  assert.equal((await post(editor, plan)).status, 303);
  const last = { slug: 'late-chapter', number: '2', title: 'Afterward', body: 'Published checkpoint.', revision: '' };
  assert.equal((await post(editor, { ...last, intent: 'publish' })).status, 303);
  const original = { slug: 'prologue', number: '0', title: 'A prologue', body: 'Private début.\n\nSecond paragraph.', revision: '' };
  assert.equal((await post(editor, { ...original, intent: 'draft' })).status, 303);
  assert.equal((await post('/studio', { ...original, body: 'Original edition only.', intent: 'draft' })).status, 303);
  const existing = await (await get(editor + '?chapter=' + last.slug)).text();
  const revision = existing.match(/name="revision" value="([^"]+)"/)[1];
  assert.equal((await post(editor, { ...last, revision, body: 'Saved revision.', intent: 'draft' })).status, 303);
  assert.equal((await post(editor + '?chapter=' + original.slug + '&alternative=fork', {
    name: 'Unselected alternative', from: 'empty', revision: (await (await get(editor + '?chapter=prologue')).text())
      .match(/name="revision" value="([^"]+)"/)[1]
  })).status, 303);
  assert.equal((await fetch(url + editor + draftRoute)).status, 401);
  assert.equal((await fetch(url + '/novels/edition' + draftRoute)).headers.get('content-disposition'), null);
  const download = await get(editor + draftRoute);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('cache-control'), 'no-store');
  assert.equal(download.headers.get('content-disposition'), 'attachment; filename="booksite-saved-drafts.txt"');
  const text = await download.text();
  assert.equal(text, '# Prologue: A prologue\n\nPrivate début.\n\nSecond paragraph.\n\n# Chapter 2: Afterward\n\nSaved revision.\n');
  assert.equal(Number(download.headers.get('content-length')), Buffer.byteLength(text));
  assert.deepEqual(planManuscript(text).chapters.map(entry => entry.chapter.number), [0, 2]);
  const preferredChapter = '?chapter=prologue&view=alternatives';
  const comparison = await (await get(editor + preferredChapter)).text();
  const [, id, altRevision] = comparison.match(
    /name="id" value="([a-f0-9-]+)"><input type="hidden" name="revision" value="([a-f0-9-]+)"/);
  assert.equal((await post(editor + preferredChapter + '&alternative=save', {
    id, revision: altRevision, name: 'Preferred prologue', body: 'Preferred passage only.'
  })).status, 303);
  const selected = await (await get(editor + preferredChapter)).text();
  const newAltRevision = selected.match(new RegExp('name="id" value="' + id +
    '"><input type="hidden" name="revision" value="([^"]+)"'))[1];
  assert.equal((await post(editor + preferredChapter + '&alternative=prefer', {
    id, revision: newAltRevision, preferred: 'draft'
  })).status, 303);
  const currentRoute = editor + draftRoute + '&draftSet=current';
  const currentDraft = await get(currentRoute);
  assert.equal(currentDraft.headers.get('content-disposition'), 'attachment; filename="booksite-current-drafts.txt"');
  assert.equal(await currentDraft.text(), text);
  assert.match(await (await get(editor + draftRoute)).text(), /Preferred passage only/);
  const middle = editor + '?chapter=middle';
  const planPage = await (await get(middle)).text();
  assert.equal((await post(middle + '&alternative=fork', {
    name: 'Written middle', from: 'empty', revision: planPage.match(/name="revision" value="([^"]+)"/)[1]
  })).status, 303);
  const middleChoice = async () => (await (await get(middle + '&view=alternatives')).text()).match(
    /name="id" value="([a-f0-9-]+)"><input type="hidden" name="revision" value="([a-f0-9-]+)"/);
  const [, choice, initial] = await middleChoice();
  assert.equal((await post(middle + '&view=alternatives&alternative=save', {
    id: choice, revision: initial, name: 'Written middle', body: 'Middle alternative.'
  })).status, 303);
  assert.equal((await post(middle + '&view=alternatives&alternative=prefer', {
    id: choice, revision: (await middleChoice())[2], preferred: 'draft'
  })).status, 303);
  const imported = async route => planManuscript(await (await get(route)).text()).chapters.map(x => x.chapter.body);
  assert.deepEqual(await imported(currentRoute), [original.body, 'Saved revision.']);
  assert.deepEqual(await imported(editor + draftRoute), ['Preferred passage only.', 'Middle alternative.', 'Saved revision.']);
  assert.equal((await get(currentRoute + '&draftSet=current')).status, 400);
  assert.equal((await fetch(url + currentRoute)).status, 401);
  assert.match(await (await fetch(url + '/novels/edition/read/late-chapter')).text(), /Published checkpoint/);
});

test('owner novels preserve existing chapters and give each novel a private draft namespace', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-novels-'));
  const ownerToken = 'synthetic-owner-token-for-test-only-1234';
  const authorization = 'Basic ' + Buffer.from('owner:' + ownerToken).toString('base64');
  const origin = 'https://novels.example.test';
  let server;
  const stop = () => new Promise(resolve => server.close(resolve));
  t.after(async () => {
    if (server?.listening) await stop();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  async function start() {
    server = createBooksite({ directory, origin, ownerToken });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + server.address().port;
  }
  let url = await start();
  const post = (path, fields, headers = { authorization, origin }) => fetch(url + path, {
    method: 'POST', redirect: 'manual', headers, body: new URLSearchParams(fields)
  });
  const book = { slug: 'second-novel', title: 'The <Second> Novel', synopsis: 'A synthetic premise.' };
  assert.equal((await post('/studio/novels', book, { origin })).status, 401);
  assert.equal((await post('/studio/novels', book, { authorization, origin: 'https://elsewhere.test' })).status, 403);
  const responses = await Promise.all([post('/studio/novels', book), post('/studio/novels', book)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [303, 409]);
  assert.equal(responses.find(response => response.status === 303).headers.get('location'), '/studio/novels/second-novel');

  const novel = '/novels/second-novel';
  const editor = '/studio' + novel;
  const chapter = { number: '1', slug: 'first', title: 'First chapter', body: 'Private text here.', revision: '' };
  assert.equal((await post(editor, { ...chapter, intent: 'draft' })).status, 303);
  assert.equal((await fetch(url + novel)).status, 404);
  assert.equal((await fetch(url + novel + '/read/first')).status, 404);
  assert.doesNotMatch(await (await fetch(url + '/novels')).text(), /Second|synthetic premise/);
  assert.doesNotMatch(await (await fetch(url + '/sitemap.xml')).text(), /second-novel/);
  const privateHtml = await (await fetch(url + editor + '?chapter=first', { headers: { authorization } })).text();
  const revision = privateHtml.match(/name="revision" value="([^"]+)"/)[1];
  assert.equal((await post('/studio', { ...chapter, title: 'Original SDH chapter <review>', body: 'SDH prose.', intent: 'publish' })).status, 303);
  assert.equal((await post(editor, { ...chapter, body: 'Second novel prose.', revision, intent: 'publish' })).status, 303);
  assert.equal((await post(editor, { ...chapter, slug: 'next', number: '2', intent: 'publish' })).status, 303);
  const settings = editor + '/settings';
  const edited = { title: 'The <Revised> Novel', synopsis: 'Corrected summary.', revision: '' };
  assert.equal((await fetch(url + settings)).status, 401);
  assert.equal((await post(settings, edited, { authorization, origin: 'https://elsewhere.test' })).status, 403);
  const settingsHtml = await (await fetch(url + settings, { headers: { authorization } })).text();
  assert.match(settingsHtml, /value="The &lt;Second&gt; Novel"/);
  const detailSaves = await Promise.all([post(settings, edited), post(settings, edited)]);
  assert.deepEqual(detailSaves.map(response => response.status).sort(), [303, 409]);
  assert.equal(detailSaves.find(response => response.status === 303).headers.get('location'), settings + '?status=saved');
  assert.match(await detailSaves.find(response => response.status === 409).text(), /Open latest saved details/);
  assert.equal((await post(settings, { ...edited, title: '', revision: 'not-a-revision' })).status, 400);
  await stop();
  url = await start();
  assert.match(await (await fetch(url + '/read/first')).text(), /SDH prose/);
  const shelf = await (await fetch(url + '/novels')).text();
  assert.match(shelf, /The &lt;Revised&gt; Novel/);
  assert.match(shelf, /Corrected summary/);
  const page = await (await fetch(url + novel + '/read/first')).text();
  assert.match(page, /Second novel prose/);
  assert.match(page, /rel="next" href="\/novels\/second-novel\/read\/next"/);
  assert.doesNotMatch(page, /SDH prose|Private text here/);
  assert.match(await (await fetch(url + '/sitemap.xml')).text(), /https:\/\/novels\.example\.test\/novels\/second-novel\/read\/first/);
  const compare = '/studio/novels?view=editions&left=.original&right=second-novel';
  assert.equal((await fetch(url + compare)).status, 401);
  const outline = await fetch(url + compare, { headers: { authorization } });
  assert.equal(outline.status, 200);
  assert.equal(outline.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(await outline.text(), /SDH prose|Second novel prose/);
  const comparison = await (await fetch(url + compare + '&leftChapter=first&rightChapter=next&rightChapter=first',
    { headers: { authorization } })).text();
  assert.match(comparison, /SDH prose/);
  assert.match(comparison, /Second novel prose[\s\S]*Private text here/);
  assert.match(comparison, /Highlighted differences/);
  assert.match(comparison, /Download selected chapters for review/);
  assert.equal((comparison.match(/name="proof"/g) ?? []).length, 1);
  const mappingFields = [['name', 'Reviewed <split>'], ['leftChapter', 'first'], ['rightChapter', 'next'],
    ['rightChapter', 'first'], ['proof', comparison.match(/name="proof" value="([a-f0-9]{64})"/)[1]]];
  const reviewPath = compare + '&export=review';
  const reviewFields = mappingFields.slice(1);
  assert.equal((await post(reviewPath, reviewFields, { origin })).status, 401);
  assert.equal((await post(reviewPath, reviewFields, { authorization, origin: 'https://elsewhere.test' })).status, 403);
  assert.equal((await post(reviewPath + '&left=.original', reviewFields)).status, 400);
  assert.equal((await post(reviewPath, reviewFields.filter((_, index) => index !== 0))).status, 409);
  const editionReview = await post(reviewPath, reviewFields);
  assert.equal(editionReview.status, 200);
  assert.equal(editionReview.headers.get('cache-control'), 'no-store');
  assert.equal(editionReview.headers.get('content-disposition'), 'attachment; filename="booksite-edition-review.json"');
  const editionPacket = await editionReview.json();
  assert.equal(editionPacket.schema, 'heaven-booksite/edition-review/v1');
  assert.deepEqual(editionPacket.editions.map(({ side, chapters }) => [side, chapters.map(chapter => chapter.body)]),
    [['left', ['SDH prose.']], ['right', ['Second novel prose.', 'Private text here.']]]);
  const textFields = [...reviewFields, ['format', 'text']];
  const reviewDocument = await post(reviewPath, textFields);
  assert.equal(reviewDocument.status, 200);
  assert.equal(reviewDocument.headers.get('cache-control'), 'no-store');
  assert.equal(reviewDocument.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(reviewDocument.headers.get('content-disposition'), 'attachment; filename="booksite-edition-review.txt"');
  const readable = await reviewDocument.text();
  assert.match(readable, /Original SDH chapter <review>/);
  assert.match(readable, /SDH prose\.[\s\S]*Second novel prose\.[\s\S]*Private text here\./);
  assert.ok(editionPacket.editions.every(side => side.chapters.every(chapter => readable.includes(chapter.revision))));
  assert.equal((await post(reviewPath, [...textFields, ['format', 'json']])).status, 400);
  assert.equal((await post(compare, mappingFields, { origin })).status, 401);
  assert.equal((await post(compare, mappingFields, { authorization, origin: 'https://elsewhere.test' })).status, 403);
  const savedMapping = await post(compare, mappingFields);
  assert.equal(savedMapping.status, 303);
  const mappingPath = savedMapping.headers.get('location');
  assert.equal((await post(compare, mappingFields)).headers.get('location'), mappingPath);
  const mapped = await (await fetch(url + mappingPath, { headers: { authorization } })).text();
  assert.match(mapped, /Reviewed &lt;split&gt;/);
  assert.match(mapped, /matches the saved chapter revisions/);
  assert.equal((await fetch(url + mappingPath)).status, 401);
  const unmatched = await (await fetch(url + compare + '&rightChapter=next', { headers: { authorization } })).text();
  assert.match(unmatched, /No chapter selected on this side/);
  assert.doesNotMatch(unmatched, /Second novel prose|SDH prose/);
  const unmatchedProof = unmatched.match(/name="proof" value="([a-f0-9]{64})"/)[1];
  const unmatchedReview = await post(reviewPath, { rightChapter: 'next', proof: unmatchedProof });
  assert.equal(unmatchedReview.status, 200);
  assert.deepEqual((await unmatchedReview.json()).editions.map(side => side.chapters.map(chapter => chapter.body)),
    [[], ['Private text here.']]);
  assert.equal((await fetch(url + compare + '&rightChapter=not-in-that-edition',
    { headers: { authorization } })).status, 404);
  assert.equal((await fetch(url + compare + '&rightChapter=first&rightChapter=first',
    { headers: { authorization } })).status, 400);
  const sourceWorld = editor + '?view=worldbuilding';
  const note = { id: '', revision: '', kind: 'rule', title: 'The river gate', body: 'Opens before dawn.' };
  assert.equal((await post(sourceWorld, note, { origin })).status, 401);
  const sourceNote = await post(sourceWorld, note);
  assert.equal(sourceNote.status, 303);
  const sourceNoteAddress = sourceNote.headers.get('location');
  const id = new URL(sourceNoteAddress, url).searchParams.get('note');
  const versions = '?chapter=first&view=alternatives';
  const sourceCompare = editor + versions;
  const readPrivate = async path => (await fetch(url + path, { headers: { authorization } })).text();
  const chapterRevision = (await readPrivate(sourceCompare)).match(/name="revision" value="([^"]+)"/)[1];
  async function makeAlternative(name) {
    const response = await post(sourceCompare + '&alternative=fork', { name, revision: chapterRevision, from: 'saved' });
    assert.equal(response.status, 303);
    return new URL(response.headers.get('location'), url).searchParams.get('right');
  }
  const preferred = await makeAlternative('Inherited preferred opening');
  const archived = await makeAlternative('Inherited archived opening');
  const alternativeRevision = (html, alternative) => html.match(new RegExp(
    'name="id" value="' + alternative + '"><input type="hidden" name="revision" value="([^"]+)"'))[1];
  const preferredPath = versions + '&left=draft&right=' + preferred;
  const checkpoint = alternativeRevision(await readPrivate(editor + preferredPath), preferred);
  const operation = (path, action, fields) => post(path + '&alternative=' + action, fields);
  assert.equal((await operation(editor + preferredPath, 'save', {
    id: preferred, revision: checkpoint, name: 'Inherited preferred opening', body: 'Preferred before the edition fork.'
  })).status, 303);
  const selectedRevision = alternativeRevision(await readPrivate(editor + preferredPath), preferred);
  assert.equal((await operation(editor + preferredPath, 'prefer', {
    id: preferred, revision: selectedRevision, preferred: 'draft'
  })).status, 303);
  const archivedPath = versions + '&left=draft&right=' + archived;
  assert.equal((await operation(editor + archivedPath, 'archive', {
    id: archived, revision: alternativeRevision(await readPrivate(editor + archivedPath), archived), preferred
  })).status, 303);
  const forkRequest = { slug: 'second-edition', title: 'Second edition', synopsis: '', forkFrom: 'second-novel' };
  const forks = await Promise.all([post('/studio/novels', forkRequest), post('/studio/novels', forkRequest)]);
  assert.deepEqual(forks.map(response => response.status).sort(), [303, 409]);
  const forkEditor = '/studio/novels/second-edition';
  const inherited = await readPrivate(forkEditor + preferredPath);
  assert.match(inherited, /Preferred before the edition fork/);
  assert.match(inherited, /Preferred version/);
  assert.match(inherited, /Archived alternatives \(1\)[\s\S]*Inherited archived opening/);
  const history = '?chapter=first&view=alternative-history&id=' + preferred + '&checkpoint=' + checkpoint;
  assert.equal((await fetch(url + forkEditor + history)).status, 401);
  assert.match(await readPrivate(forkEditor + history), /Second novel prose/);
  assert.equal((await operation(editor + preferredPath, 'save', {
    id: preferred, revision: selectedRevision, name: 'Changed source alternative', body: 'Source-only alternative edit.'
  })).status, 303);
  assert.equal((await operation(forkEditor + preferredPath, 'restore-checkpoint', {
    id: preferred, revision: selectedRevision, checkpoint
  })).status, 303);
  const forkWorld = forkEditor + '?view=worldbuilding';
  const forkNote = await (await fetch(url + forkWorld + '&note=' + id, { headers: { authorization } })).text();
  const forkNoteRevision = forkNote.match(/name="revision" value="([a-f0-9-]+)"/)[1];
  assert.match(forkNote, /inherited from the fork base/);
  assert.equal((await post(forkWorld, { ...note, id, revision: forkNoteRevision, body: 'Opens after midnight.' })).status, 303);
  assert.equal((await post(forkWorld, { ...note, id, revision: forkNoteRevision, body: 'Stale rule.' })).status, 409);
  assert.match(await (await fetch(url + sourceNoteAddress, { headers: { authorization } })).text(), /Opens before dawn/);
  const sourceEdit = await (await fetch(url + editor + '?chapter=first', { headers: { authorization } })).text();
  const sourceRevision = sourceEdit.match(/name="revision" value="([^"]+)"/)[1];
  assert.equal((await post(editor, { ...chapter, revision: sourceRevision, body: 'New source prose.', intent: 'draft' })).status, 303);
  assert.equal((await post(compare, mappingFields)).status, 409);
  assert.equal((await post(reviewPath, reviewFields)).status, 409);
  assert.equal((await post(reviewPath, textFields)).status, 409);
  const forkEdit = await (await fetch(url + forkEditor + '?chapter=first', { headers: { authorization } })).text();
  assert.match(forkEdit, /Second novel prose/);
  assert.doesNotMatch(forkEdit, /New source prose/);
  assert.equal((await fetch(url + '/novels/second-edition')).status, 404);
  const forkRevision = forkEdit.match(/name="revision" value="([^"]+)"/)[1];
  assert.equal((await post(forkEditor, { ...chapter, number: '4', revision: forkRevision,
    body: 'Independent fork prose.', intent: 'draft' })).status, 303);
  await stop();
  url = await start();
  const restoredAlternative = await readPrivate(forkEditor + preferredPath);
  assert.match(restoredAlternative, /Right text<textarea[^>]*>Second novel prose/);
  assert.doesNotMatch(restoredAlternative, /Source-only alternative edit/);
  assert.match(await readPrivate(editor + preferredPath), /Source-only alternative edit/);
  assert.match(await readPrivate(forkEditor + history), /Second novel prose/);
  assert.equal((await post('/studio/novels', {
    slug: 'third-edition', title: 'Third edition', synopsis: '', forkFrom: 'second-edition'
  })).status, 303);
  const anotherFork = '/studio/novels/third-edition';
  assert.match(await readPrivate(anotherFork + history), /Second novel prose/);
  assert.match(await readPrivate(anotherFork + history.replace(checkpoint, selectedRevision)), /Preferred before the edition fork/);
  assert.equal((await fetch(url + '/novels/third-edition')).status, 404);
  const savedAfterRestart = await (await fetch(url + mappingPath, { headers: { authorization } })).text();
  assert.match(savedAfterRestart, /chapter revisions have changed/);
  assert.match(savedAfterRestart, /New source prose/);
  const frozenPath = forkEditor + '?chapter=first&view=fork-base';
  assert.equal((await fetch(url + frozenPath)).status, 401);
  const frozen = await (await fetch(url + frozenPath, { headers: { authorization } })).text();
  assert.match(frozen, /Private edition base/);
  assert.match(frozen, /Second novel prose/);
  assert.doesNotMatch(frozen, /Independent fork prose|New source prose/);
  const editedFork = await (await fetch(url + forkEditor + '?chapter=first', { headers: { authorization } })).text();
  assert.match(editedFork, /Independent fork prose/);
  assert.match(editedFork, /name="number"[^>]+value="4"/);
  const divergent = await (await fetch(url +
    '/studio/novels?view=editions&left=second-novel&right=second-edition&worldbuilding=yes', { headers: { authorization } })).text();
  assert.match(divergent, /Diverged since the fork/);
  assert.match(divergent, /Opens before dawn[\s\S]*Opens after midnight/);
  const editedRule = await (await fetch(url + forkWorld + '&note=' + id, { headers: { authorization } })).text();
  assert.match(editedRule, /Read the inherited note/);
  assert.match(editedRule, /Opens before dawn/);
  assert.doesNotMatch(await (await fetch(url + novel + '/read/first')).text(), /Opens before dawn|Opens after midnight/);
  assert.match(await (await fetch(url + novel + '/read/first')).text(), /Second novel prose/);
  assert.equal((await fetch(url + '/novels/second-edition/read/first')).status, 404);
});

async function privateDraftFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'heaven-booksite-test-'));
  const token = 'synthetic-owner-token-for-test-only-1234';
  const authorization = 'Basic ' + Buffer.from('owner:' + token).toString('base64');
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const origin = 'https://booksite.example.test';
  async function start() {
    server = createBooksite({ directory, origin, ownerToken: token,
      links: { patreon: 'https://www.patreon.com/example' } });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + server.address().port;
  }
  let url = await start();
  const chapter = { slug: 'prologue', number: '0', title: 'Synthetic prologue', body: '<script>draft text</script>', revision: '' };
  const post = (changes, sentOrigin = origin) => fetch(url + '/studio', {
    method: 'POST', redirect: 'manual', headers: { authorization, origin: sentOrigin },
    body: new URLSearchParams({ ...chapter, ...changes })
  });
  return { post, read: path => fetch(url + path, { headers: { authorization } }).then(r => r.text()),
    guest: path => fetch(url + path),
    async restart() {
      await new Promise(resolve => server.close(resolve));
      url = await start();
    } };
}

test('previous draft survives restart and identical saves, stays private and can be restored in either direction', async t => {
  const { post, restart, guest, read } = await privateDraftFixture(t);
  const current = '/studio?chapter=prologue';
  const revision = async () => (await read(current)).match(/name="revision" value="([^"]+)"/)[1];
  const previous = async () => current + '&view=previous-draft&revision=' + await revision();
  const save = async body => assert.equal((await post({ intent: 'draft', revision: await revision(), body })).status, 303);
  assert.equal((await post({ intent: 'publish', body: 'Reader copy' })).status, 303);
  assert.doesNotMatch(await read(current), /Review previous draft/);
  await save('Private <original>');
  await save('Replacement');
  const stale = await previous();
  const old = await revision();
  await save('Replacement');
  await restart();
  assert.match(await read(stale), /Draft changed/);
  const link = await previous();
  assert.notEqual((await guest(link)).status, 200);
  const editor = await read(link);
  assert.match(editor, /Private &lt;original&gt;<\/textarea>/);
  assert.doesNotMatch(editor, /value="publish"/);
  assert.equal((await post({ intent: 'draft', revision: old, body: 'Stale' })).status, 409);
  assert.match(await read(current), /Replacement<\/textarea>/);
  await save('Private <original>');
  assert.match(await read(await previous()), /Replacement<\/textarea>/);
  const published = await (await guest('/read/prologue')).text();
  assert.match(published, /Reader copy/);
  assert.doesNotMatch(published, /Private|Replacement/);
});

test('private plans survive restart, become drafts and cannot replace prose or publish empty', async t => {
  const { post, restart, guest, read: studioPage } = await privateDraftFixture(t);
  const read = () => studioPage('/studio?chapter=prologue');
  const plan = { title: '', body: '   ', intent: 'draft' };
  assert.equal((await post(plan)).status, 303);
  await restart();
  const version = html => html.match(/name="revision" value="([^"]+)"/)[1];
  const page = await read();
  assert.match(page, /Untitled chapter 0/);
  assert.match(page, /class="publication-state">Planned</);
  assert.match(page, /name="body"[^>]*><\/textarea>/);
  const first = version(page);
  const renamed = { ...plan, title: 'Opening', revision: first };
  assert.equal((await post(renamed)).status, 303);
  const updated = await read();
  const revision = version(updated);
  assert.notEqual(first, revision);
  const refused = await post({ ...renamed, revision, intent: 'publish' });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /Add chapter text before publishing/);
  assert.equal((await guest('/read/prologue')).status, 404);
  assert.doesNotMatch(await (await guest('/chapters')).text(), /Opening/);
  assert.equal((await post({ ...renamed, revision, body: 'First paragraph.' })).status, 303);
  const written = await read();
  assert.match(written, /class="publication-state">Private draft</);
  assert.match(written, /First paragraph\./);
  assert.equal((await post({ ...renamed, revision })).status, 409);
  assert.equal((await post({ ...renamed, revision: version(written) })).status, 409);
  assert.equal(version(await read()), version(written));
  assert.equal((await post({ ...renamed, revision: version(written), body: 'First paragraph.', intent: 'publish' })).status, 303);
  assert.match(await (await guest('/read/prologue')).text(), /First paragraph\./);
});

test('untitled drafts survive restart and require an explicit title before publication', async t => {
  const { post, restart, guest, read: studioPage } = await privateDraftFixture(t);
  const read = () => studioPage('/studio?chapter=prologue');
  const untitled = { title: '   ', body: 'Private opening.' };
  assert.equal((await post({ ...untitled, intent: 'preview' })).status, 200);
  assert.equal((await post({ ...untitled, intent: 'draft' })).status, 303);
  await restart();
  const page = await read();
  assert.match(page, /Untitled chapter 0/);
  assert.match(page, /name="title"[^>]*value=""/);
  const revision = page.match(/name="revision" value="([^"]+)"/)[1];
  for (const version of ['', revision, '0'.repeat(36)]) {
    const rejected = await post({ ...untitled, slug: version ? 'prologue' : 'new-copy',
      body: 'Keep <my edits>', revision: version, intent: 'publish' });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.headers.get('cache-control'), 'no-store');
    const retry = await rejected.text();
    assert.match(retry, /Add a title before publishing/);
    assert.match(retry, /Keep &lt;my edits&gt;<\/textarea>/);
    assert.ok(retry.includes('name="revision" value="' + version + '"'));
    assert.ok(retry.includes('value="' + (version ? 'prologue' : 'new-copy') + '"'));
  }
  assert.equal((await guest('/read/prologue')).status, 404);
  assert.match(await read(), /Private opening\./);
  const conflict = await post({ ...untitled, intent: 'draft', revision: '0'.repeat(36), body: 'Other tab.' });
  assert.equal(conflict.status, 409);
  assert.match(conflict.headers.get('content-security-policy'), /connect-src 'self'$/);
  const recovered = await conflict.text();
  assert.match(recovered, /data-chapter-conflict/);
  assert.match(recovered, /Other tab\./);
  assert.match(recovered, /name="title"[^>]*value=""/);
  const named = { ...untitled, title: 'Untitled chapter 0', revision, intent: 'publish' };
  assert.equal((await post(named)).status, 303);
  const published = await read();
  assert.match(published, /name="title"[^>]*value="Untitled chapter 0"/);
  const latest = published.match(/name="revision" value="([^"]+)"/)[1];
  assert.equal((await post({ ...untitled, revision: latest, intent: 'draft' })).status, 303);
  assert.match(await read(), /Published · unpublished changes/);
  assert.match(await (await guest('/read/prologue')).text(), /Untitled chapter 0/);
});

test('drafts are private, explicit publication persists, and stale edits cannot replace it', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'heaven-booksite-test-'));
  const token = 'synthetic-owner-token-for-test-only-1234';
  const authorization = 'Basic ' + Buffer.from('owner:' + token).toString('base64');
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const origin = 'https://booksite.example.test';
  async function start() {
    server = createBooksite({ directory, origin, ownerToken: token,
      links: { patreon: 'https://www.patreon.com/example' } });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + server.address().port;
  }
  let url = await start();
  const chapter = { slug: 'prologue', number: '0', title: 'Synthetic prologue', body: '<script>draft text</script>', revision: '' };
  const post = (changes, sentOrigin = origin) => fetch(url + '/studio', {
    method: 'POST', redirect: 'manual', headers: { authorization, origin: sentOrigin },
    body: new URLSearchParams({ ...chapter, ...changes })
  });
  assert.equal((await fetch(url + '/studio')).status, 401);
  const studio = await fetch(url + '/studio', { headers: { authorization } });
  assert.equal(studio.headers.get('referrer-policy'), 'same-origin');
  assert.equal((await post({ intent: 'preview' }, 'https://example.invalid')).status, 403);
  const anonymousPreview = await fetch(url + '/studio', { method: 'POST', headers: { origin },
    body: new URLSearchParams({ ...chapter, intent: 'preview' }) });
  assert.equal(anonymousPreview.status, 401);
  const unsaved = await post({ intent: 'preview', opening: 'register' });
  assert.equal(unsaved.status, 200);
  assert.equal(unsaved.headers.get('cache-control'), 'no-store');
  const unsavedPage = await unsaved.text();
  assert.match(unsavedPage, /noindex,nofollow/);
  assert.match(unsavedPage, /data-opening="register"/);
  assert.match(unsavedPage, /&lt;script&gt;draft text&lt;\/script&gt;/);
  assert.doesNotMatch(unsavedPage, /data-reader|<script>/);
  assert.equal((await fetch(url + '/studio?chapter=prologue', { headers: { authorization } })).status, 404);
  assert.equal((await fetch(url + '/read/prologue')).status, 404);
  assert.equal((await post({ intent: 'publish' }, 'https://example.invalid')).status, 403);
  assert.equal((await post({ intent: 'publish' }, 'null')).status, 403);
  assert.equal((await post({ intent: 'draft', opening: 'constructor' })).status, 400);
  assert.equal((await post({ intent: 'draft' })).status, 303);
  assert.equal((await fetch(url + '/read/prologue')).status, 404);
  assert.doesNotMatch(await (await fetch(url + '/chapters')).text(), /Synthetic prologue/);
  const sitemapUrl = () => url + '/sitemap.xml';
  const readSitemap = () => fetch(sitemapUrl(), { headers: { 'x-forwarded-host': 'other.example.test' } });
  const firstMap = await readSitemap();
  assert.equal(firstMap.status, 200);
  assert.equal(firstMap.headers.get('cache-control'), 'no-store');
  assert.match(firstMap.headers.get('content-type'), /^application\/xml/);
  const draftMap = await firstMap.text();
  assert.match(draftMap, /<loc>https:\/\/booksite\.example\.test\/chapters<\/loc>/);
  assert.doesNotMatch(draftMap, /prologue|studio|draft text|other\.example\.test/);
  assert.equal(await (await fetch(url + '/robots.txt')).text(),
    'User-agent: *\nDisallow: /studio\nSitemap: https://booksite.example.test/sitemap.xml\n');
  const editor = await (await fetch(url + '/studio?chapter=prologue', { headers: { authorization } })).text();
  const revision = /name="revision" value="([^"]+)"/.exec(editor)[1];
  assert.equal((await post({ revision, intent: 'publish' })).status, 303);
  const conflict = await post({ revision, intent: 'publish', title: 'Stale <title>', body: '</textarea><script>STALE EDIT</script>' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.headers.get('cache-control'), 'no-store');
  const recovery = await conflict.text();
  assert.match(recovery, /noindex,nofollow/);
  assert.match(recovery, /Stale &lt;title&gt;/);
  assert.match(recovery, /data-unsaved-draft-copy/);
  assert.match(recovery, /maxlength="180000">&lt;\/textarea&gt;&lt;script&gt;STALE EDIT&lt;\/script&gt;<\/textarea>/);
  assert.match(recovery, /value="draft">Save recovered draft/);
  assert.doesNotMatch(recovery, /value="publish"|<script>/);
  const duplicateSlug = await post({ intent: 'draft', title: 'Different chapter' });
  assert.equal(duplicateSlug.status, 409);
  assert.doesNotMatch(await duplicateSlug.text(), /Save recovered draft/);
  assert.match(await (await readSitemap()).text(), /<loc>https:\/\/booksite\.example\.test\/read\/prologue<\/loc>/);
  const mapHead = await fetch(sitemapUrl(), { method: 'HEAD' });
  assert.equal(mapHead.status, 200);
  assert.equal(await mapHead.text(), '');
  const current = await (await fetch(url + '/studio?chapter=prologue', { headers: { authorization } })).text();
  const currentRevision = /name="revision" value="([^"]+)"/.exec(current)[1];
  const recoveryRevision = /name="revision" value="([^"]+)"/.exec(recovery)[1];
  assert.equal(recoveryRevision, currentRevision);
  assert.notEqual(recoveryRevision, revision);
  assert.equal((await post({ revision: recoveryRevision, intent: 'draft', body: 'UNPUBLISHED EDIT' })).status, 303);
  await new Promise(resolve => server.close(resolve));
  url = await start();
  const response = await fetch(url + '/read/prologue');
  const text = await response.text();
  assert.equal(response.status, 200);
  assert.match(text, /&lt;script&gt;draft text&lt;\/script&gt;/);
  assert.doesNotMatch(text, /UNPUBLISHED EDIT|STALE EDIT|<script>draft text/);
  assert.doesNotMatch(await (await readSitemap()).text(), /UNPUBLISHED EDIT|draft text/);
  assert.match(await (await fetch(url + '/')).text(), /href="https:\/\/www\.patreon\.com\/example"/);

  const previewUrl = url + '/studio?chapter=prologue&view=preview';
  assert.equal((await fetch(previewUrl)).status, 401);
  const preview = await fetch(previewUrl, { headers: { authorization } });
  assert.equal(preview.headers.get('cache-control'), 'no-store');
  const privatePage = await preview.text();
  assert.match(privatePage, /<p\b[^>]*>UNPUBLISHED EDIT<\/p>/);
  assert.doesNotMatch(privatePage, /<textarea|data-reader/);
  const savedEditor = await (await fetch(url + '/studio?chapter=prologue', { headers: { authorization } })).text();
  assert.match(savedEditor, /Published · unpublished changes/);
  assert.match(savedEditor, /href="\/read\/prologue">View published chapter/);
  const savedRevision = /name="revision" value="([^"]+)"/.exec(savedEditor)[1];
  const unsavedEdit = await post({ revision: currentRevision, intent: 'preview', body: 'UNSAVED PREVIEW' });
  assert.equal(unsavedEdit.status, 200);
  assert.match(await unsavedEdit.text(), /UNSAVED PREVIEW/);
  assert.match(await (await fetch(previewUrl, { headers: { authorization } })).text(), /UNPUBLISHED EDIT/);
  assert.doesNotMatch(await (await fetch(url + '/read/prologue')).text(), /UNSAVED PREVIEW/);
  const unpublish = (revision, sentOrigin = origin) => fetch(url + '/studio', {
    method: 'POST', redirect: 'manual', headers: { authorization, origin: sentOrigin },
    body: new URLSearchParams({ slug: 'prologue', revision, intent: 'unpublish' })
  });
  assert.equal((await unpublish(savedRevision, 'https://example.invalid')).status, 403);
  const staleWithdrawal = await unpublish(currentRevision);
  assert.equal(staleWithdrawal.status, 409);
  assert.doesNotMatch(await staleWithdrawal.text(), /<textarea|UNPUBLISHED EDIT/);
  assert.equal((await fetch(url + '/read/prologue')).status, 200);
  assert.equal((await unpublish(savedRevision)).status, 303);
  assert.equal((await fetch(url + '/read/prologue')).status, 404);
  assert.doesNotMatch(await (await fetch(url + '/chapters')).text(), /Synthetic prologue/);
  assert.doesNotMatch(await (await readSitemap()).text(), /read\/prologue/);
  assert.equal((await post({ revision: savedRevision, intent: 'publish' })).status, 409);
  const withdrawnEditor = await (await fetch(url + '/studio?chapter=prologue', { headers: { authorization } })).text();
  assert.match(withdrawnEditor, /UNPUBLISHED EDIT/);
  const withdrawnRevision = /name="revision" value="([^"]+)"/.exec(withdrawnEditor)[1];
  assert.equal((await post({ revision: withdrawnRevision, intent: 'publish', body: 'Revised edition' })).status, 303);
  const restored = await fetch(url + '/read/prologue');
  assert.equal(restored.headers.get('cache-control'), 'no-store');
  assert.match(await restored.text(), /Revised edition/);
});

test('a reader-only deployment reports its exact revision and keeps the studio disabled', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'heaven-booksite-read-only-'));
  const sourceSha = '1234567890abcdef1234567890abcdef12345678';
  const server = createBooksite({ directory, sourceSha });
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  assert.equal(await (await fetch(url + '/healthz')).text(), 'ok\n');
  const version = await fetch(url + '/version.json');
  assert.equal(version.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await version.json(), { repository: 'fengie/heaven_booksite', sha: sourceSha });
  assert.equal((await fetch(url + '/studio')).status, 503);
  assert.equal((await fetch(url + '/studio', { method: 'POST' })).status, 503);
  assert.equal((await fetch(url + '/chapters')).status, 200);
  assert.equal((await fetch(url + '/sitemap.xml')).status, 404);
  assert.equal(await (await fetch(url + '/robots.txt')).text(), 'User-agent: *\nDisallow: /\n');
});

test('public navigation reads the selected chapter without reopening an unrelated draft', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-chapter-index-'));
  const server = createBooksite({ directory });
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const published = { slug: 'published', number: 1, title: 'Published Chapter', body: 'Published passage.' };
  const privatePath = join(directory, 'private.json');
  await writeFile(join(directory, 'published.json'), JSON.stringify({
    draft: { ...published, body: 'Private revision.' }, published
  }));
  await writeFile(privatePath, JSON.stringify({
    draft: { slug: 'private', number: 2, title: 'Unpublished Chapter', body: 'Private manuscript.' }, published: null
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  const firstIndex = await (await fetch(url + '/chapters')).text();
  assert.match(firstIndex, /Published Chapter/);
  assert.doesNotMatch(firstIndex, /Unpublished Chapter|Private manuscript/);

  // Inject an unrelated storage failure after the chapter metadata is loaded.
  await writeFile(privatePath, '{unreadable draft');
  const response = await fetch(url + '/read/published');
  assert.equal(response.status, 200);
  const page = await response.text();
  assert.match(page, /Published passage/);
  assert.doesNotMatch(page, /Private revision|Private manuscript/);
  assert.equal((await fetch(url + '/read/private')).status, 404);
});

test('health refuses a bad restored chapter index and can retry after repair', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'booksite-restored-chapter-health-'));
  const server = createBooksite({ directory });
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const path = join(directory, 'restored.json');
  const chapter = { slug: 'restored', number: 1, title: 'Restored chapter', body: 'Synthetic manuscript.' };
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  for (const badRecord of [
    '{truncated',
    JSON.stringify({ draft: { ...chapter, body: null }, published: null }),
    JSON.stringify({ draft: chapter, published: { ...chapter, slug: 'different-chapter' } })
  ]) {
    await writeFile(path, badRecord);
    const health = await fetch(url + '/healthz');
    assert.equal(health.status, 503);
    assert.equal(health.headers.get('cache-control'), 'no-store');
    assert.equal(await health.text(), 'unavailable\n');
  }
  await writeFile(path, JSON.stringify({ draft: chapter, published: chapter }));
  const repaired = await fetch(url + '/healthz');
  assert.equal(repaired.status, 200);
  assert.equal(await repaired.text(), 'ok\n');
  assert.match(await (await fetch(url + '/read/restored')).text(), /Synthetic manuscript/);
});
