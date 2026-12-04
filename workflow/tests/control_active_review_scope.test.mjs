import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FeedbackService, feedbackIdentity } from '../tools/lib/control_feedback_service.mjs';
import { getDefaultZoteroLibraryIndexPath } from '../tools/lib/zotero_library_index_store.mjs';
import { ReviewQueryService } from '../tools/lib/control_review_query_service.mjs';
import { finalizePendingPaperReview, pendingPaperReviewPath, readPendingPaperReview, preparePendingPaperReview, attachPendingPaperReview } from '../tools/lib/pending_paper_review.mjs';
import { buildStage4StandaloneExportSource, buildFinalExportPayload, buildProspectiveStage4ExportSource, buildFinalReviewMembership, isManualReviewReachable } from '../tools/stage4/finalize_exports_support.mjs';
import { getWeeklyReviewEvidence, exportAllResearchOsXlsxWithNodeFallback } from '../tools/stage4/spreadsheet_adapter.mjs';
import { readXlsxSheets } from '../tools/lib/review_workbook_reader.mjs';
import { prepareStage4ExportSource } from '../tools/stage4/export_source_step.mjs';

const paper = (index, needsReview = true) => ({ title: `Synthetic mechanism review paper ${index}`, doi: `10.1234/scope-${index}`, grade: 'C', rule_grade: needsReview ? 'B' : 'C', llm_review_grade: 'C', needs_human_review: needsReview });
const finalEligible = (item) => ({ ...item, pre_llm_skip_writeback: false, review_consensus_required: false });
async function fixture(t) {
  const base = fileURLToPath(new URL('../../tests/runs/control-review-scope/', import.meta.url));
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'scope-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const reviewRoot = path.join(root, 'review_results', '文献评价');
  const feedback = new FeedbackService({ reviewRoot });
  const query = new ReviewQueryService({ root, reviewRoot, feedback, rules: { list: async () => [] } });
  const write = async (file, value) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, JSON.stringify(value)); };
  const run = async (id, startedAt, items, { profile = 'standard', pipeline = id, report = {}, weekly = false } = {}) => {
    const manifest = { schemaVersion: 1, runId: id, pipelineMode: 'desktop', feedbackContractVersion: 1, startedAt, status: 'completed', artifacts: [{ kind: 'pipeline', rootKey: 'research', path: `pipeline/${pipeline}` }, ...(weekly ? [{ kind: 'weekly_export' }] : [])] };
    await write(path.join(query.runRoot, id, 'run_group.json'), manifest);
    const dir = path.join(query.researchRoot, 'pipeline', pipeline);
    await write(path.join(dir, 'run_report.json'), { run_id: id, started_at: startedAt, profile, ...report });
    if (items !== null) await write(path.join(dir, 'triaged_items.json'), items);
    return manifest;
  };
  return { root, reviewRoot, feedback, query, run, write };
}

test('review projection joins multiple identifiers once and rejects conflicting active matches', async (t) => {
  const app = await fixture(t);
  const admitted = { ...paper('admitted', false), pmid: '700001' };
  const run = { runId: 'identity-review' };
  app.query.latestWeeklyData = async () => ({ run, items: [admitted] });
  const primary = { ...admitted, rule_grade: 'B' };
  const active = [primary];
  app.query.currentReviewScope = async () => ({ run, items: active });
  const joined = await app.query.reviewData();
  assert.equal(joined.items.length, 1);
  assert.equal(joined.items[0]._activeManualItem.doi, admitted.doi);

  active[0] = { ...primary, pmid: '' };
  active.push({ ...paper('independent'), pmid: admitted.pmid });
  await assert.rejects(app.query.reviewData(), /FEEDBACK_IDENTITY_AMBIGUOUS/);
});

test('manual focus returns the first live review and its unified page from the same sorted snapshot', async (t) => {
  const app = await fixture(t);
  const focused = { view: 'all', limit: 25, focus: 'manual' };
  const empty = await app.query.weekly(focused);
  assert.deepEqual(empty, { runId: null, total: 0, items: [], offset: 0, focusPaperId: null });
  const normal = Array.from({ length: 24 }, (_, i) => paper(i, false));
  const manual = Array.from({ length: 26 }, (_, i) => finalEligible(paper(100 + i)));
  const run = await app.run('focus-current', '2026-10-01T05:00:00Z', [...normal, ...manual],
    { weekly: true, report: { steps: { med_weekly_synthesis: { completed: true } } } });
  await app.write(path.join(app.query.pipeline(run), 'desktop_daily_review_source.json'), { triaged: normal });
  await app.write(path.join(app.query.pipeline(run), 'zotero_writeback_summary.json'),
    { writeback_items: normal.map((item, i) => ({ ...item, itemKey: `FOCUS${i}` })) });

  const first = await app.query.weekly(focused);
  assert.equal(first.offset, 0);
  assert.equal(first.total, 50);
  assert.equal(first.focusPaperId, first.items[24].id);
  assert.equal(first.items[24].doi, manual[0].doi);
  const session = await app.query.weekly({ ...focused, orderAt: 'latest' });
  assert.equal(session.orderAt, 0);
  assert.equal(session.unratedTotal, 50);

  // An intervening decision after the home count shifts the first pending item to the next page.
  await app.feedback.submit({ kind: 'manual_grade', expectedRevision: null, paper: await app.query.resolvePaper(first.runId, first.focusPaperId),
    manualGrade: 'C', requestId: 'focus-intervening-decision' });
  const second = await app.query.weekly(focused);
  assert.equal(second.offset, 25);
  assert.equal(second.focusPaperId, second.items[0].id);
  assert.equal(second.items[0].doi, manual[1].doi);
  assert.ok(second.items.every(item => item.manualReviewPending));
  const continuation = await app.query.weekly({ ...focused, focus: 'unrated', offset: 25, orderAt: session.orderAt });
  assert.equal(continuation.offset, 25);
  assert.equal(continuation.focusPaperId, continuation.items[0].id);
  assert.equal(continuation.items[0].doi, manual[1].doi);
  assert.equal(continuation.unratedTotal, 49);
  const back = await app.query.weekly({ view: 'all', limit: 25, orderAt: session.orderAt });
  assert.equal(back.items[24].id, session.focusPaperId);
  assert.equal(back.items[24].manualGrade, 'C');
  assert.equal(back.items[24].manualReviewPending, false);
  const normalEntry = await app.query.weekly({ view: 'all', limit: 25 });
  assert.equal(normalEntry.items[0].doi, normal[0].doi);
  assert.equal(normalEntry.items[24].manualReviewPending, false);
  assert.ok(!Object.hasOwn(normalEntry, 'focusPaperId'));

  await app.query.captureRunAdmissions('desktop', run.runId);
  await app.run('focus-cleared', '2026-10-02T05:00:00Z', []);
  const carried = await app.query.weekly(focused);
  assert.equal(carried.offset, 25);
  assert.equal(carried.items[0].id, carried.focusPaperId);
  assert.equal(carried.items[0].doi, manual[1].doi);
  assert.equal((await app.query.weekly()).total, 24); // The current Weekly remains independent of the queue.
});

