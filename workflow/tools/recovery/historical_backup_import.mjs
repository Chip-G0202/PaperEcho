import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { BackupService, backupSafePath, readBackupFile } from '../lib/backup_service.mjs';
import { BACKUP_LIMITS, sha256 } from '../lib/backup_format.mjs';
import { boundedDirectory, readBoundedJson, withAtomicJsonLock, writeAtomicJson } from '../lib/atomic_json.mjs';
import { resolveRuntimePaths } from '../lib/runtime_config.mjs';
import { convertHistoricalWorkspace } from './historical_workspace_conversion.mjs';
import { migrationWorkspaceName, migrationSelectionName, migrationFactsName, readMigrationSelection } from './workspace_migration_selection.mjs';
import { secureCredentialFile } from '../lib/credential_file_security.mjs';

const execute = promisify(execFile);
const archiveName = 'snapshot';
const receiptName = '.paperecho-restore.json';
const fail = code => Object.assign(new Error(code), { code });

function includes(root, file) {
  // APFS can be case-insensitive. Conservative folding also refuses spelling
  // variants on case-sensitive volumes rather than enabling a nested target.
  const relative = path.relative(root.normalize('NFC').toLowerCase(), file.normalize('NFC').toLowerCase());
  return !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative);
}

async function statIfPresent(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function checkedPlan(manifest, contents) {
  const names = new Set(manifest.files.map(file => file.path.toLowerCase()));
  for (const name of names) {
    if (name.split('/').some(segment => [receiptName, migrationFactsName].includes(segment) || /(?:\.lock|\.lease\.json|\.tmp|\.claim(?:\.json)?)$/.test(segment))) {
      throw fail('HISTORY_ACTIVE_STATE_UNSAFE');
    }
    let parent = path.posix.dirname(name);
    while (parent !== '.') {
      if (names.has(parent)) throw fail('HISTORY_PATH_CONFLICT');
      parent = path.posix.dirname(parent);
    }
  }
  const config = JSON.parse(contents.get(manifest.configEntry).toString('utf8'));
  return {
    schemaVersion: 1,
    type: 'historical-import',
    archiveContract: manifest.restoreContract,
    releaseLine: manifest.product.releaseLine,
    configSchemaVersion: config.schemaVersion,
    sourceLayout: manifest.layout,
    sourceMode: manifest.mode,
    files: manifest.files.length,
    bytes: manifest.totalBytes,
    owners: manifest.ownerInventory,
    externalCredentialCount: manifest.externalSecrets.length,
    manifestSha256: sha256(Buffer.from(JSON.stringify(manifest))),
    workflowAllowed: false,
  };
}

async function checkParent(parent) {
  await backupSafePath(parent);
  const stat = await fs.lstat(parent);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o022) throw fail('HISTORY_TARGET_PARENT_UNSAFE');
  // POSIX mode cannot describe macOS ACL entries that grant additional access.
  const { stdout } = await execute('/bin/ls', ['-dle', parent], { env: { LC_ALL: 'C' }, timeout: 3000, maxBuffer: 4096 });
  if (!/^d[\w-]{9}[ @]/.test(stdout) || /^\s*\d+: /m.test(stdout)) throw fail('HISTORY_TARGET_PARENT_ACL_UNVERIFIED');
  return stat;
}

async function privateDirectory(file, identity) {
  await backupSafePath(file);
  const stat = await fs.lstat(file);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077
      || identity && (stat.dev !== identity.dev || stat.ino !== identity.ino)) throw fail('HISTORY_TARGET_CHANGED');
  return stat;
}

async function writeExclusive(file, contents) {
  const handle = await fs.open(file, 'wx', 0o600);
  try { await handle.writeFile(contents); await handle.sync(); }
  finally { await handle.close(); }
}

async function verifyArchive(root, manifest, plan) {
  await privateDirectory(root);
  const markers = new Set(manifest.files.map(file => file.path));
  for (const file of manifest.files) {
    const destination = path.join(root, file.path);
    await backupSafePath(destination);
    const bytes = await readBackupFile(destination, BACKUP_LIMITS.fileBytes);
    try { if (bytes.length !== file.size || sha256(bytes) !== file.sha256) throw fail('HISTORY_READBACK_MISMATCH'); }
    finally { bytes.fill(0); }
    if (file.path === '.env') await secureCredentialFile(destination, { checkOnly: true });
  }
  const visit = async directory => {
    for (const entry of await boundedDirectory(directory, BACKUP_LIMITS.files)) {
      const child = path.join(directory, entry.name);
      if (entry.isDirectory()) { await privateDirectory(child); await visit(child); }
      else if (path.relative(root, child) !== receiptName && !markers.has(path.relative(root, child))) throw fail('HISTORY_UNEXPECTED_FILE');
    }
  };
  await visit(root);
  const receipt = await readBoundedJson(root, path.join(root, receiptName));
  if (receipt?.manifestSha256 !== plan.manifestSha256 || receipt?.status !== 'restored-history-only'
      || receipt?.workflowAllowed !== false || receipt?.reactivateClaims !== false || receipt?.purpose !== 'historical-import') throw fail('HISTORY_RECEIPT_MISMATCH');
}

