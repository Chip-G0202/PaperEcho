import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FeedbackService, readCanonicalFeedback, canonicalFeedbackActionRows } from '../../workflow/tools/lib/control_feedback_service.mjs';
import { ZoteroRatingSync, withZoteroRatingMutation, protectsDirectRating, recoverRatingBindings } from '../../workflow/tools/lib/zotero_rating_sync.mjs';
import { ratingBinding } from '../../workflow/tools/lib/zotero_rating_binding.mjs';
import { ZoteroWebApiBackend } from '../../workflow/tools/lib/zotero_web_api_backend.mjs';
import { ZoteroCliBackend } from '../../workflow/tools/lib/zotero_cli_backend.mjs';
import { applyCorrectionPlan } from '../../workflow/tools/maintenance/zotero_feedback_collection_corrections.mjs';
import { projectLiteratureClassification } from '../../workflow/tools/stage1/semantic_grade_synthesis.mjs';
import { RATING_STANDARD_VERSION } from '../../workflow/tools/lib/grade_primitives.mjs';

const key = { root:'COLROOT1', month:'COLMONTH', day:'COLDAY01', source:'COLRS001', a:'COLGRA01', b:'COLGRB01',
  c:'COLGRC01', d:'COLTRASH', keep:'COLKEEP1', other:'COLOTHER', item:'ITEMTEST' };
const rows = [
  ['文献池',key.root,false], ['2026年11月',key.month,key.root], ['11月30日',key.day,key.month],
  ['RSS订阅',key.source,key.day], ['A课题相关',key.a,key.day], ['B专题相关',key.b,key.day], ['C领域相关',key.c,key.day],
  ['待删除',key.d,key.root], ['个人项目',key.keep,false], ['A课题相关',key.other,false],
].map(([name,key,parentCollection]) => ({name,key,parentCollection}));
const library = { backend:'cli', id:'synthetic-library' };
const article = projectLiteratureClassification({ doi:'10.1234/zotero-rating-fixture', title:'合成文献', rule_grade:'C',
  semantic_grade:'C', semantic_stage_status:'completed', rating_standard_version:RATING_STANDARD_VERSION, rating_rules_fingerprint:'a'.repeat(64) });
const summary = {
  rating_sync_library:library, pool_collection_key:key.root, month_collection_key:key.month, date_collection_key:key.day,
  month_collection_name:rows[1].name, date_collection_name:rows[2].name, grade_collections:{ C:key.c }, source_collections:{ RSS:key.source },
  verified_write_items:[{ itemKey:key.item, doi:article.doi, source_collection_key:key.source, grade_collection_key:key.c }],
};

async function fixture(t) {
  const reviewRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zotero-rating-'));
  t.after(() => fs.rm(reviewRoot, { recursive:true, force:true }));
  const f = { reviewRoot, queued:[], calls:[], collections:rows.slice(), library,
    remote:{ key:key.item, version:4, data:{ itemType:'journalArticle', DOI:article.doi,
      title:'Original', tags:[{tag:'personal'}], collections:[key.source,key.c,key.keep,key.other] } },
    children:{ attachment:'PDF', note:'personal note', annotation:'highlight' } };
  const feedback = new FeedbackService({ reviewRoot });
  const binding = ratingBinding(summary, article, 'cli');
  const create = () => new ZoteroRatingSync({ reviewRoot, defer:(fn, ms) => f.queued.push({ fn, ms }), backendFactory:async () => f.adapter });
  f.adapter = {
    ratingSyncLibrary:async () => f.library,
    getItemDetails:async () => { if (f.failRead) throw new Error('transport timeout'); return structuredClone(f.remote); },
    getCollections:async () => f.collections,
    writeRatingCollections:async plan => {
      f.calls.push(plan);
      if (f.onWrite) return f.onWrite(plan);
      f.remote.data.collections = plan.next;
      return 'written';
    },
  };
  f.submit = (manualGrade, expectedRevision = null, { paper = article, intent = { binding }, requestId = `request-${expectedRevision}` } = {}) =>
    feedback.submit({ kind:manualGrade === null ? 'manual_grade_undo' : 'manual_grade', paper, manualGrade,
      requestId, expectedRevision, zoteroSync:intent });
  f.sync = create();
  f.restart = () => { f.queued = []; f.sync = create(); f.sync.request(); };
  f.drain = async () => { while (f.queued.length) await f.queued.shift().fn(); };
  f.latest = async () => (await feedback.current())[0];
  f.feedback = feedback;
  return f;
}