test('verified feedback survives later manifests, a restart, and cleanup without inflating current results', async t => {
  const app = await fixture(t);
  async function weekly(id, day, items) {
    const run = await app.run(id, `2026-10-${day}T05:00:00Z`, items,
      { weekly: true, report: { steps: { med_weekly_synthesis: { completed: true } } } });
    await app.write(path.join(app.query.pipeline(run), 'desktop_daily_review_source.json'), { triaged: items.filter(item => !item.needs_human_review) });
    await app.write(path.join(app.query.pipeline(run), 'zotero_writeback_summary.json'), { writeback_items:
      items.filter(item => !item.needs_human_review).map((item, i) => ({ ...item, itemKey: `SYNC${i}` })) });
    return run;
  }
  const a = paper('a', false), b = finalEligible(paper('b')), c = paper('c', false);
  const old = await weekly('first-cycle', '01', [a, b]);
  await app.query.captureRunAdmissions('desktop', old.runId);
  await weekly('second-cycle', '02', [a, c]);
  const restarted = new ReviewQueryService({ root: app.root, reviewRoot: app.reviewRoot, feedback: app.feedback, rules: { list: async () => [] } });
  const focus = await restarted.weekly({ view:'all', focus:'manual', limit:1, orderAt:'latest' });
  assert.equal(focus.items[0].doi, b.doi);
  assert.equal(focus.offset, 2);
  assert.equal(focus.total, 3);
  assert.equal((await restarted.weekly()).total, 2);
  assert.deepEqual(await restarted.pendingSummary({includeLiterature:true}), {normal:2,manual:1,literature:2,rules:0});
  await fs.rm(app.query.pipeline(old), { recursive: true, force: true });
  const late = await restarted.resolvePaper(focus.runId, focus.focusPaperId);
  assert.equal(late.doi, b.doi);
  const saved = await app.feedback.submit({ kind:'manual_grade', paper:late, expectedRevision:null, requestId:'late-decision', manualGrade:'A' });
  assert.equal((await restarted.pendingSummary()).manual, 0);
  await app.feedback.submit({ kind:'manual_grade_undo', paper:late, expectedRevision:saved.decisionRevision, requestId:'late-clear' });
  assert.equal((await restarted.pendingSummary()).manual, 1);
  const other = await fixture(t);
  assert.equal((await other.query.pendingSummary()).manual, 0);
});

test('verified Stage2 delivery remains available after a failed export', async t => {
  const app = await fixture(t);
  const admitted = paper('report-failed', false);
  const run = await app.run('report-failed', '2026-10-01T05:00:00Z', [admitted], { weekly: true });
  await app.write(path.join(app.query.runRoot, run.runId, 'run_group.json'), { ...run, status: 'failed' });
  const pipeline = app.query.pipeline(run);
  await app.write(path.join(pipeline, 'desktop_daily_review_source.json'), { triaged: [admitted] });
  await app.write(path.join(pipeline, 'zotero_writeback_summary.json'), {
    rating_sync_run_id: run.runId, writeback_items: [{ ...admitted, itemKey: 'DELIVER1' }],
  });
  await app.query.captureRunAdmissions('desktop', run.runId);
  assert.equal((await app.query.weekly()).total, 0);
  assert.equal((await app.query.weekly({ view: 'all' })).items[0].doi, admitted.doi);
  await app.write(getDefaultZoteroLibraryIndexPath(app.root), { records: { retracted: {
    identity: { doi: admitted.doi }, integrity: { currentStatus: 'retraction' },
  } } });
  assert.equal((await app.query.weekly({ view: 'all' })).total, 0);
});