export const historicalBackupImport = options => importVerifiedBackup(options, false);
export const prepareHistoricalWorkspace = options => importVerifiedBackup(options, true);

async function importVerifiedBackup({ input, password, target = '', env = process.env, signal, checkpoint = async () => {} } = {}, convert) {
  if (!path.isAbsolute(input || '')) throw fail('HISTORY_INPUT_PATH_REQUIRED');
  input = path.resolve(input);
  return new BackupService().withVerifiedContents({ input, password, signal }, async (manifest, contents) => {
    const plan = checkedPlan(manifest, contents);
    if (convert && !target) throw fail('MIGRATION_TARGET_REQUIRED');
    if (!target) return { ...plan, status: 'verified_archive' };
    // Windows continues to require the existing NTFS/DACL-backed restore path.
    if (process.platform !== 'darwin') throw fail('HISTORY_IMPORT_PLATFORM_UNVERIFIED');
    if (!path.isAbsolute(target) || target !== path.resolve(target) || target === path.dirname(target)) throw fail('HISTORY_TARGET_UNSAFE');
    const paths = resolveRuntimePaths({ env });
    if ([paths.applicationRoot, ...(paths.layout === 'dev' ? [] : [paths.userDataRoot, paths.cacheRoot]), input]
      .some(root => includes(target, root) || includes(root, target))) throw fail('HISTORY_TARGET_OVERLAP');
    const parent = path.dirname(target);
    const parentIdentity = await checkParent(parent);
    await backupSafePath(target);
    const archived = path.join(target, convert ? migrationWorkspaceName : archiveName);
    const selectionFile = path.join(target, migrationSelectionName);
    const result = status => ({ ...plan, status, archiveRoot: archived, reactivatedClaims: false });
    const transactionFile = path.join(target, 'archive-import.json');
    let targetIdentity;
    if (await statIfPresent(target)) {
      targetIdentity = await privateDirectory(target);
      const known = await readBoundedJson(target, transactionFile, { maxBytes: 4096 });
      if (known?.schemaVersion !== 1 || known?.manifestSha256 !== plan.manifestSha256
          || known?.dev !== targetIdentity.dev || known?.ino !== targetIdentity.ino) throw fail('HISTORY_TARGET_EXISTS');
    } else {
      signal?.throwIfAborted();
      // Exclusive container reservation; unrelated existing targets always win.
      try { await fs.mkdir(target, { mode: 0o700 }); }
      catch (error) { if (error.code === 'EEXIST') throw fail('HISTORY_TARGET_EXISTS'); throw error; }
      targetIdentity = await privateDirectory(target);
      await writeExclusive(transactionFile, JSON.stringify({ schemaVersion: 1, manifestSha256: plan.manifestSha256,
        dev: targetIdentity.dev, ino: targetIdentity.ino }) + '\n');
    }
    return withAtomicJsonLock(transactionFile, async () => {
      await privateDirectory(target, targetIdentity);
      if (await statIfPresent(archived)) {
        if (!convert) {
          await verifyArchive(archived, manifest, plan);
          return result('already_archived');
        }
        if (!await statIfPresent(selectionFile)) {
          // A crash after publish but before selection cannot activate a workspace.
          await validatePrepared(archived, manifest, plan);
          await createSelection(archived, selectionFile, plan);
        }
        const { record } = readMigrationSelection(selectionFile);
        if (record.manifestSha256 !== plan.manifestSha256) throw fail('MIGRATION_SELECTION_INVALID');
        if (record.state === 'prepared') await validatePrepared(archived, manifest, plan);
        return { ...plan, status: record.state, workspace: archived, selection: selectionFile };
      }
      const space = await fs.statfs(parent, { bigint: true });
      if (space.bavail * space.bsize < BigInt(manifest.totalBytes) + 1048576n) throw fail('HISTORY_DISK_SPACE_REQUIRED');
      signal?.throwIfAborted();
      // Each retry uses a new private staging directory. The earlier incomplete
      // attempt remains available for inspection without any overwrite.
      const stage = await fs.mkdtemp(path.join(target, '.import-'));
      const stageIdentity = await privateDirectory(stage);
      const receipt = { schemaVersion: 1, status: 'restored-history-only', workflowAllowed: false, requiresStateReview: true,
        manifestSha256: plan.manifestSha256, reactivateClaims: false, purpose: 'historical-import' };
      await writeExclusive(path.join(stage, receiptName), JSON.stringify(receipt) + '\n');
      for (const file of manifest.files) {
        signal?.throwIfAborted();
        await privateDirectory(stage, stageIdentity);
        const destination = path.join(stage, file.path);
        await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
        await backupSafePath(destination);
        await writeExclusive(destination, contents.get(file.path));
      }
      await verifyArchive(stage, manifest, plan);
      let evidence;
      if (convert) {
        evidence = await convertHistoricalWorkspace({ stage, manifest, signal, checkpoint });
        await writeAtomicJson(path.join(stage, receiptName), { ...receipt, purpose: 'workspace-migration', evidenceSha256: sha256(Buffer.from(JSON.stringify(evidence))) }, { validateTemporary: file => fs.chmod(file, 0o600) });
        await validatePrepared(stage, manifest, plan);
        await checkpoint('before-publish');
      }
      signal?.throwIfAborted();
      const currentParent = await checkParent(parent);
      if (currentParent.dev !== parentIdentity.dev || currentParent.ino !== parentIdentity.ino) throw fail('HISTORY_TARGET_CHANGED');
      await privateDirectory(target, targetIdentity);
      await privateDirectory(stage, stageIdentity);
      if (await statIfPresent(archived)) throw fail('HISTORY_TARGET_EXISTS');
      // Publication is inside the reserved private container on one volume.
      await fs.rename(stage, archived);
      if (!convert) return result('archived');
      await checkpoint('after-publish');
      await createSelection(archived, selectionFile, plan);
      return { ...plan, status: 'prepared', workspace: archived, selection: selectionFile, evidence };
    }, {
      timeoutMs: 1500, staleMs: 1000,
      canBreakStaleLock: async file => {
        const existing = await readBoundedJson(target, file, { maxBytes: 4096 });
        if (!Number.isSafeInteger(existing?.pid) || existing.pid <= 0) return false;
        try { process.kill(existing.pid, 0); return false; }
        catch (error) { return error.code === 'ESRCH'; }
      },
    });

  });
}