test('a superseded core leaves durable Zotero intents pending without external calls', async t => {
  const f = await fixture(t);
  await f.submit('A');
  f.sync.authorize = async () => { throw new Error('CORE_ENTRY_MISMATCH'); };
  f.sync.backendFactory = () => assert.fail('superseded core must never open Zotero');
  f.sync.request();
  await f.drain();
  assert.equal((await f.latest()).zotero_sync.status,'pending');
  assert.equal(f.calls.length,0);
});

test('closing the owning workbench prevents deferred Zotero writes', async t => {
  const f = await fixture(t);
  await f.submit('A');
  f.sync.request();
  f.sync.stop();
  await f.drain();
  assert.equal(f.calls.length,0);
  assert.equal((await f.latest()).zotero_sync.status,'pending');
});

test('Zotero status receipts share one feedback snapshot and never expose bindings', async t => {
  const f = await fixture(t);
  const first = await f.submit('A');
  const other = { ...article, doi:'10.1234/other-fixture' };
  const second = await f.submit('B', null, {paper:other,intent:{reason:'identity'},requestId:'other'});
  const current = f.sync.current.bind(f.sync);
  let reads = 0;
  f.sync.current = () => { reads++; return current(); };
  f.sync.backendFactory = () => assert.fail('receipts must not read or write Zotero');
  assert.deepEqual(await f.sync.statuses([other, article, {doi:'10.1234/no-rating'}]), [
    {decisionRevision:second.decisionRevision,zoteroSync:{status:'blocked',reason:'identity'}},
    {decisionRevision:first.decisionRevision,zoteroSync:{status:'pending'}},
    {decisionRevision:null,zoteroSync:undefined},
  ]);
  assert.equal(reads, 1);
});

test('direct grades migrate in place, D is reversible, and repeated confirmations verify without writing', async t => {
  const f = await fixture(t);
  const children = structuredClone(f.children);
  const first = await f.submit('A');
  assert.equal(first.effectiveGrade, 'A');
  assert.equal(first.zoteroSync.status, 'pending');
  f.restart(); // No worker had been scheduled when the durable decision was committed.
  await f.drain();
  assert.equal((await f.latest()).zotero_sync.status, 'synced');
  assert.deepEqual(f.remote.data.collections, [key.source,key.keep,key.other,key.a]);
  const duplicate = await f.submit('A');
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.zoteroSync.status, 'synced');
  await f.submit('B', 1);
  f.sync.request();
  await f.drain();
  await f.submit('B', 2);
  f.sync.request();
  await f.drain();
  assert.equal((await f.latest()).zotero_sync.status, 'unchanged');
  assert.equal(f.calls.length, 2);
  await f.submit('A', 3);
  f.sync.request();
  await f.drain();
  await f.submit('D', 4);
  f.sync.request();
  await f.drain();
  assert.ok(f.remote.data.collections.includes(key.d));
  await f.submit(null, 5);
  f.sync.request();
  await f.drain();
  assert.deepEqual(f.remote.data.collections, [key.source,key.keep,key.other,key.c]);
  assert.equal(f.remote.key, key.item);
  assert.equal(f.remote.data.title, 'Original');
  assert.deepEqual(f.remote.data.tags, [{tag:'personal'}]);
  assert.deepEqual(f.children, children);
  assert.deepEqual(canonicalFeedbackActionRows(await readCanonicalFeedback(f.reviewRoot), f.reviewRoot), []);
});

