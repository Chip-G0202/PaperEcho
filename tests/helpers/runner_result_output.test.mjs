import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runProduction } from '../../workflow/tools/runner/main.mjs';
import { extractLastJsonObject, summarizeProductionResult, validateProductionResult } from '../../workflow/tools/runner/result_validation.mjs';
import { writeProductionResult } from '../../workflow/tools/stage0/result_output.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const runId = 'isolated-result-test';
function report() {
  return {
    runId, status: 'completed',
    stages: ['stage1', 'stage2_writeback', 'stage3_translation', 'stage4_exports'].map(name => ({ name, status: 'success', exitCode: 0 })),
    steps: { stage5_notification: { status: 'skipped' } },
    artifacts: {
      radar_audit: { currentRun: true, data: { zoteroWriteCount: 0, xlsxWriteCount: 0 } },
      stage4_export_audit: { monthly_docx_report_generated: true, monthly_docx_report_updated: true },
      llm_overview: { status: 'generated', real_request_sent: true },
      large: { nested: { detail: 'fixture' }, payload: 'x'.repeat(5 * 1024 * 1024) },
    },
    housekeeping: { warnings: ['fixture'], immediateFailedCount: 1, registeredEphemeralsRemaining: 2 },
  };
}
function validation(reportValue, overrides = {}) {
  return validateProductionResult({
    options: { mode: 'desktop', requireLlm: true },
    plan: { runRoot: 'isolated-unused', runId },
    processResult: { code: 0, stdout: JSON.stringify(reportValue) },
    fsApi: { readFile: async () => JSON.stringify({ schemaVersion: 1, runId, pipelineMode: 'desktop', status: 'completed', artifacts: [{ kind: 'weekly_export', retention: '30d' }] }) },
    ...overrides,
  });
}

test('compact result preserves validation, Radar, resume, scheduling and LLM contracts', async () => {
  const full = report();
  const compact = summarizeProductionResult(full);
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) < 4096);
  assert.deepEqual(await validation(compact), await validation(full));
  const radarOptions = { mode: 'desktop', profile: 'radar' };
  full.steps.stage5_notification = { status: 'accepted', businessStatus: 'success', channels: { email: { status: 'accepted' }, desktop: { status: 'skipped' } } };
  const fsApi = { readFile: async () => JSON.stringify({ schemaVersion: 1, runId, pipelineMode: 'desktop', status: 'completed', artifacts: [] }) };
  assert.deepEqual(await validation(summarizeProductionResult(full), { options: radarOptions, fsApi }), await validation(full, { options: radarOptions, fsApi }));
  full.resume = true;
  full.skipReport = { reason: 'duplicate_schedule_trigger' };
  full.schedule_decision = { businessRunId: runId };
  const resumed = summarizeProductionResult(full);
  assert.deepEqual(resumed.skipReport, full.skipReport);
  assert.deepEqual(resumed.schedule_decision, full.schedule_decision);
  assert.equal((await validation(resumed, { options: { mode: 'desktop', resume: runId } })).ok, true);
});

test('missing/mismatched IDs, failed entry/stages/manifest and LLM fallback stay failures', async () => {
  const full = report();
  const compact = summarizeProductionResult(full);
  assert.equal((await validation({ ...compact, runId: undefined })).reason, 'current_run_id_missing');
  assert.equal((await validation({ ...compact, runId: 'other' })).reason, 'current_run_id_mismatch');
  assert.equal((await validation(compact, { processResult: { code: 1, stdout: JSON.stringify(compact) } })).reason, 'production_entry_failed');
  assert.equal((await validation(compact, { fsApi: { readFile: async () => '{}' } })).reason, 'run_group_id_mismatch');
  assert.equal((await validation(compact, { fsApi: { readFile: async () => { throw new Error('missing'); } } })).reason, 'current_run_group_missing');
  full.stages[0].exitCode = 1;
  assert.equal((await validation(summarizeProductionResult(full))).reason, 'required_stage_failed');
  full.stages[0].exitCode = 0;
  full.steps.stage5_notification.status = 'failed';
  assert.equal((await validation(summarizeProductionResult(full))).reason, 'stage5_requirement_failed');
  full.steps.stage5_notification.status = 'skipped';
  full.artifacts.llm_overview.status = 'fallback';
  assert.equal((await validation(summarizeProductionResult(full))).reason, 'real_llm_result_unverified_or_fallback');
});

