import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { sha256 } from '../../workflow/tools/lib/backup_format.mjs';
import { BackupService } from '../../workflow/tools/lib/backup_service.mjs';
import { main as runnerMain } from '../../workflow/tools/runner/main.mjs';
import { parseRunnerArgs } from '../../workflow/tools/runner/args.mjs';
import { resolveRunnerConfiguration } from '../../workflow/tools/runner/config_loader.mjs';
import { prepareRuntimePaths, resolveApplicationRuntimeContext, resolveRuntimePaths } from '../../workflow/tools/lib/runtime_config.mjs';
import { historicalBackupImport } from '../../workflow/tools/recovery/historical_backup_import.mjs';

async function fixture(t, writeHistory = async () => {}, mode = "local") {
  const parent = path.resolve('tests/runs/historical-backup-import');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'case-'));
  t.after(() => fs.rm(root, { recursive: true }));
  const app = path.join(root, 'program'), source = path.join(root, 'source');
  await fs.mkdir(app);
  const env = { PAPERECHO_LAYOUT: 'installed', PAPERECHO_APPLICATION_ROOT: app, PAPERECHO_DATA_ROOT: source, PAPERECHO_SKIP_DOTENV: '1' };
  const cfg = path.join(source, 'config/paperecho.config.json');
  await fs.mkdir(path.dirname(cfg), { recursive: true });
  await fs.writeFile(cfg, JSON.stringify({ schemaVersion: 2, mode, common: { projectRoot: '..' },
    ...(mode === 'local' ? { local: { enabled: true, input: '../input.json', outputRoot: '../local' } } : { desktop: { enabled: true } }) }));
  await fs.writeFile(path.join(source, 'input.json'), JSON.stringify([{ title: 'Synthetic historical workspace candidate', doi: '10.1234/synthetic-migration' }]));
  await fs.writeFile(path.join(source, '.env'), 'PREFERENCE_LEARNING_API_KEY=dummy-in-fixture\n', { mode: 0o600 });
  const context = await resolveApplicationRuntimeContext({ env, readOnly: true, historical: true });
  context.backupConfigHash = sha256(await fs.readFile(cfg));
  if (mode === 'local') context.backupInputs = [path.join(source, 'input.json')];
  for (const item of ['screening_standards.md', 'paper_feedback.json', 'standards_rule_suggestions_log.json']) {
    await fs.mkdir(context.reviewRoot, { recursive: true });
    const value = ({
      'screening_standards.md': '# Synthetic historical standards',
      'paper_feedback.json': JSON.stringify({ schemaVersion: 1, history: [
        { identity: 'pmid:123', keys: ['pmid:123'], kind: 'paper_feedback', revision: 1, feedback: 'upgrade' },
      ] }),
      'standards_rule_suggestions_log.json': '{"suggestions":[{"status":"accepted"},{"status":"pending"},{"status":"rejected"}]}',
    })[item];
    await fs.writeFile(path.join(context.reviewRoot, item), value);
  }
  await writeHistory(context);
  const input = path.join(root, 'source.pebackup');
  const password = Buffer.from('fixture-password-only');
  t.after(() => password.fill(0));
  await new BackupService({ context, env }).create({ output: input, password });
  return { root, source, env, context, input, password, cfg };
}

test('authenticated backup inspection only emits non-sensitive schema and owner counts', async t => {
  const f = await fixture(t);
  const before = await fs.readdir(f.root);
  const result = await historicalBackupImport(f);
  assert.equal(result.status, 'verified_archive');
  assert.equal(result.configSchemaVersion, 2);
  assert.equal(result.releaseLine, '2.6');
  assert.equal(result.workflowAllowed, false);
  assert.ok(result.owners['review-history'] > 0);
  assert.equal(JSON.stringify(result).includes('dummy-in-fixture'), false);
  assert.deepEqual(await fs.readdir(f.root), before);
});