test('current artifact and shared cache enrich historical Manual metadata without writing history', async (t) => {
  const app=await fixture(t);
  const old={...paper('display-history'),rule_grade:'D',llm_review_grade:'B',grade:'D',final_grade:'D',semantic_stage_status:'completed'};
  await finalizePendingPaperReview({reviewRoot:app.reviewRoot,items:[old]});
  const history=await fs.readFile(pendingPaperReviewPath(app.reviewRoot),'utf8');
  const current={...old,source_platform:'rss',journal:'Latest Results',publicationTitle:'Current Artifact Journal',publication_date:'2026-10-04'};
  const ordinary={...paper('display-feedback',false),source_platform:'rss',journal:'AAAS: Science Advances: Table of Contents',publicationTitle:'Science Advances',translated_title:'普通反馈中文标题'};
  await app.run('display-current','2026-10-04T05:00:00Z',[current,ordinary],{weekly:true,report:{steps:{med_weekly_synthesis:{completed:true}}}});
  const pipeline=path.join(app.query.researchRoot,'pipeline/display-current');
  await app.write(path.join(pipeline,'desktop_daily_review_source.json'),{triaged:[ordinary]});
  await app.write(path.join(pipeline,'zotero_writeback_summary.json'),{writeback_items:[{...ordinary,itemKey:'DISPLAY1'}]});
  await app.write(path.join(app.query.researchRoot,'translation_cache.json'),{[`  ${old.title.toUpperCase()}  `]:{ok:true,zh:'历史人工复核缓存中文标题'}});
  const page=await app.query.weekly();
  const held=page.items.find(i=>i.manualReviewPending),feedback=page.items.find(i=>!i.manualReviewPending);
  assert.equal(held.journal,'Current Artifact Journal');assert.equal(held.translatedTitle,'历史人工复核缓存中文标题');assert.equal(held.source,'RSS');assert.equal(held.year,'2026');
  assert.equal(feedback.journal,'Science Advances');assert.equal(feedback.translatedTitle,'普通反馈中文标题');assert.equal(feedback.source,'RSS');
  assert.equal((await app.query.resolvePaper(page.runId,held.id)).doi,old.doi);
  assert.equal(await fs.readFile(pendingPaperReviewPath(app.reviewRoot),'utf8'),history);
});

test('142 historical unresolved records: current two are active, canonical decisions clear both without rewriting history', async (t) => {
  const app = await fixture(t);
  const historical = Array.from({ length: 142 }, (_, i) => paper(i));
  await finalizePendingPaperReview({ reviewRoot: app.reviewRoot, items: historical });
  const stored = await fs.readFile(pendingPaperReviewPath(app.reviewRoot), 'utf8');
  await app.run('held-current', '2026-10-01T05:00:00Z', historical.slice(0, 2).map(finalEligible));
  const page = await app.query.weekly();
  assert.equal(page.runId, 'held-current');
  assert.equal(page.items.length, 2);
  assert.ok(page.items.every((item) => item.manualReviewPending && item.pendingReview));
  assert.equal((await app.query.pendingSummary()).manual, 2);
  for (const item of page.items) {
    const resolved = await app.query.resolvePaper(page.runId, item.id);
    await app.feedback.submit({ kind: 'manual_grade', expectedRevision: null, paper: resolved, manualGrade: 'D', requestId: item.id });
    assert.equal((await app.query.resolvePaper(page.runId, item.id)).doi, resolved.doi);
  }
  assert.equal((await app.query.pendingSummary()).manual, 0);
  const retained=await app.query.weekly();
  assert.equal(retained.total,2);
  assert.ok(retained.items.every(item=>item.reviewScopeBucket==='manual'&&!item.reviewPending&&item.manualGrade==='D'));
  assert.equal(await fs.readFile(pendingPaperReviewPath(app.reviewRoot), 'utf8'), stored);
  assert.equal((await readPendingPaperReview(app.reviewRoot)).records.length, 142);
});

test('current artifacts admit re-seen identities once and release consensus, double D, absent and invalid items', async (t) => {
  const app = await fixture(t);
  const historical = Array.from({ length: 5 }, (_, i) => paper(i));
  await finalizePendingPaperReview({ reviewRoot: app.reviewRoot, items: historical });
  const items = [finalEligible(historical[0]), finalEligible(historical[0]), { ...historical[1], rule_grade: '', grade: 'B', original_grade: 'C', llm_review_grade: 'B', needs_human_review: false }, { ...historical[2], rule_grade: '', grade: 'D', original_grade: 'C', llm_review_grade: 'D' }, { ...historical[3], needs_human_review: false, manual_review_state: 'manual_abc' }, { title: 'No reliable identifier', grade: 'C', needs_human_review: true }];
  await app.run('current', '2026-10-01T05:00:00Z', items);
  const page = await app.query.weekly();
  assert.equal(page.items.length, 2);
  assert.equal(page.items[0].doi, historical[0].doi);
  assert.equal((await app.query.pendingSummary()).manual, 2);
  await app.run('empty-current', '2026-10-02T05:00:00Z', []);
  assert.equal((await app.query.pendingSummary()).manual, 0);
  await assert.rejects(app.query.resolvePaper(page.runId, page.items[0].id), /WEEKLY_CHANGED_RELOAD/);
  assert.equal((await readPendingPaperReview(app.reviewRoot)).records.length, 5);
});

