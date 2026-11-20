import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyLiterature, projectLiteratureClassification } from '../tools/stage1/semantic_grade_synthesis.mjs';
import { buildFinalReviewMembership, buildProspectiveStage4ExportSource } from '../tools/stage4/finalize_exports_support.mjs';
import { reviewGradesWithLlm, applyReviewToItems } from '../tools/stage1/llm_grade_reviewer.mjs';

import { applyClassificationSnapshot } from '../tools/stage1/classification_fingerprint.mjs';

const item = (rule, semantic, extra = {}) => ({rule_grade:rule, semantic_grade:semantic, grade:rule, final_grade:rule, semantic_stage_status:'completed', ...extra});
test('approved classification truth table gives semantic D priority and sends every other disagreement to Manual', () => {
  for (const rule of ['A','B','C','D']) for (const semantic of ['A','B','C','D']) {
    const automatic = semantic === 'D' || rule === semantic;
    const expected = semantic === 'D' ? 'D' : rule;
    const bucket = semantic === 'D' ? 'excluded' : automatic ? 'feedback' : 'manual';
    for (const stale of [{}, {needs_human_review:true,disagreement_type:'stale_conflict'}, {llm_review:{llm_review_grade:semantic,confidence:'high',needs_human_review:true}}]) {
      const result = classifyLiterature(item(rule, semantic, stale));
      assert.equal(result.finalGrade, expected, `${rule}/${semantic}: final`);
      assert.equal(result.reviewBucket, bucket, `${rule}/${semantic}: bucket`);
      assert.equal(result.needsHumanReview, !automatic, `${rule}/${semantic}: manual`);
      assert.ok(result.classificationReason); if (automatic) assert.equal(result.disagreementType, '');
    }
  }
});
test('explicit requests and formal low-confidence conflicts override automatic transitions', () => {
  for (const flag of [{reviewRequired:true},{review_required:true},{semantic_review:{review_required:true}}]) {
    assert.equal(classifyLiterature(item('D','D',flag)).reviewBucket,'manual');
  }
  assert.equal(classifyLiterature(item('B','A',{llm_review:{llm_review_grade:'A',confidence:'low'}})).reviewBucket,'manual');
  assert.equal(classifyLiterature(item('B','B',{llm_review:{llm_review_grade:'B',confidence:'low'}})).reviewBucket,'feedback');
  const requested={grade:'D',review_required:true};
  applyReviewToItems([{id:'explicit',rule_grade:'D',_item:requested}],[{id:'explicit',llm_review_grade:'C',confidence:'high',needs_human_review:false}]);
  assert.equal(requested.final_grade,'D');
  assert.equal(requested.needs_human_review,true);
});
test('isolated missing is manual; failed or unverified stage is blocked, never a mass manual batch', () => {
  for (const rule of ['A','B','C','D']) {
    assert.equal(classifyLiterature(item(rule,'')).classificationReason,'semantic_unavailable');
    assert.equal(classifyLiterature(item(rule,'')).reviewBucket,'manual');
  }
  const failed=Array.from({length:120},()=>item('B','',{semantic_stage_status:'failed',needs_human_review:true}));
  assert.equal(buildFinalReviewMembership(failed).manual.length,0);
  assert.equal(buildFinalReviewMembership(failed).feedback.length,0);
  assert.equal(classifyLiterature(item('B','',{semantic_stage_status:undefined})).reviewBucket,null);
});
test('canonical manual replay wins and legacy queue inference cannot manufacture requests', () => {
  assert.equal(classifyLiterature(item('D','A',{manual_confirmed_grade:'B',manual_review_state:'manual_abc',needs_human_review:true})).finalGrade,'B');
  assert.equal(classifyLiterature(item('C','D',{manual_confirmed_grade:'D',manual_review_state:'manual_d'})).reviewBucket,'excluded');
  const inferred=item('B','B',{review_consensus_required:true,manual_review_state:'pending',needs_human_review:true,llm_review:{llm_review_grade:'B',confidence:'high',needs_human_review:false}});
  assert.equal(classifyLiterature(inferred).reviewBucket,'feedback');
});
test('display labels cannot veto consensus; final boundary and disjoint buckets remain separate', () => {
  const source=[item('B','B',{'推荐等级':'D无关'}),item('D','A',{title:'Synthetic strong rescue A',doi:'10.1234/rescue-a'}),item('D','B',{title:'Synthetic strong rescue B',doi:'10.1234/rescue-b'}),item('D','D')];
  const membership=buildFinalReviewMembership(source);
  assert.equal(membership.feedback.length,1);
  assert.equal(membership.manual.length,2);
  assert.equal(membership.excluded.length,1);
  for (const bucket of ['feedback','manual','excluded']) for (const other of ['feedback','manual','excluded']) {
    if(bucket!==other)assert.ok(membership[bucket].every(i=>!membership[other].includes(i)));
  }
  const held=item('B','B',{pre_llm_skip_writeback:true});
  assert.equal(classifyLiterature(held).reviewBucket,'feedback');
  assert.equal(buildProspectiveStage4ExportSource([held,{...source[1],pre_llm_skip_writeback:true}]).length,1);
});