test('macOS import preserves exact history, never activates old state and repeats safely', { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t);
  const before = await fs.readFile(f.input);
  const oldConfig = await fs.readFile(f.cfg);
  const oldFeedbackPath = path.join(f.context.reviewRoot, 'paper_feedback.json');
  const oldFeedback = await fs.readFile(oldFeedbackPath);
  const target = path.join(f.root, 'history');
  const first = await historicalBackupImport({ ...f, target });
  assert.equal(first.status, 'archived');
  assert.equal(first.reactivatedClaims, false);
  assert.deepEqual(await fs.readFile(path.join(first.archiveRoot, path.relative(f.source, oldFeedbackPath))), oldFeedback);
  const secret = path.join(first.archiveRoot, '.env');
  assert.equal((await fs.stat(secret)).mode & 0o777, 0o600);
  assert.deepEqual(await fs.readFile(secret), await fs.readFile(path.join(f.source, '.env')));
  const paths = resolveRuntimePaths({ env: { ...f.env, PAPERECHO_DATA_ROOT: first.archiveRoot } });
  assert.throws(() => prepareRuntimePaths(paths), { code: 'RUNTIME_HISTORICAL_ARCHIVE_READ_ONLY' });
  const archivedConfigPath = path.join(first.archiveRoot, 'config/paperecho.config.json');
  const parse = options => parseRunnerArgs(['--run', '--mode', 'local', ...options], { cwd: f.root });
  const dev = { cwd: f.root, env: { PAPERECHO_SKIP_DOTENV: '1' } };
  await assert.rejects(resolveRunnerConfiguration(parse(['--config', archivedConfigPath]), dev), { code: 'RUNTIME_HISTORICAL_ARCHIVE_READ_ONLY' });
  const linkedRoot = path.join(f.root, 'alias-workspace');
  await fs.symlink(first.archiveRoot, linkedRoot);
  await assert.rejects(resolveRunnerConfiguration(parse(['--output-root', path.join(linkedRoot, 'future', 'output')]), dev), { code: 'RUNTIME_HISTORICAL_ARCHIVE_READ_ONLY' });
  let diagnostics = '';
  for (const action of ['--check', '--run']) {
    assert.equal(await runnerMain([action, '--mode', 'local'], {
      env: { ...f.env, PAPERECHO_DATA_ROOT: first.archiveRoot },
      stdout: { write() {} }, stderr: { write: value => { diagnostics += value; } },
      runProductionImpl: () => assert.fail('archive reached production'),
    }), 2);
  }
  assert.match(diagnostics, /RUNTIME_HISTORICAL_ARCHIVE_READ_ONLY/);
  await assert.rejects(fs.stat(path.join(first.archiveRoot, 'logs')), { code: 'ENOENT' });


  assert.equal((await historicalBackupImport({ ...f, target })).status, 'already_archived');

  await assert.rejects(resolveApplicationRuntimeContext({ env: f.env, readOnly: true }), { code: 'MIGRATION_CANONICAL_CONFIG_REQUIRED' });
  assert.equal((await resolveApplicationRuntimeContext({ env: f.env, readOnly: true, historical: true })).mode, 'local');
  assert.deepEqual(await fs.readFile(f.cfg), oldConfig);
  assert.deepEqual(await fs.readFile(f.input), before);
  assert.deepEqual(await fs.readFile(oldFeedbackPath), oldFeedback);
  const sourceInsideTarget = { ...f, target: f.source };
  await assert.rejects(historicalBackupImport(sourceInsideTarget), { code: 'HISTORY_TARGET_OVERLAP' });
  const archivedConfig = path.join(first.archiveRoot, 'config/paperecho.config.json');
  await fs.writeFile(archivedConfig, '{}');
  await assert.rejects(historicalBackupImport({ ...f, target }), { code: 'HISTORY_READBACK_MISMATCH' });
  assert.equal(await fs.readFile(archivedConfig, 'utf8'), '{}');
});

