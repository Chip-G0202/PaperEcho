import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFinalExportPayload, buildFinalReviewMembership, buildProspectiveStage4ExportSource } from '../tools/stage4/finalize_exports_support.mjs';
import { isWritebackEligibleItem } from '../tools/lib/pipeline_stage_support.mjs';
import { buildLocalStage4ExportSource } from '../tools/stage4/export_source_step.mjs';
const paper = (rule, semantic, index, extra = {}) => ({ title: `Synthetic review boundary ${index}`, doi: `10.1234/reach-${index}`, rule_grade: rule, llm_review_grade: semantic, grade: rule, final_grade: rule, semantic_stage_status: 'completed', pre_llm_skip_writeback: true, ...extra });

test('held classification Manual reaches export independently of automatic admission', () => {
  const candidates = [paper('D','B',0),paper('D','A',1),paper('B','A',2),paper('A','C',3),paper('C','A',4),paper('B','',5),paper('D','C',6,{review_required:true})];
  assert.ok(candidates.every(item => !isWritebackEligibleItem(item)));
  const payload = buildFinalExportPayload({allAbcItems: [], manualCandidates: candidates});
  assert.deepEqual(payload.triaged.map(i=>i.doi),candidates.map(i=>i.doi));
  const membership = buildFinalReviewMembership(payload.triaged);
  assert.equal(membership.manual.length,7);
  assert.equal(membership.feedback.length,0);
  assert.ok(payload.triaged.every(i=>i['写回状态']==='未写回'));
  assert.deepEqual(buildProspectiveStage4ExportSource(candidates).map(i=>i.doi),candidates.map(i=>i.doi));
});

test('reachability preserves real safety filters and canonical decisions without mutating evidence', () => {
  const valid = paper('D','B',0);
  const candidates = [valid,{...valid},paper('D','B',1,{pre_llm_zotero_existing_duplicate:true}),paper('D','A',2,{title:'',doi:''}),paper('B','D',3,{doi:''}),paper('D','D',4),paper('B','',5,{semantic_stage_status:'failed'}),paper('D','A',6)];
  const before = JSON.stringify(candidates);
  const reviewContext = {current:[{kind:'manual_grade',identity:'doi:10.1234/reach-6',keys:['doi:10.1234/reach-6'],manual_grade:'C'}]};
  const payload = buildFinalExportPayload({allAbcItems: [],manualCandidates:candidates,reviewContext});
  assert.deepEqual(payload.triaged.map(i=>i.doi),[valid.doi]);
  assert.equal(JSON.stringify(candidates),before);
  assert.equal(buildFinalExportPayload({allAbcItems:[],manualCandidates:[valid],reviewContext:{semanticStageStatus:'failed'}}).triaged.length,0);
});

test('untitled Manual needs a replayable strong identity; Feedback admission is unchanged', () => {
  const untitled=paper('D','',20,{title:'',doi:'',url:'https://example.org/synthetic-paper'});
  assert.equal(buildFinalExportPayload({allAbcItems:[],manualCandidates:[untitled]}).triaged.length,1);
  assert.equal(buildFinalExportPayload({allAbcItems:[],manualCandidates:[{...untitled,url:'',pending_review_id:'00000000-0000-4000-8000-000000000020'}]}).triaged.length,0);
  assert.equal(buildFinalExportPayload({allAbcItems:[],manualCandidates:[{...untitled,llm_review_grade:'D'}]}).triaged.length,0);
  const conflicting={id:'00000000-0000-4000-8000-000000000020',keys:['url:https://example.org/synthetic-paper','doi:10.1234/other'],paper:{},status:'pending'};
  assert.throws(()=>buildFinalReviewMembership([{...untitled,doi:'10.1234/conflict'}],{pendingRecords:[conflicting]}),/IDENTITY_CONFLICT/);
});

test('Consensus Feedback still requires normal admission; all buckets remain disjoint', () => {
  const rescue=paper('B','B',0,{grade:'B',final_grade:'B',pre_llm_skip_writeback:false});
  const duplicate=paper('B','B',1,{grade:'B',final_grade:'B',pre_llm_zotero_existing_duplicate:true});
  const manual=paper('D','A',2);
  const payload=buildFinalExportPayload({allAbcItems:[rescue],manualCandidates:[rescue,duplicate,manual,paper('D','D',3)]});
  const membership=buildFinalReviewMembership(payload.triaged);
  assert.deepEqual(membership.feedback.map(i=>i.doi),[rescue.doi]);
  assert.deepEqual(membership.manual.map(i=>i.doi),[manual.doi]);
  assert.ok(membership.feedback.every(i=>!membership.manual.includes(i)));
});

test('Local uses the same Manual reachability and current-run boundary', () => {
  const papers=[paper('D','A',0,{last_run_id:'current'}),paper('D','B',1,{last_run_id:'historical'}),paper('B','D',2,{last_run_id:'historical'}),paper('D','D',3,{last_run_id:'current'})];
  const result=buildLocalStage4ExportSource({papers,runId:'current'});
  assert.deepEqual(result.finalPayload.triaged.map(i=>i.doi),[papers[0].doi]);
  assert.equal(buildLocalStage4ExportSource({papers,runId:'current',runReport:{steps:{semantic_grading:{ok:false,skipped:false,failed_batch_count:1}}}}).finalPayload.triaged.length,0);
});

test('Local reprojects historical grades without exporting automatic D or excluding human-approved papers', () => {
  assert.deepEqual(buildLocalStage4ExportSource({papers:[null],runId:'current'}).finalPayload.triaged,[]);
  for (const rule of ['A','B','C','D']) for (const semantic of ['A','B','C','D']) {
    const original=paper(rule,semantic,`local-${rule}-${semantic}`,{last_run_id:'current',needs_human_review:true,manual_review_state:'pending'});
    const before=JSON.stringify(original);
    const result=buildLocalStage4ExportSource({papers:[original],runId:'current'}).finalPayload;
    if (semantic==='D') assert.deepEqual(result.triaged,[],`${rule}/${semantic}: automatic D excluded`);
    else {
      assert.equal(result.triaged.length,1);assert.equal(result.triaged[0].final_grade,rule);
      const membership=buildFinalReviewMembership(result.triaged);
      assert.equal(membership.feedback.length,rule===semantic?1:0);
      assert.equal(membership.manual.length,rule===semantic?0:1);
      assert.equal(result.triaged[0].needs_human_review,rule!==semantic);
    }
    assert.deepEqual(buildLocalStage4ExportSource({papers:[JSON.parse(before)],runId:'current'}).finalPayload,result);
    assert.equal(JSON.stringify(original),before);
    for (const human of ['A','B','C','D']) {
      const confirmed={...original,manual_confirmed_grade:human};
      const confirmedBefore=JSON.stringify(confirmed),approved=buildLocalStage4ExportSource({papers:[confirmed],runId:'current'}).finalPayload.triaged;
      assert.equal(approved.length,human==='D'?0:1);
      if (human!=='D') { assert.equal(approved[0].final_grade,human);assert.equal(approved[0].needs_human_review,false); }
      assert.equal(JSON.stringify(confirmed),confirmedBefore);
    }
  }
  const locked=paper('B','D','locked',{manual_review_state:'manual_abc',final_grade:'B'});
  const result=buildLocalStage4ExportSource({papers:[locked],runId:'current'}).finalPayload.triaged;
  assert.equal(result.length,1);assert.equal(result[0].final_grade,'B');assert.equal(result[0].needs_human_review,false);
});