test('shared current-scope lifecycle retains 13 completed Manual items and Feedback until artifact rollover', async (t) => {
  const app=await fixture(t);
  const holds=Array.from({length:13},(_,index)=>({...paper(900+index),rule_grade:'D',llm_review_grade:'B',grade:'D',final_grade:'D',semantic_stage_status:'completed'}));
  await finalizePendingPaperReview({reviewRoot:app.reviewRoot,items:holds});
  const ordinary=paper(999,false);
  const writeWeekly=async(id,at,items,admitted)=>{
    const run=await app.run(id,at,items,{weekly:true,report:{steps:{med_weekly_synthesis:{completed:true}}}});
    await app.write(path.join(app.query.pipeline(run),'desktop_daily_review_source.json'),{triaged:admitted});
    await app.write(path.join(app.query.pipeline(run),'zotero_writeback_summary.json'),{writeback_items:admitted.map((item,index)=>({...item,itemKey:`FIXTURE${index}`}))});
  };
  await writeWeekly('lifecycle-first','2026-10-01T05:00:00Z',[ordinary,...holds],[ordinary]);
  const original=await app.query.weekly({limit:200}),manual=original.items.filter(item=>item.reviewScopeBucket==='manual');
  const pendingBefore=await fs.readFile(pendingPaperReviewPath(app.reviewRoot),'utf8');
  assert.equal(manual.length,13);assert.equal((await app.query.pendingSummary()).manual,13);
  await app.feedback.submit({kind:'manual_grade',paper:ordinary,manualGrade:'D',expectedRevision:null,requestId:'lifecycle-feedback'});
  for(const [index,item] of manual.entries()) {
    const manualGrade=['A','B','C','D'][index%4];
    await app.feedback.submit({kind:'manual_grade',paper:await app.query.resolvePaper(original.runId,item.id),manualGrade,expectedRevision:null,requestId:`lifecycle-${index}`});
    const page=await app.query.weekly({limit:200}),visible=page.items.filter(entry=>entry.reviewScopeBucket==='manual');
    assert.equal(visible.length,13);assert.equal(visible.filter(entry=>entry.reviewPending).length,12-index);
    assert.deepEqual(visible.map(entry=>entry.id),manual.map(entry=>entry.id));
    assert.equal(visible[index].manualGrade,manualGrade);
    assert.equal(page.items.find(entry=>entry.doi===ordinary.doi).manualGrade,'D');
    assert.equal((await app.query.status()).needsReview,12-index);
    assert.equal(isManualReviewReachable(holds[index],{current:await app.feedback.current()}),false);
    const next={...holds[index],manual_confirmed_grade:manualGrade};
    assert.equal(getWeeklyReviewEvidence(next).reviewBucket,manualGrade==='D'?'excluded':'feedback');
    assert.equal(buildFinalExportPayload({allAbcItems:[],manualCandidates:[holds[index]],reviewContext:{current:await app.feedback.current()}}).triaged.length,0);
  }
  assert.equal((await app.query.pendingSummary()).manual,0);
  assert.equal((await app.query.pendingSummary()).normal,0);
  assert.equal(await fs.readFile(pendingPaperReviewPath(app.reviewRoot),'utf8'),pendingBefore);
  const fresh=paper(1000),again={...holds[0]},normalNext=paper(1001,false);
  await writeWeekly('lifecycle-next','2026-10-02T05:00:00Z',[fresh,again,normalNext],[normalNext]);
  const nextPage=await app.query.weekly({limit:200});
  assert.equal(nextPage.items.filter(item=>item.reviewScopeBucket==='manual').length,2);
  assert.equal((await app.query.pendingSummary()).manual,1);
  assert.equal(nextPage.items.find(item=>item.doi===again.doi).manualGrade,'A');
  assert.ok(!nextPage.items.some(item=>item.doi===holds[1].doi||item.doi===ordinary.doi));
  await assert.rejects(app.query.resolvePaper(original.runId,manual[0].id),/WEEKLY_CHANGED_RELOAD/);
});

test('newer Weekly evidence outranks older held artifacts; Radar does not produce a manual review batch', async (t) => {
  const app = await fixture(t);
  await app.run('older-held', '2026-09-30T05:00:00Z', [paper(0)]);
  const weeklyRun = await app.run('weekly-newer', '2026-10-01T05:00:00Z', null, { weekly: true });
  app.query.latestWeeklyData = async () => ({ run: weeklyRun, report: {}, items: [paper(1), { ...paper(1) }] });
  await app.run('radar-newest', '2026-10-02T05:00:00Z', [paper(2)], { profile: 'radar' });
  const data = await app.query.reviewData();
  assert.equal(data.reviewScope.run.runId, 'weekly-newer');
  assert.equal(data.reviewScope.type, 'weekly');
  assert.equal((await app.query.pendingSummary()).manual, 1);
  const initial = await app.query.weekly({limit:200});
  assert.equal(initial.items.filter((item) => item.manualReviewPending).length, 1);
  await app.feedback.submit({ kind: 'manual_grade', paper: paper(1), expectedRevision: null, manualGrade: 'B', requestId: 'weekly-b' });
  const decided = await app.query.weekly();
  assert.equal(decided.items[0].id, initial.items[0].id); // Ordinary Feedback identity remains stable.
  assert.equal((await app.query.pendingSummary()).manual, 0);
});