test('macOS import fails closed on invalid or occupied targets', { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t);
  const target = path.join(f.root, 'history');
  await assert.rejects(historicalBackupImport({ ...f, target, password: Buffer.from('wrong-fixture-password') }), { code: 'BACKUP_AUTH_FAILED' });
  await assert.rejects(fs.stat(target), { code: 'ENOENT' });
  await fs.mkdir(target, { mode: 0o700 });
  await fs.writeFile(path.join(target, 'keep'), 'original');
  await assert.rejects(historicalBackupImport({ ...f, target }), { code: 'HISTORY_TARGET_EXISTS' });
  assert.equal(await fs.readFile(path.join(target, 'keep'), 'utf8'), 'original');
  const link = path.join(f.root, 'alias');
  await fs.symlink(target, link);
  await assert.rejects(historicalBackupImport({ ...f, target: path.join(link, 'new') }), { code: 'BACKUP_PATH_UNSAFE' });
  const loose = path.join(f.root, 'unsafe');
  await fs.mkdir(loose, { mode: 0o700 });
  await fs.chmod(loose, 0o777);
  await assert.rejects(historicalBackupImport({ ...f, target: path.join(loose, 'new') }), { code: 'HISTORY_TARGET_PARENT_UNSAFE' });
});

test('an interrupted import stays unpublished and can resume without discarding earlier evidence', { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t);
  const target = path.join(f.root, 'history');
  const signal = {
    throwIfAborted() {
      if (existsSync(target) && readdirSync(target).some(entry => entry.startsWith('.import-'))) throw new Error('TEST_INTERRUPTED');
    },
  };
  await assert.rejects(historicalBackupImport({ ...f, target, signal }), /TEST_INTERRUPTED/);
  const interrupted = (await fs.readdir(target)).find(entry => entry.startsWith('.import-'));
  assert.ok(interrupted);
  await assert.rejects(fs.stat(path.join(target, 'snapshot')), { code: 'ENOENT' });
  assert.equal((await historicalBackupImport({ ...f, target })).status, 'archived');
  assert.equal((await fs.stat(path.join(target, interrupted))).isDirectory(), true);
});