test('concurrent saves supersede old receipts and undo restores a real grade or stops at review', async t => {
  const f = await fixture(t);
  await f.submit('A');
  f.onWrite = async plan => {
    await f.submit('B', 1);
    await f.submit('D', 2);
    f.remote.data.collections = plan.next;
    f.onWrite = null;
    return 'written';
  };
  assert.equal((await f.sync.startBatch()).batch.total, 1);
  await f.drain();
  assert.equal((await f.sync.batchStatus()).batch.synced, 1);
  const state = await readCanonicalFeedback(f.reviewRoot);
  assert.deepEqual(state.history.map(event => event.zotero_sync.status), ['superseded','superseded','synced']);
  assert.deepEqual(f.remote.data.collections, [key.source,key.keep,key.other,key.d]);
  const held = projectLiteratureClassification({ ...article, doi:'10.1234/held-zotero-fixture', semantic_grade:'A' });
  const receipt = await f.submit('A', null, { paper:held, intent:{ reason:'not_written' }, requestId:'held-set' });
  assert.equal(receipt.effectiveGrade, 'A');
  assert.equal(receipt.zoteroSync.reason, 'not_written');
  const undone = await f.submit(null, receipt.decisionRevision, { paper:held, intent:{ reason:'not_written' }, requestId:'held-undo' });
  assert.equal(undone.effectiveGrade, null);
  assert.equal(undone.zoteroSync.reason, 'no_grade');
});

test('batch retries the clear intent after an in-flight human rating and a failed automatic restore', async t => {
  const f = await fixture(t);
  const first = await f.submit('A');
  f.sync.request();
  await f.drain();
  const second = await f.submit('B',first.decisionRevision);
  let cleared;
  f.onWrite = async plan => {
    cleared = await f.submit(null,second.decisionRevision);
    f.remote.data.collections = plan.next;
    f.onWrite = null;
    f.failRead = true;
    return 'written';
  };
  f.sync.request();
  await f.drain();
  assert.equal(cleared.effectiveGrade,'C');
  assert.equal(cleared.manualGrade,null);
  assert.deepEqual(f.remote.data.collections,[key.source,key.keep,key.other,key.b]);
  assert.equal((await f.latest()).zotero_sync.status,'failed');
  f.failRead = false;
  assert.equal((await f.sync.startBatch()).batch.total,1);
  await f.drain();
  assert.equal((await f.latest()).zotero_sync.status,'synced');
  assert.deepEqual(f.remote.data.collections,[key.source,key.keep,key.other,key.c]);
});

test('restore after timeout, partial application and compare-and-swap conflict keeps user categories', async t => {
  const f = await fixture(t);
  await f.submit('A');
  f.failRead = true;
  f.sync.request();
  await f.drain();
  assert.equal((await f.latest()).manual_grade, 'A');
  assert.deepEqual((await f.sync.status(article)).zoteroSync, { status:'failed', reason:'timeout' });
  f.failRead = false;
  f.onWrite = async plan => {
    f.remote.data.collections.push(key.a); // simulated ambiguous/partial external update
    return 'written';
  };
  await f.sync.status(article, true);
  await f.drain();
  assert.equal((await f.sync.status(article)).zoteroSync.reason, 'unverified');
  f.onWrite = async () => {
    f.remote.data.collections.push('NEWCAT01');
    f.remote.version++;
    f.onWrite = null;
    return 'conflict';
  };
  await f.sync.status(article, true);
  await f.drain();
  assert.equal((await f.latest()).zotero_sync.status, 'synced');
  assert.ok(f.remote.data.collections.includes('NEWCAT01'));
  assert.ok(!f.remote.data.collections.includes(key.c));
});

test('restart reconciles an interrupted write against live state before repeating a mutation', async t => {
  const f = await fixture(t);
  await f.submit('A');
  await f.sync.update(await f.latest(), { status:'syncing' });
  f.remote.data.collections = [key.source,key.keep,key.other,key.a];
  f.restart();
  await f.drain();
  assert.equal((await f.latest()).zotero_sync.status, 'unchanged');
  assert.equal(f.calls.length, 0);
});

