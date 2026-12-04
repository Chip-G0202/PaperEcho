import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BackupService, backupSafePath, backupWriterLockTargets } from '../lib/backup_service.mjs';
import { withAtomicJsonLock, writeAtomicJson } from '../lib/atomic_json.mjs';
import { resolveApplicationRuntimeContext, resolveRuntimePaths } from '../lib/runtime_config.mjs';
import { migrationHistoricalRunsName, legacyMigrationFenceFile, migrationAuthorityFile, readLegacyMigrationFence, readMigrationAuthority, readMigrationSelection } from './workspace_migration_selection.mjs';
import { persistHistoricalFeedbackAdmissions } from './historical_workspace_conversion.mjs';
import { prepareHistoricalWorkspace } from './historical_backup_import.mjs';
import { sha256 } from '../lib/backup_format.mjs';
import { inspectStartupRecovery } from './run_recovery.mjs';
import { inspectRestoreTransaction, restoreTargetKey } from './restore_transaction_status.mjs';
import { launchControlCenter } from '../web/launcher.mjs';

const fail = code => Object.assign(new Error(code), { code });
const identity = stat => `${stat.dev}:${stat.ino}`;
const present = file => fs.lstat(file).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });

async function ensureWritersIdle(root, context) {
  const writers = await backupWriterLockTargets(context, context, [context.runRoot]);
  const locks = [...writers.map(file => file + '.lock'), path.join(context.runRoot, '.workflow.lease.json'),
    path.join(context.reviewRoot, '.zotero-rating-mutation.lock'), path.join(root, '.paperecho-upgrade-source.json')];
  for (const file of locks) {
    if (await present(file)) throw fail('MIGRATION_WORKSPACE_BUSY');
  }
}

async function ensureWorkbenchIdle(context, workbenchStatus) {
  const service = await workbenchStatus({ root: context.applicationRoot, env: context.env, statusOnly: true,
    resolveStartup: async () => ({ root: context.applicationRoot, env: context.env, context }) });
  if (service.status !== 'not_running') throw fail('MIGRATION_WORKBENCH_MUST_STOP');
}

const staleLockPolicy = {
  canBreakStaleLock: async file => {
    await backupSafePath(file);
    const lock = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!Number.isSafeInteger(lock.pid) || lock.pid <= 1) return false;
    try { process.kill(lock.pid, 0); return false; }
    catch (error) { return error.code === 'ESRCH'; }
  },
};

const writePrivate = (file, value, validate = async () => {}) => writeAtomicJson(file, value, {
  validateTemporary: async temporary => { await fs.chmod(temporary, 0o600); await validate(); },
});

// v2.6 checks this sibling transaction before and after taking writer locks.
async function fenceLegacyWorkspace(root, sourceIdentity) {
  const file = legacyMigrationFenceFile(root);
  await backupSafePath(file);
  let record = readLegacyMigrationFence(root);
  if (record && record.sourceIdentity !== sourceIdentity) throw fail('MIGRATION_SOURCE_LOCATION_CHANGED');
  if (!record) {
    await fs.mkdir(path.dirname(file), { mode: 0o700 });
    record = { schemaVersion: 1, owner: 'paperecho-restore', kind: 'historical-migration-fence',
      operationId: randomUUID(), targetKey: restoreTargetKey(root), oldIdentity: sourceIdentity, sourceIdentity };
  }
  if (record.state !== 'PREPARED') await writePrivate(file, { ...record, state: 'PREPARED' });
  if (inspectRestoreTransaction(root).state !== 'PREPARED') throw fail('MIGRATION_LEGACY_FENCE_INVALID');
}

async function releaseLegacyWorkspace(root, sourceIdentity) {
  const record = readLegacyMigrationFence(root);
  if (!record || record.sourceIdentity !== sourceIdentity) throw fail('MIGRATION_LEGACY_FENCE_LOST');
  if (record.state !== 'ROLLED_BACK') await writePrivate(legacyMigrationFenceFile(root), { ...record, state: 'ROLLED_BACK' });
  if (inspectRestoreTransaction(root).blocking) throw fail('MIGRATION_LEGACY_FENCE_INVALID');
}