test('a historical auto D record can be re-seen with current pending evidence', async (t) => {
  const app = await fixture(t);
  const old = { ...paper(0), grade: 'D', rule_grade: 'D', llm_review_grade: 'D', needs_human_review:false };
  await finalizePendingPaperReview({ reviewRoot: app.reviewRoot, items: [old] });
  assert.equal((await readPendingPaperReview(app.reviewRoot)).records[0].status, 'auto_d');
  await app.run('re-seen', '2026-10-01T05:00:00Z', [{ ...paper(0), manual_review_state: 'pending' }]);
  assert.equal((await app.query.pendingSummary()).manual, 1);
  assert.equal((await readPendingPaperReview(app.reviewRoot)).records[0].status, 'auto_d');
});

test('reused pipeline must not assign stale or skipped Stage1 artifacts to another run', async (t) => {
  for (const report of [{ run_id: 'older' }, { skipped: true }, { run_id: '', started_at: '2026-09-30T05:00:00Z' }]) {
    const app = await fixture(t);
    await app.run('older', '2026-09-30T05:00:00Z', [paper(0)], { pipeline: 'same-day' });
    await app.run('newer', '2026-10-01T05:00:00Z', [paper(0)], { pipeline: 'same-day', report });
    assert.equal(await app.query.currentReviewScope(null), null);
    assert.equal((await app.query.pendingSummary()).manual, 0);
  }
});

test('completed export and Control Center share qualified held Manual identities and canonical decisions', async (t) => {
  const app = await fixture(t);
  const holds = Array.from({ length: 62 }, (_, i) => paper(i));
  await finalizePendingPaperReview({ reviewRoot: app.reviewRoot, items: holds });
  holds.forEach((item,index)=>{ if(index<2)Object.assign(item,{rule_grade:'D',llm_review_grade:index?'B':'A',grade:'D',final_grade:'D'});else item.pre_llm_zotero_existing_duplicate=true; });
  const pendingBefore = await fs.readFile(pendingPaperReviewPath(app.reviewRoot), 'utf8');
  const final = Array.from({ length: 49 }, (_, i) => paper(100 + i, i < 2));
  const run = await app.run('completed', '2026-10-01T05:00:00Z', [...holds, ...final], { weekly: true, report: { steps: { med_weekly_synthesis: { completed: true } } } });
  const pipeline = app.query.pipeline(run);
  const writeback = { writeback_items: final.map((item, i) => ({ ...item, itemKey: `KEY${i}` })) };
  await app.write(path.join(pipeline, 'desktop_daily_review_source.json'), { triaged: final });
  await app.write(path.join(pipeline, 'zotero_writeback_summary.json'), writeback);
  const exportedSource = buildStage4StandaloneExportSource({ desktopSource: { triaged: final }, writebackSummary: writeback });
  const finalPayload = buildFinalExportPayload({ allAbcItems: exportedSource.allAbcItems, writebackSummary: writeback, manualCandidates: holds });
  const manual = finalPayload.triaged.filter(item => getWeeklyReviewEvidence(item).needsReview);
  const expected = manual.map(feedbackIdentity);
  assert.deepEqual((await app.query.reviewData()).scopeItems.filter(item => getWeeklyReviewEvidence(item).needsReview).map(feedbackIdentity), expected);
  const sourcePath = path.join(pipeline, 'workbook_source.json');
  await app.write(sourcePath, finalPayload);
  const exported = await exportAllResearchOsXlsxWithNodeFallback({ sourcePath, reviewRootDir: app.reviewRoot, reviewWeekDir: app.reviewRoot, reviewDayDir: app.reviewRoot, dateStr: '2026-10-01', weekLabel: '26.10', dayLabel: '10.01' });
  const rows = readXlsxSheets(exported.outputs.every_other_day_report).get('需人工复核').slice(1);
  // Workbook titles map back to the same stable identities; count alone is insufficient.
  assert.deepEqual(rows.map(row => feedbackIdentity(finalPayload.triaged.find(item => item.title === row[0]))), expected);
  assert.equal((await app.query.pendingSummary()).manual, 4);
  assert.equal((await app.query.status()).needsReview, 4);
  const initial = await app.query.weekly({limit:200});
  assert.deepEqual(initial.items.filter(item => item.manualReviewPending).map(item => item.doi), manual.map(item => item.doi));
  for (const [index, item] of initial.items.filter(item => item.manualReviewPending).entries()) {
    await app.feedback.submit({ kind: 'manual_grade', expectedRevision: null, paper: await app.query.resolvePaper(initial.runId, item.id), manualGrade: 'B', requestId: item.id });
    assert.equal((await app.query.pendingSummary()).manual, 3 - index);
    assert.equal((await app.query.status()).needsReview, 3 - index);
    assert.equal((await app.query.weekly({limit:200})).items.filter(item => item.manualReviewPending).length, 3 - index);
    assert.equal((await app.query.resolvePaper(initial.runId, item.id)).doi, item.doi);
  }
  const retained=await app.query.weekly({limit:200});
  assert.equal(retained.items.length,51);
  assert.equal(retained.items.filter(item=>item.reviewScopeBucket==='feedback').length,47);
  assert.equal(retained.items.filter(item=>item.reviewScopeBucket==='manual').length,4);
  assert.equal(await fs.readFile(pendingPaperReviewPath(app.reviewRoot), 'utf8'), pendingBefore);
});