test('live library, bibliography, collection provenance and restrictions fail closed', async t => {
  const f = await fixture(t);
  assert.equal(ratingBinding({ ...summary, rating_sync_library:undefined }, article, 'cli'), null);
  assert.equal(ratingBinding(summary, article, 'web_api'), null);
  assert.equal(ratingBinding({ ...summary, rating_sync_unverified_items:[key.item] }, article, 'cli'), null);
  assert.equal(ratingBinding(summary, { title:article.title }, 'cli'), null);
  await f.submit('D');
  f.library = { ...library, id:'different' };
  f.sync.request();
  await f.drain();
  assert.equal((await f.latest()).zotero_sync.reason, 'library');
  f.library = library;
  f.remote.data.DOI = '10.1234/other-doi';
  await f.sync.status(article, true);
  await f.drain();
  assert.equal((await f.latest()).zotero_sync.reason, 'identity');
  f.remote.data.DOI = article.doi;
  f.collections = rows.filter(row => row.key !== key.d);
  await f.sync.status(article, true);
  await f.drain();
  assert.equal((await f.latest()).zotero_sync.reason, 'collection');
  assert.equal(f.calls.length, 0);
  assert.equal((await f.submit('A', 1, { paper:{...article, strict_exclusion_rule:'verified'} })).zoteroSync.reason, 'delivery_hold');
  const local = { ...article, doi:'10.1234/local-zotero-test' };
  assert.equal((await f.submit('A', null, { paper:local, intent:null, requestId:'local-only' })).zoteroSync, undefined);
});

test('Runner lock defers immediate work and legacy correction cannot overwrite a direct grade', async t => {
  const f = await fixture(t);
  await f.submit('A');
  await withZoteroRatingMutation(f.reviewRoot, async () => {
    f.sync.request();
    await f.queued.shift().fn();
    assert.equal(f.calls.length, 0);
    const action = { status:'planned', action:'move_between_grade_collections', itemKey:key.item, target_collection_key:key.b, source_collection_key:key.c };
    const plan = await applyCorrectionPlan({ actions:[action] }, {
      mayMove:async row => !await protectsDirectRating(f.reviewRoot, row), mcpToolCall:() => assert.fail('legacy overwrite'),
    });
    assert.equal(plan.actions[0].status, 'superseded_by_direct_rating');
  });
  await f.drain();
  assert.equal((await f.latest()).zotero_sync.status, 'synced');
});

test('initial delivery stays with Runner and a verified receipt can resume the pending direct decision', async t => {
  const f = await fixture(t);
  const saved = await f.submit('A', null, { intent:{ reason:'not_written' } });
  await recoverRatingBindings(f.reviewRoot, { ...summary, verified_write_items:[] });
  assert.equal((await f.latest()).zotero_sync.reason, 'not_written');
  await recoverRatingBindings(f.reviewRoot, summary);
  assert.equal((await f.latest()).decisionRevision, saved.decisionRevision);
  assert.equal((await f.latest()).zotero_sync.status, 'pending');
  f.restart();
  await f.drain();
  assert.equal((await f.latest()).zotero_sync.status, 'synced');
});

test('Web adapter writes only version-protected collections and returns a bounded conflict outcome', async () => {
  const backend = new ZoteroWebApiBackend({ userId:'12', apiKey:'synthetic' });
  const calls = [];
  backend._request = async (...args) => { calls.push(args); };
  const web = backend.ratingSyncLibrary();
  assert.equal(await backend.writeRatingCollections({library:web, itemKey:key.item, version:17, next:[key.a,key.keep]}), 'written');
  assert.deepEqual(calls[0], ['PATCH',`/items/${key.item}`,{collections:[key.a,key.keep]},{ifUnmodifiedSinceVersion:17,retries:1}]);
  assert.equal(await backend.writeRatingCollections({library:{ id:'user:44' },itemKey:key.item}), 'identity');
  backend._request = async () => { throw Object.assign(new Error('conflict'), {status:412}); };
  assert.equal(await backend.writeRatingCollections({library:web, itemKey:key.item, version:17, next:[key.a]}), 'conflict');
});

