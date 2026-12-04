import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { restoreTargetKey, restoreTransactionRoot } from './restore_transaction_status.mjs';

export const migrationSelectionName = 'workspace-selection.json';
export const migrationWorkspaceName = 'prepared-workspace';
export const migrationFactsName = '.paperecho-migration-facts.json';
export const migrationHistoricalRunsName = 'verified-historical-runs.json';
export const migrationReceiptName = '.paperecho-restore.json';
const fail = code => Object.assign(new Error(code), { code });

function privateStat(file, directory = false) {
  const stat = fs.lstatSync(file);
  if (fs.realpathSync(file) !== file || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
      || process.platform !== 'darwin' || stat.uid !== process.getuid() || stat.mode & 0o077) throw fail('MIGRATION_SELECTION_PATH_UNSAFE');
  return stat;
}

// One persistent authority per canonical source location. Candidate paths and
// backup hashes are deliberately excluded from the key. The source is read-only
// for this protocol, including its lock and transaction files.
export function migrationAuthorityFile(sourceRoot) {
  const source = fs.realpathSync(sourceRoot);
  if (source !== sourceRoot || path.dirname(source) === source) throw fail('MIGRATION_SOURCE_LOCATION_INVALID');
  const key = createHash('sha256').update(source.normalize('NFC')).digest('hex');
  return path.join(path.dirname(source), '.paperecho-migrations', key + '.json');
}