test('prepared workspace defaults to read-only and activation rollback preserves both generations', { skip: process.platform !== 'darwin' }, async t => {
  const { prepareHistoricalWorkspace } = await import('../../workflow/tools/recovery/historical_backup_import.mjs');
  const { switchHistoricalWorkspace } = await import('../../workflow/tools/recovery/workspace_migration_switch.mjs');
  const { resolveStartupEnvironment } = await import('../../workflow/tools/lib/startup_location.mjs');
  const f = await fixture(t);
  const before = await fs.readFile(f.cfg);
  const originalBackup = await fs.readFile(f.input);
  for (const boundary of ['before-conversion', 'before-verification', 'before-publish']) {
    const target = path.join(f.root, boundary);
    await assert.rejects(prepareHistoricalWorkspace({ ...f, target, checkpoint: stage => {
      if (stage === boundary) throw new Error('FIXTURE_INTERRUPTED');
    } }), /FIXTURE_INTERRUPTED/);
    await assert.rejects(fs.stat(path.join(target, 'prepared-workspace')), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(target, 'workspace-selection.json')), { code: 'ENOENT' });
  }
  const target = path.join(f.root, 'migration');
  const crash = stage => { if (stage === 'after-publish') throw new Error('FIXTURE_INTERRUPTED'); };
  await assert.rejects(prepareHistoricalWorkspace({ ...f, target, checkpoint: crash }), /FIXTURE_INTERRUPTED/);
  const prepared = await prepareHistoricalWorkspace({ ...f, target });
  assert.equal(prepared.status, 'prepared');
  const activeEnv = { PAPERECHO_APPLICATION_ROOT: f.env.PAPERECHO_APPLICATION_ROOT, PAPERECHO_WORKSPACE_SELECTION: prepared.selection };
  const candidatePaths = resolveRuntimePaths({ env: { ...f.env, PAPERECHO_DATA_ROOT: prepared.workspace } });
  assert.throws(() => prepareRuntimePaths(candidatePaths), { code: 'MIGRATION_WORKSPACE_NOT_SELECTED' });
  const action = { ...f, sourceRoot: f.source, selection: prepared.selection, confirmQuiescent: true,
    workbenchStatus: async () => ({ status: 'not_running' }) };
  await assert.rejects(switchHistoricalWorkspace({ ...action, workbenchStatus: async () => ({ status: 'ready' }) }),
    { code: 'MIGRATION_WORKBENCH_MUST_STOP' });
  const injectedPath = path.join(prepared.workspace, 'injected.json');
  await fs.writeFile(injectedPath, '{}');
  await assert.rejects(switchHistoricalWorkspace(action), { code: 'MIGRATION_PREPARED_UNEXPECTED_FILE' });
  await fs.unlink(injectedPath);
  await assert.rejects(switchHistoricalWorkspace({ ...action,
    checkpoint: stage => { if (stage === 'before-selection-commit') throw new Error('FIXTURE_SWITCH_INTERRUPTED'); },
  }), /FIXTURE_SWITCH_INTERRUPTED/);
  assert.throws(() => prepareRuntimePaths(candidatePaths), { code: 'MIGRATION_WORKSPACE_NOT_SELECTED' });
  assert.equal((await switchHistoricalWorkspace(action)).status, 'active');
  const selected = await resolveStartupEnvironment({ env: activeEnv, applicationRoot: f.env.PAPERECHO_APPLICATION_ROOT });
  assert.equal(selected.PAPERECHO_DATA_ROOT, prepared.workspace);
  prepareRuntimePaths(candidatePaths);
  const legacyConfig = path.join(prepared.workspace, 'old-config.json');
  await fs.writeFile(legacyConfig, JSON.stringify({ schemaVersion: 2, mode: 'local' }));
  await assert.rejects(resolveRunnerConfiguration({ mode: 'local', configPath: legacyConfig },
    { env: selected, readOnly: true }), { code: 'MIGRATION_CANONICAL_CONFIG_REQUIRED' });
  await assert.rejects(resolveRunnerConfiguration({ mode: 'local', feedback: 'old-feedback.jsonl', provided: { feedback: true } },
    { env: selected, readOnly: true }), { code: 'MIGRATION_LEGACY_LOCAL_FEEDBACK_INPUT_REVIEW' });
  const cli = await promisify(execFile)(process.execPath, ['workflow/tools/runner/cli.mjs', 'check', '--mode', 'local'], {
    timeout: 10000, env: { ...process.env, ...activeEnv, PAPERECHO_SKIP_DOTENV: '1' },
  });
  assert.equal(cli.stdout.split('\n').filter(line => line.startsWith('{')).map(JSON.parse).find(row => row.type === 'preflight')?.canRun, true);
  const executed = await promisify(execFile)(process.execPath, ['workflow/tools/runner/cli.mjs', 'run', '--mode', 'local', '--llm-mode', 'disabled'], {
    timeout: 15000, env: { ...process.env, ...activeEnv, PAPERECHO_SKIP_DOTENV: '1' },
  });
  assert.equal(executed.stdout.split('\n').filter(line => line.startsWith('{')).map(JSON.parse).find(row => row.type === 'result')?.ok, true);
  const newFile = path.join(prepared.workspace, 'new-only.json');
  await fs.writeFile(newFile, '{}');
  assert.equal((await switchHistoricalWorkspace({ ...action, rollback: true })).status, 'rolled-back');
  await assert.rejects(resolveStartupEnvironment({ env: activeEnv, applicationRoot: f.env.PAPERECHO_APPLICATION_ROOT }), { code: 'MIGRATION_ROLLED_BACK_USE_PREVIOUS_VERSION' });
  assert.equal(await fs.readFile(newFile, 'utf8'), '{}');
  assert.deepEqual(await fs.readFile(f.cfg), before);
  assert.deepEqual(await fs.readFile(f.input), originalBackup);
});