test('Desktop adapter bridge checks the active library, bibliography and only writes collection relationships', async () => {
  const item = {
    getField:name => ({ DOI:article.doi, url:'', extra:'' })[name], getCollections:() => item.collections,
    isRegularItem:() => true, collections:[1,3,9], setCollections:ids => { item.collections = ids; },
    save:async () => { item.saves++; }, saves:0, children:['PDF','note'], tags:['mine'],
  };
  const collections = new Map([[1,{key:key.source,id:1}], [2,{key:key.a,id:2}], [3,{key:key.c,id:3}], [9,{key:key.keep,id:9}]]);
  const handler = {
    Libraries:{ userLibraryID:1 }, DataDirectory:{ dir:'/fixtures/isolated' },
    Items:{ getByLibraryAndKey:(id,k) => id === 1 && k === key.item ? item : null },
    Collections:{ get:id => collections.get(id), getByLibraryAndKey:(id,k) => id === 1 && [...collections.values()].find(c => c.key === k) },
    DB:{ executeTransaction:callback => callback() },
  };
  const backend = new ZoteroCliBackend({ cliTool:'fixture' });
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  backend._exec = async ([command, source]) => {
    assert.equal(command, 'js');
    return { data:await new AsyncFunction('Zotero', source)(handler) };
  };
  const active = await backend.ratingSyncLibrary();
  const plan = { library:active, itemKey:key.item, expected:[key.source,key.c,key.keep], expectedData:{DOI:article.doi},
    next:[key.source,key.a,key.keep], checks:[] };
  assert.equal(await backend.writeRatingCollections(plan), 'written');
  assert.deepEqual(item.collections, [1,2,9]);
  assert.equal(await backend.writeRatingCollections(plan), 'conflict');
  handler.DataDirectory.dir = '/fixtures/other';
  assert.equal(await backend.writeRatingCollections(plan), 'identity');
  assert.equal(item.saves, 1);
  assert.deepEqual(item.children, ['PDF','note']);
  assert.deepEqual(item.tags, ['mine']);
});

test('one shared batch drains more than a page, coalesces clicks, skips verified items and retries only unfinished work', async t => {
  const f = await fixture(t);
  const remotes = new Map();
  const calls = new Map();
  const articles = Array.from({ length:30 }, (_, index) => ({
    paper:{ ...article, doi:`10.1234/batch-${index}` }, itemKey:`PAPER${String(index).padStart(3, '0')}`,
  }));
  for (const {paper,itemKey} of articles) remotes.set(itemKey, {
    key:itemKey, data:{ itemType:'journalArticle', DOI:paper.doi, collections:[key.source,key.c,key.keep] },
  });
  f.adapter.getItemDetails = async itemKey => structuredClone(remotes.get(itemKey));
  let online = true;
  f.adapter.writeRatingCollections = async ({itemKey,next}) => {
    calls.set(itemKey, (calls.get(itemKey) || 0) + 1);
    if (!online && itemKey === articles[29].itemKey) throw new Error('transport timeout');
    remotes.get(itemKey).data.collections = next;
    return 'written';
  };
  const submit = (index, grade, expectedRevision = null, intent = null) => {
    const {paper,itemKey} = articles[index];
    const bound = ratingBinding({ ...summary,
      verified_write_items:[{ itemKey, doi:paper.doi, source_collection_key:key.source, grade_collection_key:key.c }],
    }, paper, 'cli');
    return f.submit(grade, expectedRevision, { paper, intent:intent || { binding:bound }, requestId:`batch-${index}-${grade}` });
  };
  await submit(0, 'A');
  f.sync.request();
  await f.drain();
  for (let index = 1; index < articles.length; index++) await submit(index, 'A');
  const first = (await f.feedback.current()).find(entry => entry.doi === articles[1].paper.doi);
  await submit(1, null, first.decisionRevision); // Undo remains eligible and should verify the restored C.
  const second = (await f.feedback.current()).find(entry => entry.doi === articles[2].paper.doi);
  await submit(2, 'B', second.decisionRevision);
  const blocked = { ...article, doi:'10.1234/no-mapping' };
  await f.submit('D', null, { paper:blocked, intent:{reason:'identity'}, requestId:'no-mapping' });
  f.sync.request(); // Normal asynchronous dispatch is already scheduled.
  online = false;
  const [batch, duplicate] = await Promise.all([f.sync.startBatch(), f.sync.startBatch()]);
  assert.equal(batch.batch.total, 29);
  assert.deepEqual(batch, duplicate);
  assert.equal(f.queued.length, 1);
  assert.deepEqual(await f.sync.startBatch(), batch);
  await f.drain();
  assert.deepEqual((await f.sync.batchStatus()).batch, { total:29,synced:28,remaining:0,unfinished:1,running:false });
  assert.equal(calls.get(articles[0].itemKey), 1);
  assert.equal(calls.has(articles[1].itemKey), false);
  assert.deepEqual(remotes.get(articles[2].itemKey).data.collections, [key.source,key.keep,key.b]);
  assert.equal((await f.feedback.current()).find(entry => entry.doi === blocked.doi).zotero_sync.reason, 'identity');
  online = true;
  assert.equal((await f.sync.startBatch()).batch.total, 1);
  await f.drain();
  assert.deepEqual((await f.sync.batchStatus()).batch, { total:1,synced:1,remaining:0,unfinished:0,running:false });
  assert.equal(calls.get(articles[29].itemKey), 2);
  const previous = (await f.feedback.current()).find(entry => entry.doi === articles[29].paper.doi);
  await submit(29, 'D', previous.decisionRevision);
  assert.equal((await f.sync.batchStatus()).batch.running, false);
  assert.equal((await f.sync.startBatch()).batch.total, 1);
  await f.drain();
  assert.equal((await f.sync.startBatch()).batch.total, 0);
});