export function readMigrationAuthority(sourceRoot) {
  const file = migrationAuthorityFile(sourceRoot);
  try {
    privateStat(path.dirname(file), true);
    if (privateStat(file).size > 8192) throw fail('MIGRATION_AUTHORITY_INVALID');
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (record.schemaVersion !== 1 || !['active', 'rolled-back'].includes(record.state) ||
        !Number.isSafeInteger(record.revision) || record.revision < 1 ||
        !path.isAbsolute(record.selection || '') || record.sourceRoot !== sourceRoot ||
        !/^[a-f0-9]{64}$/.test(record.manifestSha256 || '') ||
        record.historySha256 !== undefined && !/^[a-f0-9]{64}$/.test(record.historySha256) ||
        typeof record.sourceIdentity !== 'string' || typeof record.targetIdentity !== 'string') {
      throw fail('MIGRATION_AUTHORITY_INVALID');
    }
    return record;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export const legacyMigrationFenceFile = source => path.join(restoreTransactionRoot(source), 'status.json');

export function readLegacyMigrationFence(sourceRoot) {
  const file = legacyMigrationFenceFile(sourceRoot);
  try { privateStat(path.dirname(file), true); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (privateStat(file).size > 8192) throw fail('MIGRATION_LEGACY_FENCE_INVALID');
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (record.schemaVersion !== 1 || record.owner !== 'paperecho-restore' ||
      record.kind !== 'historical-migration-fence' || record.targetKey !== restoreTargetKey(sourceRoot) ||
      record.oldIdentity !== record.sourceIdentity ||
      !/^[a-f0-9-]{36}$/.test(record.operationId || '') ||
      !['PREPARED', 'ROLLED_BACK'].includes(record.state)) throw fail('MIGRATION_LEGACY_FENCE_INVALID');
  return record;
}

export function readMigrationSelection(file) {
  if (!path.isAbsolute(file || '') || file !== path.resolve(file) || path.basename(file) !== migrationSelectionName) throw fail('MIGRATION_SELECTION_PATH_UNSAFE');
  const container = path.dirname(file);
  privateStat(container, true);
  const stat = privateStat(file);
  if (stat.size > 8192) throw fail('MIGRATION_SELECTION_INVALID');
  const descriptor = JSON.parse(fs.readFileSync(file, 'utf8'));
  const target = path.join(container, migrationWorkspaceName);
  const targetStat = privateStat(target, true);
  if (descriptor.schemaVersion !== 1 || descriptor.state !== 'prepared' ||
      !Number.isSafeInteger(descriptor.revision) || descriptor.revision < 0 || !/^[a-f0-9]{64}$/.test(descriptor.manifestSha256 || '') ||
      descriptor.targetIdentity !== `${targetStat.dev}:${targetStat.ino}`) throw fail('MIGRATION_SELECTION_INVALID');
  const marker = path.join(target, migrationReceiptName);
  if (privateStat(marker).size > 8192) throw fail('MIGRATION_SELECTION_INVALID');
  const receipt = JSON.parse(fs.readFileSync(marker, 'utf8'));
  if (receipt?.purpose !== 'workspace-migration' || receipt?.manifestSha256 !== descriptor.manifestSha256) throw fail('MIGRATION_SELECTION_INVALID');
  if (!descriptor.sourceRoot) {
    if (descriptor.revision !== 0 || descriptor.sourceIdentity) throw fail('MIGRATION_SELECTION_INVALID');
    return { record: descriptor, target };
  }
  if (!path.isAbsolute(descriptor.sourceRoot) || descriptor.revision < 1) throw fail('MIGRATION_SELECTION_INVALID');
  const source = fs.lstatSync(descriptor.sourceRoot);
  if (!source.isDirectory() || descriptor.sourceIdentity !== `${source.dev}:${source.ino}`) throw fail('MIGRATION_SOURCE_LOCATION_CHANGED');
  const authority = readMigrationAuthority(descriptor.sourceRoot);
  if (!authority || authority.selection !== file || authority.revision !== descriptor.revision) {
    const state = authority?.revision >= descriptor.revision ? 'superseded' : 'prepared';
    return { record: { ...descriptor, state }, target };
  }
  for (const key of ['sourceIdentity', 'targetIdentity', 'manifestSha256']) {
    if (authority[key] !== descriptor[key]) throw fail('MIGRATION_AUTHORITY_INVALID');
  }
  if (authority.state === 'active') {
    const fence = readLegacyMigrationFence(descriptor.sourceRoot);
    if (fence?.state !== 'PREPARED' || fence.sourceIdentity !== descriptor.sourceIdentity) throw fail('MIGRATION_LEGACY_FENCE_LOST');
  }
  return { record: { ...descriptor, state: authority.state }, target };
}

export function activeMigrationWorkspace(directory) {
  const marker = path.join(directory, migrationReceiptName);
  let stat;
  try { stat = fs.lstatSync(marker); }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false; throw error; }
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8192) throw fail('MIGRATION_SELECTION_INVALID');
  const receipt = JSON.parse(fs.readFileSync(marker, 'utf8'));
  if (receipt.purpose !== 'workspace-migration') return false;
  assertActiveMigratedWorkspace(directory, receipt);
  return true;
}

export function assertActiveMigratedWorkspace(directory, receipt) {
  let selection;
  try { selection = readMigrationSelection(path.join(path.dirname(directory), migrationSelectionName)); }
  catch (error) {
    if (error.code === 'ENOENT') throw fail('MIGRATION_WORKSPACE_NOT_SELECTED');
    throw error;
  }
  if (selection.target !== directory || selection.record.manifestSha256 !== receipt.manifestSha256 || selection.record.state !== 'active') {
    throw fail('MIGRATION_WORKSPACE_NOT_SELECTED');
  }
  const lock = path.join(path.dirname(directory), migrationSelectionName + '.lock');
  try { fs.lstatSync(lock); }
  catch (error) { if (error.code === 'ENOENT') return selection; throw error; }
  throw fail('MIGRATION_WORKSPACE_TRANSITION_IN_PROGRESS');
}

// The proof is beside the candidate and authenticated by the active authority.
// Matching terminal files are history only; unknown or changed runs stay in recovery.
export function readVerifiedHistoricalRuns(runRoot) {
  const empty = new Map();
  for (let directory = runRoot; ; directory = path.dirname(directory)) {
    if (activeMigrationWorkspace(directory)) {
      const selection = path.join(path.dirname(directory), migrationSelectionName);
      const { record } = readMigrationSelection(selection);
      const authority = readMigrationAuthority(record.sourceRoot);
      if (!authority.historySha256) return empty;
      const file = path.join(path.dirname(directory), migrationHistoricalRunsName);
      if (privateStat(file).size > 65536) throw fail('MIGRATION_HISTORY_PROOF_INVALID');
      const proof = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (createHash('sha256').update(JSON.stringify(proof)).digest('hex') !== authority.historySha256 ||
          proof.schemaVersion !== 1 || !Array.isArray(proof.runs)) throw fail('MIGRATION_HISTORY_PROOF_INVALID');
      if (path.resolve(directory, proof.runRoot) !== runRoot) return empty;
      return new Map(proof.runs.map(item => [item.runId, item.sha256]));
    }
    if (directory === path.dirname(directory)) return null;
  }
}