test('one persisted cutover owns a source across different authenticated backups and targets', { skip: process.platform !== 'darwin' }, async t => {
  const { prepareHistoricalWorkspace } = await import('../../workflow/tools/recovery/historical_backup_import.mjs');
  const { switchHistoricalWorkspace } = await import('../../workflow/tools/recovery/workspace_migration_switch.mjs');
  const { readMigrationAuthority, readMigrationSelection } = await import('../../workflow/tools/recovery/workspace_migration_selection.mjs');
  const { resolveStartupEnvironment } = await import('../../workflow/tools/lib/startup_location.mjs');
  const f = await fixture(t);
  const secondInput = path.join(f.root, 'another.pebackup');
  await new BackupService({ context: f.context, env: f.env }).create({ output: secondInput, password: f.password });
  const targets = await Promise.all([
    prepareHistoricalWorkspace({ ...f, target: path.join(f.root, 'first') }),
    prepareHistoricalWorkspace({ ...f, input: secondInput, target: path.join(f.root, 'second') }),
  ]);
  assert.notEqual(targets[0].manifestSha256, targets[1].manifestSha256);
  const start = ({ selection }) => resolveStartupEnvironment({
    applicationRoot: f.env.PAPERECHO_APPLICATION_ROOT,
    env: { PAPERECHO_WORKSPACE_SELECTION: selection },
  });
  const attempts = targets.map(({ selection }, index) => ({
    ...f, input: index === 0 ? f.input : secondInput, selection, sourceRoot: f.source, confirmQuiescent: true,
    workbenchStatus: async () => ({ status: 'not_running' }),
  }));
  const results = await Promise.allSettled(attempts.map(attempt => switchHistoricalWorkspace(attempt)));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const winner = results.findIndex(result => result.status === 'fulfilled');
  const loser = 1 - winner;
  assert.equal(results[loser].reason.code, 'MIGRATION_SOURCE_ALREADY_ACTIVE');
  assert.equal(readMigrationAuthority(f.source).selection, targets[winner].selection);
  assert.equal(readMigrationSelection(targets[loser].selection).record.state, 'prepared');
  await assert.rejects(start(targets[loser]), { code: 'MIGRATION_WORKSPACE_NOT_SELECTED' });
  assert.equal((await start(targets[winner])).PAPERECHO_DATA_ROOT, targets[winner].workspace);
  const retained = path.join(targets[winner].workspace, 'new-only.json');
  await fs.writeFile(retained, '{}');
  await switchHistoricalWorkspace(attempts[winner]);
  assert.equal(readMigrationAuthority(f.source).revision, 1);
  const independent = await fixture(t);
  const separate = await prepareHistoricalWorkspace({ ...independent, target: path.join(independent.root, 'new') });
  await switchHistoricalWorkspace({ ...independent, sourceRoot: independent.source, selection: separate.selection,
    confirmQuiescent: true, workbenchStatus: attempts[0].workbenchStatus });
  assert.equal(readMigrationAuthority(independent.source).selection, separate.selection);
  await switchHistoricalWorkspace({ ...attempts[winner], rollback: true });
  assert.equal(readMigrationAuthority(f.source).state, 'rolled-back');
  await switchHistoricalWorkspace(attempts[loser]);
  assert.equal(readMigrationAuthority(f.source).selection, targets[loser].selection);
  assert.equal(readMigrationAuthority(f.source).revision, 2);
  await assert.rejects(start(targets[winner]), { code: 'MIGRATION_WORKSPACE_NOT_SELECTED' });
  assert.equal(await fs.readFile(retained, 'utf8'), '{}');
});