test('unfinished workflow admits current decidable holds independently of automatic eligibility without rewriting history', async (t) => {
  const app = await fixture(t);
  const historical = Array.from({ length: 142 }, (_, i) => paper(i));
  await finalizePendingPaperReview({ reviewRoot: app.reviewRoot, items: historical });
  const items = [
    ...historical.slice(0, 60),
    ...historical.slice(60, 62).map(finalEligible),
    { ...paper(200), grade: 'D', final_grade: 'D' },
    { ...paper(201), llm_review_grade: 'D' },
    { ...paper(202), pre_llm_zotero_existing_duplicate: true, pre_llm_skip_writeback: true },
    { ...paper(203), review_consensus_required: true },
    { title: 'Missing feedback identity', grade: 'C', rule_grade: 'C', llm_review_grade: 'C', needs_human_review: true },
  ];
  const inputBefore = JSON.stringify(items);
  const run = await app.run('unfinished', '2026-10-01T05:00:00Z', items);
  const pipeline = app.query.pipeline(run);
  const pendingBefore = await fs.readFile(pendingPaperReviewPath(app.reviewRoot), 'utf8');
  const artifactBefore = await fs.readFile(path.join(pipeline, 'triaged_items.json'), 'utf8');
  const expected = [...historical.slice(0,62),items[62],items[65]].map(item => item.doi);
  const data = await app.query.reviewData();
  assert.equal(data.reviewScope.type, 'prospective_stage4');
  assert.deepEqual(data.scopeItems.map(item => item.doi), expected);
  assert.deepEqual((await app.query.weekly({limit:200})).items.map(item => item.doi), expected);
  assert.equal((await app.query.pendingSummary()).manual, 64);
  assert.equal((await app.query.status()).needsReview, 64);
  const prospective = buildProspectiveStage4ExportSource(items);
  assert.deepEqual(prospective.filter(item => item.doi).map(item => item.doi), expected);
  assert.equal(JSON.stringify(items), inputBefore);
  assert.equal(await fs.readFile(pendingPaperReviewPath(app.reviewRoot), 'utf8'), pendingBefore);
  assert.equal(await fs.readFile(path.join(pipeline, 'triaged_items.json'), 'utf8'), artifactBefore);
  assert.equal((await readPendingPaperReview(app.reviewRoot)).records.length, 142);
  assert.deepEqual((await fs.readdir(pipeline)).sort(), ['run_report.json', 'triaged_items.json']);
});

test('completed Stage4 requires normal writeback evidence while current held Manual stays reachable', async (t) => {
  const app = await fixture(t);
  const run = await app.run('stage4', '2026-10-01T05:00:00Z', [paper(0)], { report: { steps: { stage4_export_audit: { stage4_export_status: 'success' } } } });
  const pipeline = app.query.pipeline(run);
  const finalD = { ...paper(2,false), llm_review_grade: 'D', final_grade: 'D' };
  await app.write(path.join(pipeline, 'desktop_daily_review_source.json'), { triaged: [paper(1), finalD] });
  await app.write(path.join(pipeline, 'zotero_writeback_summary.json'), { writeback_items: [{ ...paper(1), itemKey: 'KEY1' }, { ...finalD, itemKey: 'KEY2' }] });
  const page = await app.query.weekly();
  assert.deepEqual(page.items.map(item => item.doi), [paper(1).doi,paper(0).doi]);
  assert.equal(page.items[0].zotero, 'admitted');
  assert.equal((await app.query.pendingSummary()).manual, 2);
  await app.write(path.join(pipeline, 'zotero_writeback_summary.json'), { writeback_items: [] });
  assert.equal((await app.query.pendingSummary()).manual, 1);
  assert.equal((await app.query.weekly()).total, 1);
});

