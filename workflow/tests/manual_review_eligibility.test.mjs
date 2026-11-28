import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyReviewToItems } from '../tools/stage1/llm_grade_reviewer.mjs';
import { isManualReviewEligible } from '../tools/stage1/semantic_grade_synthesis.mjs';
import { finalizePendingPaperReview, readPendingPaperReview, pendingPaperReviewPath } from '../tools/lib/pending_paper_review.mjs';
import { isWritebackEligibleItem } from '../tools/lib/pipeline_stage_support.mjs';
import { isActiveManualReview } from '../tools/lib/control_review_query_service.mjs';
import { buildFinalReviewMembership } from '../tools/stage4/finalize_exports_support.mjs';
import { getWeeklyReviewEvidence } from '../tools/stage4/spreadsheet_adapter.mjs';

async function fixture(t) {
  const base = fileURLToPath(new URL('../../tests/runs/pending-paper-eligibility/', import.meta.url));
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'eligibility-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}
function reviewed(rule, semantic, index, { requested = false, confidence = 'high', failed = false } = {}) {
  const item = { title: `Synthetic grade transition study ${index}`, doi: `10.1234/transition-${index}`, grade: rule };
  applyReviewToItems([{ id: 'fixture', rule_grade: rule, _item: item }], semantic ? [{ id: 'fixture', llm_review_grade: semantic, confidence, reason: 'Synthetic evidence', needs_human_review: requested }] : [], { failedReviewItemIds: new Set(failed ? ['fixture'] : []) });
  return item;
}

test('grade owner transition contract survives pending persistence and writeback preparation', async (t) => {
  const root = await fixture(t);
  const transitions = ['A','B','C','D'].flatMap(rule => ['A','B','C','D'].map(semantic =>
    [rule, semantic, semantic === 'D' ? 'D' : rule, semantic !== 'D' && semantic !== rule]));
  transitions.push(['B','','B',true], ['B','','B',false,{failed:true}],
    ['B','B','B',false,{requested:true}], ['B','A','B',true,{confidence:'low'}], ['D','D','D',false,{requested:true}]);
  for (const [index, [rule, semantic, final, manual, options]] of transitions.entries()) {
    const item = reviewed(rule, semantic, index, options);
    assert.equal(item.final_grade, final, `${rule}->${semantic}: final`);
    assert.equal(isManualReviewEligible(item), manual, `${rule}->${semantic}: eligibility`);
    await finalizePendingPaperReview({ reviewRoot: root, items: [item] });
    assert.equal(item.final_grade, final);
    assert.equal(item.needs_human_review, manual);
    assert.equal(isActiveManualReview(item), manual);
    assert.equal(getWeeklyReviewEvidence(item).needsReview, manual);
    assert.equal(isWritebackEligibleItem(item), final !== 'D' && !manual && !options?.failed);
  }
  const retry = reviewed('B', 'A', 'retry');
  applyReviewToItems([{id:'retry',rule_grade:'B',_item:retry}], [], {failedReviewItemIds:new Set(['retry'])});
  assert.equal(retry.grade, 'B');
  assert.equal(retry.final_grade, 'B');
  assert.equal(isManualReviewEligible(retry), false);
});

test('explicit upstream review overrides automatic adoption; legacy evidence alone does not', async (t) => {
  const root = await fixture(t);
  for (const [index, flag] of [{ review_required:true }, { reviewRequired:true }, { semantic_review:{review_required:true} }].entries()) {
    const item = { title: `Explicit same-grade review study ${index}`, doi:`10.1234/explicit-${index}`, rule_grade:'C', llm_review_grade:'C', grade:'C', final_grade:'C', ...flag };
    await finalizePendingPaperReview({ reviewRoot:root, items:[item] });
    assert.equal(isActiveManualReview(item), true);
    assert.equal(isWritebackEligibleItem(item), false);
  }
  for (const flag of [{semantic_mismatch:true}, {semantic_rescue:true}]) {
    const item = { rule_grade:'B', llm_review_grade:'B', grade:'B', final_grade:'B', ...flag };
    assert.equal(isManualReviewEligible(item), false);
    assert.equal(getWeeklyReviewEvidence(item).needsReview, false);
    assert.equal(getWeeklyReviewEvidence(item).legacyReviewEvidence, true);
  }
});

test('old queue-inferred holds recover upstream policy without deleting historical records', async (t) => {
  const root = await fixture(t);
  const original = reviewed('C','B',0);
  await finalizePendingPaperReview({reviewRoot:root,items:[original]});
  const history = await fs.readFile(pendingPaperReviewPath(root),'utf8');
  const automatic = { ...reviewed('B','B',0), pending_review_id:original.pending_review_id, pending_review_state:'pending', manual_review_state:'pending', review_consensus_required:true, needs_human_review:true, pre_llm_skip_writeback:true };
  assert.equal(isManualReviewEligible(automatic), false);
  assert.equal(isActiveManualReview(automatic), false);
  await finalizePendingPaperReview({reviewRoot:root,items:[automatic]});
  assert.equal(automatic.final_grade,'B');
  assert.equal(isWritebackEligibleItem(automatic),true);
  assert.equal(await fs.readFile(pendingPaperReviewPath(root),'utf8'),history);
  assert.equal((await readPendingPaperReview(root)).records.length,1);
  const risky = { ...reviewed('C','A',1), manual_review_state:'pending', review_consensus_required:true };
  assert.equal(isActiveManualReview(risky),true);
  delete risky.llm_review; // Older artifacts can retain the grade owner's reason instead.
  assert.equal(isActiveManualReview(risky),true);
  const pendingOnly = { ...reviewed('B','',2), semantic_source:'', semantic_stage_status:undefined, needs_human_review:true, manual_review_state:'pending', review_consensus_required:true };
  assert.equal(isManualReviewEligible(pendingOnly),false);
});

test('old wrong holds reproject to consensus feedback or semantic D while persisted history stays untouched', async t => {
  const root=await fixture(t);
  const old=[{title:'Legacy same-grade',doi:'10.1234/legacy-bb',rule_grade:'B',llm_review_grade:'B',grade:'B',final_grade:'B',needs_human_review:true,manual_review_state:'pending',pre_llm_skip_writeback:true},
    {title:'Legacy exclusion',doi:'10.1234/legacy-cd',rule_grade:'C',llm_review_grade:'D',grade:'C',final_grade:'C',needs_human_review:true,manual_review_state:'pending',pre_llm_skip_writeback:true}];
  const file=pendingPaperReviewPath(root);
  await fs.writeFile(file,JSON.stringify({schemaVersion:1,records:old.map((paper,i)=>({id:`00000000-0000-4000-8000-00000000000${i}`,keys:[`doi:${paper.doi}`],paper,status:'pending'}))}));
  const history=await fs.readFile(file,'utf8'),before=JSON.stringify(old);
  const membership=buildFinalReviewMembership(old);
  assert.deepEqual(membership.feedback,[old[0]]);assert.deepEqual(membership.excluded,[old[1]]);assert.equal(membership.manual.length,0);
  assert.equal(getWeeklyReviewEvidence(old[0]).needsReview,false);assert.equal(getWeeklyReviewEvidence(old[1]).finalGrade,'D');
  assert.equal(isWritebackEligibleItem(old[1]),false);
  assert.equal(JSON.stringify(old),before);assert.equal(await fs.readFile(file,'utf8'),history);
  const {listPendingPaperReview}=await import('../tools/lib/pending_paper_review.mjs');
  assert.equal((await listPendingPaperReview({reviewRoot:root,current:[]})).length,0);
  assert.equal(await fs.readFile(file,'utf8'),history);
  const rerun=structuredClone(old);await finalizePendingPaperReview({reviewRoot:root,items:rerun});
  assert.equal(isWritebackEligibleItem(rerun[0]),true);assert.equal(isWritebackEligibleItem(rerun[1]),false);
  assert.equal(rerun[1].final_grade,'D');assert.equal(rerun[0].needs_human_review,false);
  const saved=JSON.parse(JSON.stringify(rerun));await finalizePendingPaperReview({reviewRoot:root,items:saved});
  assert.deepEqual(saved,rerun);
});
