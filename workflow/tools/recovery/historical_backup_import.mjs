import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { BackupService, backupSafePath, readBackupFile } from '../lib/backup_service.mjs';
import { BACKUP_LIMITS, sha256 } from '../lib/backup_format.mjs';
import { boundedDirectory, readBoundedJson, withAtomicJsonLock } from '../lib/atomic_json.mjs';
import { resolveRuntimePaths } from '../lib/runtime_config.mjs';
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
    if (name.split('/').some(segment => segment === receiptName || /(?:\.lock|\.lease\.json|\.tmp|\.claim(?:\.json)?)$/.test(segment))) {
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

export async function historicalBackupImport({ input, password, target = '', env = process.env, signal } = {}) {
  if (!path.isAbsolute(input || '')) throw fail('HISTORY_INPUT_PATH_REQUIRED');
  input = path.resolve(input);
  return new BackupService().withVerifiedContents({ input, password, signal }, async (manifest, contents) => {
    const plan = checkedPlan(manifest, contents);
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
    const archived = path.join(target, archiveName);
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
        await verifyArchive(archived, manifest, plan);
        return result('already_archived');
      }
      const space = await fs.statfs(parent, { bigint: true });
      if (space.bavail * space.bsize < BigInt(manifest.totalBytes) + 1048576n) throw fail('HISTORY_DISK_SPACE_REQUIRED');
      signal?.throwIfAborted();
      // Each retry uses a new private staging directory. The earlier incomplete
      // attempt remains available for inspection without any overwrite.
      const stage = await fs.mkdtemp(path.join(target, '.import-'));
      const stageIdentity = await privateDirectory(stage);
      for (const file of manifest.files) {
        signal?.throwIfAborted();
        await privateDirectory(stage, stageIdentity);
        const destination = path.join(stage, file.path);
        await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
        await backupSafePath(destination);
        await writeExclusive(destination, contents.get(file.path));
      }
      const receipt = { schemaVersion: 1, status: 'restored-history-only', workflowAllowed: false, requiresStateReview: true,
        manifestSha256: plan.manifestSha256, reactivateClaims: false, purpose: 'historical-import' };
      await writeExclusive(path.join(stage, receiptName), JSON.stringify(receipt) + '\n');
      await verifyArchive(stage, manifest, plan);
      signal?.throwIfAborted();
      const currentParent = await checkParent(parent);
      if (currentParent.dev !== parentIdentity.dev || currentParent.ino !== parentIdentity.ino) throw fail('HISTORY_TARGET_CHANGED');
      await privateDirectory(target, targetIdentity);
      await privateDirectory(stage, stageIdentity);
      if (await statIfPresent(archived)) throw fail('HISTORY_TARGET_EXISTS');
      // Publication is inside the reserved private container on one volume.
      await fs.rename(stage, archived);
      return result('archived');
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