test('another completed run is rejected before reading its manifest on every path', async () => {
  for (const mode of ['desktop', 'web', 'local']) {
    const otherRunId = 'another-completed-run';
    let manifestReads = 0;
    const result = await validation(null, {
      options: { mode },
      processResult: { code: 0, stdout: JSON.stringify({ ...report(), runId: otherRunId, run_id: otherRunId }) },
      fsApi: { readFile: async () => {
        manifestReads += 1;
        return JSON.stringify({ schemaVersion: 1, runId: otherRunId, pipelineMode: mode, status: 'completed', artifacts: [{ kind: 'weekly_export', retention: '30d' }] });
      } },
    });
    assert.equal(result.reason, 'current_run_id_mismatch', mode);
    assert.equal(result.ok, false, mode);
    assert.equal(manifestReads, 0, mode);
  }
});

test('result output waits for the write callback and propagates write errors', async () => {
  let callback;
  let done = false;
  const pending = writeProductionResult(report(), { write(value, cb) { assert.equal(JSON.parse(value).runId, runId); callback = cb; } }).then(() => { done = true; });
  await Promise.resolve();
  assert.equal(done, false);
  callback();
  await pending;
  await assert.rejects(writeProductionResult(report(), { write(value, cb) { cb(new Error('pipe failed')); } }), /pipe failed/);
});

test('real isolated child reproduces truncated large stdout; compact flushed result validates', async t => {
  const runs = path.join(repo, 'tests/runs');
  await fs.mkdir(runs, { recursive: true });
  const root = await fs.mkdtemp(path.join(runs, 'runner-output-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const full = report();
  const input = path.join(root, 'report.json');
  await fs.writeFile(input, JSON.stringify(full));
  const entry = path.join(root, 'producer.mjs');
  const outputModule = new URL('../../workflow/tools/stage0/result_output.mjs', import.meta.url).href;
  const setup = `import fs from 'node:fs/promises';\nconst report = JSON.parse(await fs.readFile(process.argv[2], 'utf8'));\n`;
  const plan = { entry, args: [input], cwd: root, childEnv: {} };
  const quiet = { stdout: { write() {} }, stderr: { write() {} } };
  await fs.writeFile(entry, setup + 'console.log(JSON.stringify(report, null, 2)); process.exit(0);\n');
  const old = await runProduction(plan, quiet);
  assert.equal(old.code, 0);
  assert.ok(Buffer.byteLength(old.stdout) < Buffer.byteLength(JSON.stringify(full, null, 2)));
  assert.equal((await validation(null, { processResult: old })).reason, 'current_run_id_missing');
  await fs.writeFile(entry, setup + `import { writeProductionResult } from ${JSON.stringify(outputModule)};\nawait writeProductionResult(report); process.exit(0);\n`);
  const fixed = await runProduction(plan, quiet);
  assert.equal(extractLastJsonObject(fixed.stdout).runId, runId);
  assert.ok(Buffer.byteLength(fixed.stdout) < 4096);
  const runRoot = path.join(root, 'runs');
  await fs.mkdir(path.join(runRoot, runId), { recursive: true });
  await fs.writeFile(path.join(runRoot, runId, 'run_group.json'), JSON.stringify({ schemaVersion: 1, runId, pipelineMode: 'desktop', status: 'completed', artifacts: [{ kind: 'weekly_export', retention: '30d' }] }));
  const result = await validation(null, { plan: { runRoot, runId }, processResult: fixed, fsApi: fs });
  assert.equal(result.ok, true);
  await fs.writeFile(entry, setup + `import { writeProductionResult } from ${JSON.stringify(outputModule)};\nprocess.stdout.write('x'.repeat(5 * 1024 * 1024) + '\\n');\nawait writeProductionResult(report); process.exit(0);\n`);
  const noisy = await runProduction(plan, quiet);
  assert.ok(Buffer.byteLength(noisy.stdout) > 5 * 1024 * 1024);
  assert.equal((await validation(null, { plan: { runRoot, runId }, processResult: noisy, fsApi: fs })).ok, true);
  t.diagnostic(`isolated 5 MiB report: original stdout ${Buffer.byteLength(old.stdout)} bytes; fixed ${Buffer.byteLength(fixed.stdout)} bytes`);
  const source = await fs.readFile(path.join(repo, 'workflow/tools/stage0/main.mjs'), 'utf8');
  assert.match(source, /await writeProductionResult\(report\);\s*process\.exit\(/);
});