async function validatePrepared(root, manifest, plan) {
  await privateDirectory(root);
  const receipt = await readBoundedJson(root, path.join(root, receiptName));
  const facts = await readBoundedJson(root, path.join(root, migrationFactsName));
  if (receipt?.purpose !== 'workspace-migration' || receipt.manifestSha256 !== plan.manifestSha256 || !facts
      || receipt.evidenceSha256 !== sha256(Buffer.from(JSON.stringify(facts)))) throw fail('MIGRATION_PREPARED_EVIDENCE_MISSING');
  const allowed = new Set([...manifest.files.map(file => file.path), receiptName, migrationFactsName]);
  if (facts.feedbackAdmissions) {
    const file = path.posix.join(manifest.roots.review, `feedback-admissions-${manifest.mode}.json`);
    if (facts.feedbackAdmissions.path !== file) throw fail('MIGRATION_PREPARED_DATA_CHANGED');
    const state = await readBoundedJson(root, path.join(root, file), { maxBytes: BACKUP_LIMITS.fileBytes });
    if (!state || sha256(Buffer.from(JSON.stringify(state))) !== facts.feedbackAdmissions.sha256) throw fail('MIGRATION_PREPARED_DATA_CHANGED');
    allowed.add(file);
  }
  const legacy = manifest.configEntry + (facts.configBefore < 3 ? '.legacy-backup' : `.v${facts.configBefore}-backup`);
  if (!allowed.has(legacy)) {
    const original = await readBoundedJson(root, path.join(root, legacy), { maxBytes: BACKUP_LIMITS.fileBytes });
    if (original) {
      if (sha256(Buffer.from(JSON.stringify(original))) !== facts.originalConfigSha256) throw fail('MIGRATION_PREPARED_DATA_CHANGED');
      allowed.add(legacy);
    }
  }
  const directories = new Set();
  for (const file of allowed) {
    for (let directory = path.dirname(file); directory !== '.'; directory = path.dirname(directory)) directories.add(directory);
  }
  const visit = async directory => {
    for (const entry of await boundedDirectory(directory, BACKUP_LIMITS.files)) {
      const child = path.join(directory, entry.name);
      const relative = path.relative(root, child);
      if (entry.isDirectory()) {
        if (!directories.has(relative)) throw fail('MIGRATION_PREPARED_UNEXPECTED_FILE');
        await privateDirectory(child);
        await visit(child);
      } else if (!entry.isFile() || !allowed.has(relative)) throw fail('MIGRATION_PREPARED_UNEXPECTED_FILE');
    }
  };
  await visit(root);
  for (const file of manifest.files) {
    if (file.path === facts.feedbackAdmissions?.path) continue;
    const target = path.join(root, file.path);
    await backupSafePath(target);
    const bytes = await readBackupFile(target, BACKUP_LIMITS.fileBytes);
    try {
      const observed = file.path === manifest.configEntry ? sha256(Buffer.from(JSON.stringify(JSON.parse(bytes)))) : sha256(bytes);
      const expected = file.path === manifest.configEntry ? facts.canonicalConfigSha256 : file.sha256;
      if (observed !== expected) throw fail('MIGRATION_PREPARED_DATA_CHANGED');
    } finally { bytes.fill(0); }
  }
}

async function createSelection(workspace, selectionFile, plan) {
  const target = await privateDirectory(workspace);
  await writeAtomicJson(selectionFile, { schemaVersion: 1, state: 'prepared', revision: 0,
    manifestSha256: plan.manifestSha256, targetIdentity: `${target.dev}:${target.ino}` }, {
    validateTemporary: file => fs.chmod(file, 0o600),
  });
}
