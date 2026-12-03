import assert from 'node:assert/strict';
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

async function fixture(t) {
  const parent = path.resolve('tests/runs/historical-backup-import');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'case-'));
  t.after(() => fs.rm(root, { recursive: true }));
  const app = path.join(root, 'program'), source = path.join(root, 'source');
  await fs.mkdir(app);
  const env = { PAPERECHO_LAYOUT: 'installed', PAPERECHO_APPLICATION_ROOT: app, PAPERECHO_DATA_ROOT: source, PAPERECHO_SKIP_DOTENV: '1' };
  const cfg = path.join(source, 'config/paperecho.config.json');
  await fs.mkdir(path.dirname(cfg), { recursive: true });
  await fs.writeFile(cfg, JSON.stringify({ schemaVersion: 2, mode: 'local', common: { projectRoot: '..' },
    local: { enabled: true, input: '../input.json', outputRoot: '../local' } }));
  await fs.writeFile(path.join(source, 'input.json'), '[]');
  await fs.writeFile(path.join(source, '.env'), 'PREFERENCE_LEARNING_API_KEY=dummy-in-fixture\n', { mode: 0o600 });
  const context = await resolveApplicationRuntimeContext({ env, readOnly: true });
  context.backupConfigHash = sha256(await fs.readFile(cfg));
  context.backupInputs = [path.join(source, 'input.json')];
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

  // The old data root remains usable; no change to it is needed to abandon an archive.
  assert.equal((await resolveApplicationRuntimeContext({ env: f.env, readOnly: true })).mode, 'local');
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