test('provider stage failure stays retryable; successful stage omission is isolated manual evidence', async () => {
  const runtime={apiKeyConfigured:true,model:'fixture',endpoint:'mock://fixture',max_retries:0,timeout_ms:1000};
  const config={cache_enabled:false,batch_size:5};
  const failed=Array.from({length:5},(_,i)=>({id:`failed-${i}`,title:`Synthetic failure ${i}`,grade:'B',rule_grade:'B'}));
  const failure=await reviewGradesWithLlm({items:failed,runtime,config,llmClient:async()=>{throw new Error('synthetic provider failure');}});
  assert.equal(failure.ok,false);
  assert.equal(failure.blocker,'llm_grade_review_partial_failure');
  assert.equal(failure.items_needing_human_review,0);
  assert.equal(buildProspectiveStage4ExportSource(failed).length,0);
  const isolated=[0,1].map(i=>({id:`single-${i}`,title:`Synthetic isolated ${i}`,grade:'B',rule_grade:'B'}));
  const success=await reviewGradesWithLlm({items:isolated,runtime,config,llmClient:async input=>({items:input.items
    .filter(entry=>entry.id==='single-0')
    .map(entry=>({id:entry.id,llm_review_grade:'B',confidence:'high',needs_human_review:false}))})});
  assert.equal(success.ok,true);
  assert.equal(success.coverage_complete,false);
  assert.equal(success.missing_grade_count,1);
  assert.equal(classifyLiterature(isolated[0]).reviewBucket,'feedback');
  assert.equal(classifyLiterature(isolated[1]).classificationReason,'semantic_unavailable');
});

test('invalid or failed grades cannot become consensus and canonical manual results survive recomputation', () => {
  for (const value of ['', 'bad', 'A-ish', 'unknown']) {
    assert.equal(classifyLiterature(item(value,'B')).reviewBucket, null);
    assert.equal(classifyLiterature(item('B',value)).reviewBucket, 'manual');
  }
  for (const manual of ['A','B','C','D']) {
    const original = item('C','D',{manual_confirmed_grade:manual,manual_review_state:manual==='D'?'manual_d':'manual_abc'});
    const before = JSON.stringify(original);
    const copy = structuredClone(original);
    applyReviewToItems([{id:'human',rule_grade:'C',_item:copy}],[],{failedReviewItemIds:new Set(['human'])});
    assert.equal(copy.final_grade,manual);assert.equal(copy.needs_human_review,false);
    applyClassificationSnapshot(copy,{ruleGrade:'A',llmGrade:'D',finalGrade:'D',needsHumanReview:true});
    assert.equal(copy.final_grade,manual);assert.equal(copy.rule_grade,'C');
    assert.equal(JSON.stringify(original),before);
  }
  assert.equal(classifyLiterature(item('B','D',{semantic_stage_status:'failed'})).reviewBucket,null);
  assert.equal(classifyLiterature(item('B','B',{review_required:true})).reviewBucket,'manual');
});

test('legacy cached flags are recalculated once, idempotently, without erasing duplicate admission guards', () => {
  for (const [rule,semantic,grade,bucket] of [['B','B','B','feedback'],['C','D','D','excluded'],['B','A','B','manual']]) {
    const old=item(rule,semantic,{manual_review_state:'pending',review_consensus_required:true,needs_human_review:true,pre_llm_skip_writeback:true,disagreement_type:'old'});
    const before=JSON.stringify(old), projected=projectLiteratureClassification(old);
    assert.equal(projected.final_grade,grade);assert.equal(classifyLiterature(projected).reviewBucket,bucket);
    assert.deepEqual(projectLiteratureClassification(projected),projected);assert.equal(JSON.stringify(old),before);
    const restored={};applyClassificationSnapshot(restored,{ruleGrade:rule,llmGrade:semantic,finalGrade:rule,needsHumanReview:true,disagreementType:'old'});
    assert.equal(restored.final_grade,grade);assert.equal(classifyLiterature(restored).reviewBucket,bucket);
  }
  const duplicate=projectLiteratureClassification(item('B','B',{manual_review_state:'pending',pre_llm_skip_writeback:true,pre_llm_zotero_existing_duplicate:true}));
  assert.equal(duplicate.pre_llm_skip_writeback,true);
});
