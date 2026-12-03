import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { prepareSemanticRecovery, saveSemanticRecovery } from '../../workflow/tools/lib/semantic_recovery.mjs';
import { RATING_STANDARD_VERSION } from '../../workflow/tools/lib/grade_primitives.mjs';

test('retained verified failed papers recover without rediscovery, with mode and decision boundaries', async t => {
  const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'semantic-recovery-'));
  t.after(() => fs.rm(projectRoot, { recursive:true, force:true }));
  const researchRoot = path.join(projectRoot, 'review_results'), reviewRoot = path.join(researchRoot, '文献评价');
  const write = async (file, value) => { await fs.mkdir(path.dirname(file), { recursive:true }); await fs.writeFile(file, JSON.stringify(value)); };
  const failed = {
    title:'Synthetic education outcome', doi:'10.1234/failed-education',
    rating_standard_version:RATING_STANDARD_VERSION, semantic_stage_status:'failed',
  };
  for (const [mode, name] of [['desktop','desktop-old'], ['web','web-old']]) {
    const artifact = `pipeline/${name}`;
    await write(path.join(reviewRoot, 'runs', name, 'run_group.json'), {
      runId:name, pipelineMode:mode, startedAt:'2026-10-02T00:00:00Z', status:'completed_with_warnings',
      artifacts:[{kind:'pipeline',rootKey:'research',path:artifact}],
    });
    await write(path.join(researchRoot, artifact, 'run_report.json'), { run_id:name });
    await write(path.join(researchRoot, artifact, 'triaged_items.json'), [
      { ...failed, doi:failed.doi + '-' + mode },
      { ...failed, doi:'10.1234/retracted', integrity_status:'retraction' },
      { ...failed, doi:'10.1234/confirmed', manual_confirmed_grade:'B' },
      { ...failed, doi:'10.1234/cleared' },
      { ...failed, doi:'10.1234/strict', strict_exclusion_rule:'strict-fixture' },
      { ...failed, doi:'10.1234/success', semantic_grade:'C', semantic_stage_status:'completed' },
    ]);
  }
  const current = [{ decisionRevision:4, keys:['doi:10.1234/cleared'], rating_action:'clear' }];
  const retrieve = (mode, available = true) => prepareSemanticRecovery({ reviewRoot,researchRoot,projectRoot,mode,current,available });
  for (const mode of ['desktop', 'web']) {
    let state = await retrieve(mode);
    assert.equal(state.imported, 1);
    assert.deepEqual(state.papers.map(paper => paper.doi), [failed.doi + '-' + mode]);
    await saveSemanticRecovery(state, [], current, mode + "-initial");
    const paused = await retrieve(mode, false);
    assert.deepEqual(paused.papers, []);
    for (let attempt=0; attempt<3; attempt++) {
      state = await retrieve(mode);
      assert.equal(state.papers.length, 1);
      await saveSemanticRecovery(state, [{ ...state.papers[0], semantic_recovery:true }], current, mode + "-retry-" + attempt);
    }
    assert.deepEqual((await retrieve(mode)).papers, []);
  }
  const web = await retrieve('web');
  await saveSemanticRecovery(web, [{ ...failed, doi:failed.doi+'-web', semantic_grade:'C',semantic_stage_status:'completed' }], current, "web-completed");
  assert.equal((await retrieve('web')).records.size, 0);
  assert.equal((await retrieve('desktop')).records.size, 1);
  const desktop = await retrieve('desktop');
  await saveSemanticRecovery(desktop, [{ ...failed, doi:failed.doi+'-desktop', semantic_stage_status:'missing' }], current, "desktop-manual");
  assert.equal((await retrieve('desktop')).records.size, 0);

});