test('historical 7/20 projection mismatch shares identities, preserves rescue and canonical history after reload', async (t) => {
  const app=await fixture(t);
  const normal=Array.from({length:20},(_,i)=>({...paper(300+i,false),rule_grade:i<13?'D':'C',...(i<13?{manual_confirmed_grade:'C'}:{}),final_grade:'C','推荐等级':i<13?'D无关':'C领域相关'}));
  const manual={...paper(400),final_grade:'C'};
  const excluded={...paper(401),rule_grade:'D',llm_review_grade:'D',grade:'D',final_grade:'D',needs_human_review:false};
  const holds=['A','B'].map((g,i)=>({...paper(500+i),rule_grade:'D',llm_review_grade:g,grade:'D',final_grade:'D',pre_llm_skip_writeback:true}));
  await finalizePendingPaperReview({reviewRoot:app.reviewRoot,items:holds});
  const pendingBefore=await fs.readFile(pendingPaperReviewPath(app.reviewRoot),'utf8');
  const source=[...normal,manual,excluded];
  assert.equal(normal.filter(i=>i['推荐等级']!=='D无关').length,7); // Legacy XLSX veto.
  assert.equal(normal.filter(i=>['A','B','C'].includes(i.final_grade)).length,20); // Legacy UI.
  const run=await app.run('parity','2026-10-01T05:00:00Z',[...source,...holds],{weekly:true,report:{steps:{med_weekly_synthesis:{completed:true}}}});
  const pipeline=app.query.pipeline(run);
  const writeback={writeback_items:source.map((i,n)=>({...i,itemKey:`PARITY${n}`}))};
  await app.write(path.join(pipeline,'desktop_daily_review_source.json'),{triaged:source});
  await app.write(path.join(pipeline,'zotero_writeback_summary.json'),writeback);
  const filtered=buildStage4StandaloneExportSource({desktopSource:{triaged:source},writebackSummary:writeback});
  const payload=buildFinalExportPayload({allAbcItems:filtered.allAbcItems,writebackSummary:writeback,manualCandidates:holds});
  const membership=buildFinalReviewMembership(payload.triaged);
  const identitySet=items=>items.map(i=>feedbackIdentity(i).filter(key=>!key.startsWith('review:')).sort().join('|')).sort();
  const before=await app.query.weekly();
  assert.deepEqual(identitySet(before.items.filter(i=>i.reviewBucket==='feedback')),identitySet(membership.feedback));
  assert.deepEqual(identitySet(before.items.filter(i=>i.reviewBucket==='manual')),identitySet(membership.manual));
  assert.deepEqual(identitySet(membership.feedback),identitySet(normal));
  assert.deepEqual(identitySet(membership.manual),identitySet([manual,...holds]));
  assert.ok(before.items.every(i=>i.doi!==excluded.doi));
  assert.ok(before.items.filter(i=>holds.some(h=>h.doi===i.doi)).every(i=>i.pendingReview&&i.zotero==='not_written'));
  const sourcePath=path.join(pipeline,'workbook_source.json');
  await app.write(sourcePath,payload);
  const exported=await exportAllResearchOsXlsxWithNodeFallback({sourcePath,reviewRootDir:app.reviewRoot,reviewWeekDir:app.reviewRoot,reviewDayDir:app.reviewRoot,dateStr:'2026-10-01',weekLabel:'26.10',dayLabel:'10.01'});
  const sheets=readXlsxSheets(exported.outputs.every_other_day_report);
  for(const[sheet,bucket]of [['每日反馈','feedback'],['需人工复核','manual']]) {
    const projected=sheets.get(sheet).slice(1).filter(row=>row.some(Boolean)).map(row=>payload.triaged.find(i=>i.title===row[0]));
    assert.ok(projected.every(Boolean));
    assert.deepEqual(identitySet(projected),identitySet(membership[bucket]));
  }
  const assessed = before.items.filter(i=>i.reviewBucket==='feedback' && !i.manualGrade).slice(0,2);
  const originallyUnrated = before.items.filter(i=>i.reviewBucket==='feedback' && !i.manualGrade).length;
  for(const entry of assessed) {
    await app.feedback.submit({kind:'manual_grade',paper:await app.query.resolvePaper(before.runId,entry.id),manualGrade:'B',expectedRevision:null,requestId:entry.id});
    assert.equal((await app.query.resolvePaper(before.runId,entry.id)).doi,entry.doi); // Session revision.
  }
  const state=await app.feedback.current();
  assert.equal(state.length,2);
  assert.equal((await app.query.pendingSummary()).normal,membership.feedback.length-2);
  const reloaded = (await app.query.weekly()).items;
  assert.equal(reloaded.filter(i=>i.reviewBucket==='feedback'&&!i.manualGrade).length,originallyUnrated-2);
  assert.ok(assessed.every(entry => reloaded.some(item => item.doi === entry.doi && item.manualGrade === 'B')));
  assert.equal((await app.query.pendingSummary()).manual,3);
  assert.equal(await fs.readFile(pendingPaperReviewPath(app.reviewRoot),'utf8'),pendingBefore);
});

test('formal Stage4 source preparation carries current held Manual into the same Workbook and service projection', async (t) => {
  const app=await fixture(t);
  const items=['A','B'].map((g,i)=>({...paper(700+i),rule_grade:'D',llm_review_grade:g,grade:'D',final_grade:'D'}));
  await finalizePendingPaperReview({reviewRoot:app.reviewRoot,items});
  const run=await app.run('prepared','2026-10-01T05:00:00Z',items,{weekly:true,report:{steps:{llm_grade_review:{ok:true,skipped:false,failed_batch_count:0},med_weekly_synthesis:{completed:true}},counts:{},failures:[]}});
  const pipeline=app.query.pipeline(run), sourcePath=path.join(pipeline,'desktop_daily_review_source.json');
  const paths={pipelineDir:pipeline,reviewRoot:app.reviewRoot,reviewDayDir:app.reviewRoot,sourcePath,runReportPath:path.join(pipeline,'run_report.json'),writebackReadyPath:path.join(pipeline,'writeback_ready_items.json'),backfillPath:path.join(pipeline,'abc_translation_backfill.json'),writebackSummaryPath:path.join(pipeline,'zotero_writeback_summary.json'),preferenceAuditPath:path.join(pipeline,'preference_learning_audit.json')};
  await app.write(paths.writebackReadyPath,[]);await app.write(paths.backfillPath,{updated_items:[]});await app.write(paths.writebackSummaryPath,{writeback_items:[]});await app.write(sourcePath,{triaged:[]});
  const pendingBefore=await fs.readFile(pendingPaperReviewPath(app.reviewRoot),'utf8');
  const artifactBefore=await fs.readFile(path.join(pipeline,'triaged_items.json'),'utf8');
  const prepared=await prepareStage4ExportSource({dateStr:'2026-10-01',paths,runtime:{translationCachePath:path.join(pipeline,'translation_cache.json')}});
  assert.deepEqual(prepared.finalPayload.triaged.map(i=>i.doi),items.map(i=>i.doi));
  const exported=await exportAllResearchOsXlsxWithNodeFallback({sourcePath,reviewRootDir:app.reviewRoot,reviewWeekDir:app.reviewRoot,reviewDayDir:app.reviewRoot,dateStr:'2026-10-01',weekLabel:'26.10',dayLabel:'10.01'});
  const rows=readXlsxSheets(exported.outputs.every_other_day_report).get('需人工复核').slice(1);
  assert.deepEqual(rows.map(row=>items.find(i=>i.title===row[0]).doi),(await app.query.weekly()).items.filter(i=>i.manualReviewPending).map(i=>i.doi));
  assert.equal(await fs.readFile(pendingPaperReviewPath(app.reviewRoot),'utf8'),pendingBefore);
  assert.equal(await fs.readFile(path.join(pipeline,'triaged_items.json'),'utf8'),artifactBefore);
});