test('the v2.6 sibling fence blocks old admission through activation and rollback', { skip: process.platform !== 'darwin' }, async t => {
  const { prepareHistoricalWorkspace } = await import('../../workflow/tools/recovery/historical_backup_import.mjs');
  const { switchHistoricalWorkspace } = await import('../../workflow/tools/recovery/workspace_migration_switch.mjs');
  const { readMigrationAuthority, readMigrationSelection } = await import('../../workflow/tools/recovery/workspace_migration_selection.mjs');
  const f = await fixture(t);
  const candidate = await prepareHistoricalWorkspace({ ...f, target: path.join(f.root, 'target') });
  const request = { ...f, selection: candidate.selection, sourceRoot: f.source, confirmQuiescent: true,
    workbenchStatus: async () => ({ status: 'not_running' }) };
  const legacyMarker = path.join(f.root, 'legacy-restore-status.mjs');
  const { pathToFileURL } = await import('node:url');
  const { stdout: releasedSource } = await promisify(execFile)('git', ['show', 'v2.6:workflow/tools/recovery/restore_transaction_status.mjs']);
  await fs.writeFile(legacyMarker, releasedSource.replace('../lib/restore_filesystem.mjs',
    new URL('../../workflow/tools/lib/restore_filesystem.mjs', import.meta.url).href));
  const legacy = await import(pathToFileURL(legacyMarker).href);
  const oldWrites = () => legacy.assertRestoreWritable(path.join(f.context.reviewRoot, 'paper_feedback.json'));
  oldWrites();
  await assert.rejects(switchHistoricalWorkspace({ ...request, workbenchStatus: async () => ({ status: 'ready' }) }),
    { code: 'MIGRATION_WORKBENCH_MUST_STOP' });
  assert.equal(readMigrationAuthority(f.source), null);
  const lock = path.join(f.context.runRoot, '.workflow.lease.json');
  const requestWithFixtureFence = request;
  await assert.rejects(switchHistoricalWorkspace({ ...requestWithFixtureFence, checkpoint: async stage => {
    if (stage !== 'before-selection-commit') return;
    assert.throws(oldWrites, { code: 'RESTORE_RECOVERY_REQUIRED' });
    await fs.mkdir(path.dirname(lock), { recursive: true });
    await fs.writeFile(lock, '{"pid":2147483647,"createdAt":"2000-01-01T00:00:00Z"}');
  } }), { code: 'MIGRATION_WORKSPACE_BUSY' });
  assert.equal(readMigrationAuthority(f.source), null);
  assert.equal(readMigrationSelection(candidate.selection).record.state, 'prepared');
  await fs.unlink(lock);
  await switchHistoricalWorkspace(requestWithFixtureFence);
  assert.equal(readMigrationAuthority(f.source).state, 'active');
  assert.throws(oldWrites, { code: 'RESTORE_RECOVERY_REQUIRED' });
  await assert.rejects(switchHistoricalWorkspace({ ...requestWithFixtureFence, rollback: true, checkpoint: async stage => {
    if (stage !== 'before-selection-commit') return;
    const environment = { ...f.env, PAPERECHO_DATA_ROOT: candidate.workspace };
    assert.throws(() => prepareRuntimePaths(resolveRuntimePaths({ env: environment })), { code: 'MIGRATION_WORKSPACE_TRANSITION_IN_PROGRESS' });
    throw new Error('FIXTURE_ROLLBACK_INTERRUPTED');
  } }), /FIXTURE_ROLLBACK_INTERRUPTED/);
  assert.equal(readMigrationSelection(candidate.selection).record.state, 'active');
  await switchHistoricalWorkspace({ ...requestWithFixtureFence, rollback: true });
  assert.equal(readMigrationSelection(candidate.selection).record.state, 'rolled-back');
  oldWrites();
});