test('batch retries stay in the currently verified Desktop library when the journal contains more than one', async t => {
  const f = await fixture(t);
  f.sync.backend = 'cli';
  await f.submit('A');
  const other = { ...article, doi:'10.1234/previous-library' };
  const olderSummary = { ...summary, rating_sync_library:{ ...library, id:'previous-library' },
    verified_write_items:[{ itemKey:'OLDER001', doi:other.doi, source_collection_key:key.source, grade_collection_key:key.c }] };
  const binding = ratingBinding(olderSummary, other, 'cli');
  await f.submit('A', null, { paper:other, intent:{binding}, requestId:'older-library' });
  const older = (await f.feedback.current()).find(entry => entry.doi === other.doi);
  await f.sync.update(older, { status:'failed', reason:'timeout' });
  const start = await f.sync.startBatch();
  assert.equal(start.batch.total, 1);
  await f.drain();
  assert.equal((await f.sync.batchStatus()).batch.synced, 1);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.feedback.current()).find(entry => entry.doi === other.doi).zotero_sync.status, 'failed');
});

test('unconfirmed migrated history suspends automatic sync and retry while keeping the queued intent', async t => {
  const f = await fixture(t);
  const receipt = await f.submit('A');
  const pending = await fs.readFile(path.join(f.reviewRoot, 'paper_feedback.json'));
  let blocked = true;
  f.sync.recoveryBlocked = async () => blocked;
  f.sync.backendFactory = async () => {
    assert.equal(blocked, false, 'the recovery gate must precede backend access');
    return f.adapter;
  };
  f.sync.request();
  await f.drain();
  assert.equal((await f.sync.startBatch()).recoveryBlocked, true);
  assert.deepEqual(await f.sync.status(article, true), {
    zoteroSync: { status: 'blocked', reason: 'historical_recovery' }, decisionRevision: receipt.decisionRevision,
  });
  assert.deepEqual(await fs.readFile(path.join(f.reviewRoot, 'paper_feedback.json')), pending);
  assert.equal(f.calls.length, 0);
  blocked = false;
  f.sync.request();
  await f.drain();
  assert.equal(f.calls.length, 1);
  assert.equal((await f.latest()).zotero_sync.status, 'synced');
});