test('completed and unfinished whole semantic failures never expose mass Manual', async (t) => {
  for(const completed of [true,false]) {
    const app=await fixture(t), items=Array.from({length:120},(_,i)=>paper(800+i));
    const run=await app.run('failed','2026-10-01T05:00:00Z',items,{weekly:completed,report:{steps:{semantic_grading:{ok:false,skipped:false,failed_batch_count:1},med_weekly_synthesis:{completed}}}});
    const pipeline=app.query.pipeline(run);
    await app.write(path.join(pipeline,'desktop_daily_review_source.json'),{triaged:items});
    await app.write(path.join(pipeline,'zotero_writeback_summary.json'),{writeback_items:items.map((i,n)=>({...i,itemKey:`FAILED${n}`}))});
    assert.equal((await app.query.weekly()).total,0);
    assert.equal((await app.query.pendingSummary()).manual,0);
  }
});

test('identifiable untitled Manual saves by stable identity and replays without inventing a title', async (t) => {
  const app=await fixture(t);
  const item={title:'',url:'https://example.org/untitled-paper',rule_grade:'D',grade:'D',final_grade:'D',semantic_stage_status:'completed'};
  await finalizePendingPaperReview({reviewRoot:app.reviewRoot,items:[item]});
  await app.run('untitled','2026-10-01T05:00:00Z',[item]);
  const page=await app.query.weekly();assert.equal(page.total,1);assert.equal(page.items[0].manualReviewPending,true);
  assert.equal(page.items[0].title,'');assert.equal(page.items[0].url,item.url);
  const resolved=await app.query.resolvePaper(page.runId,page.items[0].id);
  assert.deepEqual(feedbackIdentity(resolved),feedbackIdentity(item));
  await app.feedback.submit({kind:'manual_grade',paper:resolved,manualGrade:'B',expectedRevision:null,requestId:page.items[0].id});
  const replay=await preparePendingPaperReview({reviewRoot:app.reviewRoot,candidates:[]});
  assert.equal(replay.injectedCount,1);attachPendingPaperReview(replay.input,replay);
  await finalizePendingPaperReview({reviewRoot:app.reviewRoot,items:replay.input});
  assert.equal(replay.input[0].manual_confirmed_grade,'B');assert.equal(replay.input[0].url,item.url);assert.equal(replay.input[0].title,'');
});

test('direct grading uses one stable paged scope and keeps run artifacts unchanged', async (t) => {
  const app = await fixture(t);
  const normal = Array.from({ length: 259 }, (_, index) => paper(index, false));
  const held = Array.from({ length: 41 }, (_, index) => paper(`held-${index}`));
  const run = { runId: 'rating-page', pipelineMode: 'desktop', status: 'completed' };
  app.query.latestWeeklyData = async () => ({ run, items: [...normal, normal[0]] });
  app.query.currentReviewScope = async () => ({ run, items: held });
  const original = JSON.stringify({ normal, held });
  const first = await app.query.weekly({ view: 'all', offset: 0, limit: 25 });
  assert.equal(first.total, 300);
  assert.equal(first.items.length, 25);
  assert.equal(first.items[0].automaticGrade, 'C');
  const edge = await app.query.weekly({ view: 'all', offset: 250, limit: 25 });
  assert.deepEqual(edge.items.map(item => item.manualReviewPending), [...Array(9).fill(false), ...Array(16).fill(true)]);
  const heldEntry = edge.items[9];
  const heldPaper = await app.query.resolvePaper(first.runId, heldEntry.id);
  const decision = await app.feedback.submit({ kind:'manual_grade', paper:heldPaper, expectedRevision:null, requestId:'direct-held', manualGrade:'A' });
  assert.equal(decision.manualReviewPending, false);
  assert.equal(decision.effectiveGrade, 'A');
  assert.equal((await app.query.weekly({ view:'pending' })).total, 40);
  const rated = await app.query.weekly({ view:'rated' });
  assert.equal(rated.total, 1);
  assert.equal(rated.items[0].id, heldEntry.id);
  assert.equal(rated.items[0].automaticGrade, '');
  assert.equal(rated.items[0].zotero, 'not_written');
  assert.equal((await app.query.status()).needsReview, 40);
  const rollback = await app.feedback.submit({ kind:'manual_grade_undo', paper:heldPaper, expectedRevision:decision.decisionRevision, requestId:'undo-held' });
  assert.equal(rollback.manualReviewPending, true);
  assert.equal(rollback.effectiveGrade, null);
  assert.equal((await app.query.weekly({ view:'pending' })).total, 41);
  const ordinaryPaper = await app.query.resolvePaper(first.runId, first.items[0].id);
  await app.feedback.submit({ kind:'manual_grade', paper:ordinaryPaper, expectedRevision:null, requestId:'direct-legacy', manualGrade:'A' });
  const legacy = (await app.query.weekly({ view:'rated' })).items[0];
  assert.equal(legacy.automaticGrade, 'C');
  assert.equal(legacy.effectiveGrade, 'A');
  assert.equal(JSON.stringify({ normal, held }), original);
});