test('verified historical runs stay visible and non-resumable while a missing ledger remains unknown', { skip: process.platform !== 'darwin' }, async t => {
  const { prepareHistoricalWorkspace } = await import('../../workflow/tools/recovery/historical_backup_import.mjs');
  const { switchHistoricalWorkspace } = await import('../../workflow/tools/recovery/workspace_migration_switch.mjs');
  const { startRunGroup, finishRunGroup } = await import('../../workflow/tools/lib/runtime_housekeeping.mjs');
  const { createRunRecoveryCoordinator, inspectStartupRecovery } = await import('../../workflow/tools/recovery/run_recovery.mjs');
  const runId = 'confirmed-history';
  for (const missingLedger of [false, true]) {
    const f = await fixture(t, async ({ runRoot }) => {
      await startRunGroup({ runRoot, runId, pipelineMode: 'local' });
      if (!missingLedger) {
        const run = await createRunRecoveryCoordinator({ runRoot, runId, mode: 'local', profile: 'standard',
          configHash: 'a'.repeat(64), inputHash: 'b'.repeat(64), artifactPath: path.join(runRoot, runId, 'input_artifact.json') });
        await run.persistArtifact([]);
        for (const stage of ['stage1', 'state_persist', 'stage4_exports']) await run.store.setStage(stage, 'verified');
        await run.store.setStage('stage5_notification', 'skipped');
        await run.store.setRunStatus('completed', 'completed');
      }
      await finishRunGroup({ manifestPath: path.join(runRoot, runId, 'run_group.json'), status: 'completed' });
    });
    const candidate = await prepareHistoricalWorkspace({ ...f, target: path.join(f.root, 'migration') });
    await switchHistoricalWorkspace({ ...f, selection: candidate.selection, sourceRoot: f.source, confirmQuiescent: true,
      workbenchStatus: async () => ({ status: 'not_running' }) });
    const runRoot = path.join(candidate.workspace, path.relative(f.source, f.context.runRoot));
    const directory = path.join(runRoot, runId);
    const manifest = await fs.readFile(path.join(directory, 'run_group.json'));
    assert.deepEqual(manifest, await fs.readFile(path.join(f.context.runRoot, runId, 'run_group.json')));
    const check = await inspectStartupRecovery({ runRoot });
    if (missingLedger) {
      assert.equal(check.code, 'STARTUP_HISTORICAL_LEDGER_MISSING');
      await assert.rejects(fs.stat(path.join(directory, 'operation_ledger.json')), { code: 'ENOENT' });
    } else {
      assert.equal(check.state, 'SAFE_TO_CONTINUE');
      assert.equal((await inspectStartupRecovery({ runRoot, resumeRunId: runId })).code, 'STARTUP_ARCHIVED_RUN_NOT_RESUMABLE');
      const ledger = path.join(directory, 'operation_ledger.json');
      const oldLedger = await fs.readFile(path.join(f.context.runRoot, runId, 'operation_ledger.json'));
      assert.deepEqual(await fs.readFile(ledger), oldLedger);
      await fs.writeFile(ledger, JSON.stringify({ ...JSON.parse(oldLedger), workflowStatus: 'incomplete' }));
      assert.equal((await inspectStartupRecovery({ runRoot })).code, 'STARTUP_ARCHIVED_RUN_CHANGED');
    }
  }
});