export async function switchHistoricalWorkspace({
  selection, sourceRoot, input, password, rollback = false, env = process.env, confirmQuiescent = false,
  checkpoint = async () => {}, workbenchStatus = launchControlCenter,
} = {}) {
  if (!confirmQuiescent) throw fail('MIGRATION_QUIESCENCE_CONFIRMATION_REQUIRED');
  const paths = resolveRuntimePaths({ env });
  const current = readMigrationSelection(selection);
  const oldRoot = current.record.sourceRoot || sourceRoot;
  if (!path.isAbsolute(oldRoot || '') || oldRoot !== path.resolve(oldRoot) || sourceRoot && sourceRoot !== oldRoot) throw fail('MIGRATION_SOURCE_LOCATION_INVALID');
  const container = path.dirname(selection);
  for (const [a, b] of [[container, oldRoot], [oldRoot, container]]) {
    const value = path.relative(a.normalize('NFC').toLowerCase(), b.normalize('NFC').toLowerCase());
    if (!value || value !== '..' && !value.startsWith('..' + path.sep) && !path.isAbsolute(value)) throw fail('MIGRATION_SOURCE_TARGET_OVERLAP');
  }
  await backupSafePath(oldRoot);
  const old = await fs.lstat(oldRoot);
  if (!old.isDirectory()) throw fail('MIGRATION_SOURCE_LOCATION_INVALID');
  const cleanEnvironment = root => ({
    PAPERECHO_APPLICATION_ROOT: paths.applicationRoot, PAPERECHO_RESOURCE_ROOT: paths.resourceRoot,
    PAPERECHO_LAYOUT: 'installed', PAPERECHO_DATA_ROOT: root, PAPERECHO_SKIP_DOTENV: '1',
  });
  const sourceEnv = cleanEnvironment(oldRoot);
  const source = await resolveApplicationRuntimeContext({ env: sourceEnv, readOnly: true, historical: true });
  const proveSourceIdle = async () => {
    await ensureWritersIdle(oldRoot, source);
    await ensureWorkbenchIdle(source, workbenchStatus);
  };
  await proveSourceIdle();

  const authorityFile = migrationAuthorityFile(oldRoot);
  const authorityDirectory = path.dirname(authorityFile);
  await backupSafePath(authorityDirectory);
  try { await fs.mkdir(authorityDirectory, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  readMigrationAuthority(oldRoot); // Validate private directory even before its first record.
  return withAtomicJsonLock(authorityFile, async () => {
    const { record, target } = readMigrationSelection(selection);
    if (record.sourceRoot && record.sourceRoot !== oldRoot) throw fail('MIGRATION_SOURCE_LOCATION_CHANGED');
    const authority = readMigrationAuthority(oldRoot);
    if (authority?.state === 'active' && authority.selection !== selection) throw fail('MIGRATION_SOURCE_ALREADY_ACTIVE');
    if (authority && authority.sourceIdentity !== identity(old)) throw fail('MIGRATION_SOURCE_LOCATION_CHANGED');
    const destination = rollback ? 'rolled-back' : 'active';
    const repeated = record.state === destination;
    const abortPrepared = rollback && record.state === 'prepared' && record.sourceRoot === oldRoot && authority?.state !== 'active';
    if (!repeated && !abortPrepared && (rollback ? record.state !== 'active' : record.state !== 'prepared')) throw fail('MIGRATION_SELECTION_TRANSITION_INVALID');
    const verifySource = async () => new BackupService({ context: source, env: sourceEnv }).withVerifiedContents({ input, password }, async manifest => {
      if (sha256(Buffer.from(JSON.stringify(manifest))) !== record.manifestSha256) throw fail('MIGRATION_BACKUP_MISMATCH');
      source.backupInputs = manifest.roots.inputs.map(name => path.join(oldRoot, name));
      await new BackupService({ context: source, env: sourceEnv }).verifyData({ input, password });
      return manifest;
    }, false);
    const result = { schemaVersion: 1, status: destination, selection, preservedWorkspace: target };
    const supplementAdmissions = async () => {
      const manifest = await verifySource();
      if (manifest.mode === 'local') return;
      const active = await resolveApplicationRuntimeContext({ env: cleanEnvironment(target), readOnly: true, historical: true });
      const { ReviewQueryService } = await import('../lib/control_review_query_service.mjs');
      const state = await new ReviewQueryService({ root: target, context: active }).readAdmissionState(manifest.mode);
      if (state.historicalImport?.version === 1 && state.historicalImport.manifestSha256 === record.manifestSha256) return;
      await ensureWorkbenchIdle(active, workbenchStatus);
      // The source authority lock excludes a concurrent cutover. The admissions
      // owner serializes its own update with any writer that was already admitted.
      await ensureWritersIdle(target, active);
      await proveSourceIdle();
      await persistHistoricalFeedbackAdmissions({ manifest, manifestSha256: record.manifestSha256,
        source: { ...source, workspaceRoot: oldRoot }, destination: active });
    };
    if (repeated || abortPrepared) {
      if (repeated && !rollback) await supplementAdmissions();
      else await verifySource();
      if (rollback && (repeated || readLegacyMigrationFence(oldRoot))) await releaseLegacyWorkspace(oldRoot, identity(old));
      return abortPrepared ? { ...result, status: 'aborted' } : result;
    }
    const commit = async (revision, beforePublish = async () => {}, historySha256 = authority?.historySha256) => {
      await writePrivate(authorityFile, {
        schemaVersion: 1, state: destination, revision, selection, sourceRoot: oldRoot,
        sourceIdentity: identity(old), manifestSha256: record.manifestSha256, targetIdentity: record.targetIdentity,
        ...(historySha256 && { historySha256 }),
      }, async () => {
        await checkpoint('before-selection-commit');
        if (identity(await fs.lstat(oldRoot)) !== identity(old)) throw fail('MIGRATION_SOURCE_LOCATION_CHANGED');
        if (inspectRestoreTransaction(oldRoot).state !== 'PREPARED') throw fail('MIGRATION_LEGACY_FENCE_LOST');
        await proveSourceIdle();
        await beforePublish();
      });
    };
    await checkpoint('before-switch');
    if (rollback) {
      const active = await resolveApplicationRuntimeContext({ env: cleanEnvironment(target), readOnly: true, historical: true });
      await ensureWorkbenchIdle(active, workbenchStatus);
      await withAtomicJsonLock(selection, async () => {
        await ensureWritersIdle(target, active);
        await verifySource();
        await commit(authority.revision, () => ensureWritersIdle(target, active));
      }, staleLockPolicy);
      await releaseLegacyWorkspace(oldRoot, identity(old));
    } else {
      await withAtomicJsonLock(selection, async () => {
        const prepared = await prepareHistoricalWorkspace({ input, password, target: container, env });
        if (prepared.status !== 'prepared' || prepared.selection !== selection) throw fail('MIGRATION_PREPARED_NOT_VERIFIED');
        const revision = (authority?.revision || 0) + 1;
        await writePrivate(selection, { ...record, revision, sourceRoot: oldRoot, sourceIdentity: identity(old) });
        await checkpoint('after-candidate-bound');
        await verifySource();
        await fenceLegacyWorkspace(oldRoot, identity(old));
        await proveSourceIdle();
        await verifySource();
        const runs = [];
        await inspectStartupRecovery({ runRoot: source.runRoot, researchRoot: source.researchRoot,
          dataRoots: [source.projectRoot, source.reviewRoot] }, { onVerifiedHistoricalRun: run => runs.push(run) });
        const proof = { schemaVersion: 1, runRoot: path.relative(oldRoot, source.runRoot), runs };
        const bytes = Buffer.from(JSON.stringify(proof));
        if (bytes.length > 64000) throw fail('MIGRATION_HISTORY_PROOF_LIMIT');
        await writePrivate(path.join(container, migrationHistoricalRunsName), proof);
        await commit(revision, verifySource, sha256(bytes));
      }, staleLockPolicy);
      await supplementAdmissions();
    }
    return result;
  }, staleLockPolicy);
}