test('historical feedback is imported once at migration, supplementing earlier active candidates safely', { skip: process.platform !== 'darwin' }, async t => {
  const { prepareHistoricalWorkspace } = await import('../../workflow/tools/recovery/historical_backup_import.mjs');
  const { switchHistoricalWorkspace } = await import('../../workflow/tools/recovery/workspace_migration_switch.mjs');
  const { ReviewQueryService } = await import('../../workflow/tools/lib/control_review_query_service.mjs');
  const { FeedbackService } = await import('../../workflow/tools/lib/control_feedback_service.mjs');
  const runId = 'historical-week';
  const paper = { title: 'Historical candidate', pmid: '123', rule_grade: 'B', semantic_grade: 'B', final_grade: 'B' };
  const unrated = { ...paper, pmid: '456', title: 'Unread historical candidate' };
  const unknownIdentity = { ...paper, pmid: '', title: 'No identifier' };
  const f = await fixture(t, async ({ runRoot, researchRoot, reviewRoot }) => {
    await new FeedbackService({ reviewRoot }).submit({ kind: 'manual_grade', manualGrade: 'A', expectedRevision: null, requestId: 'rated-history', paper });
    const directory = path.join(researchRoot, 'pipeline', 'historical');
    await fs.mkdir(directory, { recursive: true });
    await fs.mkdir(path.join(runRoot, runId), { recursive: true });
    const write = (file, data) => fs.writeFile(file, JSON.stringify(data));
    await write(path.join(runRoot, runId, 'run_group.json'), { schemaVersion: 1, runId,
      pipelineMode: 'desktop', status: 'completed', startedAt: '2026-09-01T00:00:00Z',
      artifacts: [{ kind: 'pipeline', rootKey: 'research', path: 'pipeline/historical' }, { kind: 'weekly_export' }] });
    await write(path.join(directory, 'run_report.json'), { run_id: runId, steps: { med_weekly_synthesis: { completed: true } } });
    await write(path.join(directory, 'desktop_daily_review_source.json'), { triaged: [paper, unrated, unknownIdentity] });
    await write(path.join(directory, 'zotero_writeback_summary.json'), { writeback_items: [paper, unrated, unknownIdentity] });
  }, 'desktop');
  const makeQuery = context => new ReviewQueryService({ context, root: context.projectRoot, feedback: new FeedbackService({ reviewRoot: context.reviewRoot }) });
  const original = makeQuery(f.context);
  const name = 'feedback-admissions-desktop.json';
  assert.equal((await original.weekly({ view: 'all' })).total, 0);
  await assert.rejects(fs.stat(path.join(f.context.reviewRoot, name)), { code: 'ENOENT' });

  const prepared = await prepareHistoricalWorkspace({ ...f, target: path.join(f.root, 'migration') });
  const request = { ...f, selection: prepared.selection, sourceRoot: f.source, confirmQuiescent: true,
    workbenchStatus: async () => ({ status: 'not_running' }) };
  const workEnv = { ...f.env, PAPERECHO_DATA_ROOT: prepared.workspace };
  const targetReview = path.join(prepared.workspace, path.relative(f.source, f.context.reviewRoot));
  const file = path.join(targetReview, name);
  const initial = await fs.readFile(file);
  assert.equal(JSON.parse(initial).historicalImport.version, 1);
  assert.equal(JSON.parse(initial).records.length, 2);
  await switchHistoricalWorkspace(request);
  const context = await resolveApplicationRuntimeContext({ env: workEnv, readOnly: true });
  const web = await resolveApplicationRuntimeContext({ env: workEnv, argv: ['--mode', 'web'], readOnly: true });
  assert.equal(web.mode, 'web');
  assert.equal((await makeQuery(web).weekly({ view: 'all' })).total, 0);
  const active = makeQuery(context);
  assert.equal((await active.weekly({ view: 'all' })).total, 2);
  assert.equal((await active.weekly({ view: 'rated' })).items[0].manualGrade, 'A');

  // An earlier migration left run data and decisions, but had no import version.
  await fs.unlink(file);
  await assert.rejects(resolveApplicationRuntimeContext({ env: workEnv, readOnly: true }),
    { code: 'MIGRATION_FEEDBACK_ADMISSIONS_REQUIRED' });
  await switchHistoricalWorkspace(request);
  assert.deepEqual(await fs.readFile(file), initial);
  await switchHistoricalWorkspace(request);
  assert.deepEqual(await fs.readFile(file), initial);
  await fs.rename(path.join(context.researchRoot, 'pipeline', 'historical'), path.join(f.root, 'archived-report'));
  const reloaded = makeQuery(await resolveApplicationRuntimeContext({ env: workEnv, readOnly: true }));
  const after = await reloaded.weekly({ view: 'all', focus: 'unrated' });
  assert.equal(after.total, 2);
  assert.equal(after.unratedTotal, 1);
  assert.deepEqual(await fs.readFile(file), initial);
  assert.deepEqual(await fs.readFile(path.join(targetReview, 'paper_feedback.json')),
    await fs.readFile(path.join(f.context.reviewRoot, 'paper_feedback.json')));
});
