import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { readBoundedJson, readBoundedBytes, boundedDirectory, writeAtomicJson, withAtomicJsonLock } from './atomic_json.mjs';
import { secureCredentialFile } from './credential_file_security.mjs';
import { resolveRuntimePaths, assertRuntimeDataPath, workbenchLeaseRoot } from './runtime_config.mjs';
import { activeMigrationWorkspace, readMigrationSelection } from '../recovery/workspace_migration_selection.mjs';
import { inspectRestoreTransaction } from '../recovery/restore_transaction_status.mjs';

const fail = code => { throw Object.assign(new Error(code), { code }); };
const contains = (parent, child) => { const r = path.relative(parent, child); return !r.startsWith('..') && !path.isAbsolute(r); };
export function startupLocationFile(env, { platform = process.platform, homeDir = env.HOME || os.homedir() } = {}) {
  if (platform === 'darwin') {
    if (!path.isAbsolute(homeDir)) fail('STARTUP_HOME_REQUIRED');
    return path.join(homeDir, 'Library', 'Application Support', 'PaperEcho', '.startup', 'location.json');
  }
  if (platform !== 'win32' || !path.isAbsolute(env.LOCALAPPDATA || '')) fail('STARTUP_LOCAL_APPDATA_REQUIRED');
  return path.join(env.LOCALAPPDATA, 'PaperEcho', 'startup', 'location.json');
}
export const explicitStartupLocation = env => Boolean(env.PAPERECHO_LAYOUT || env.PAPERECHO_DATA_ROOT || env.PAPERECHO_WORKSPACE_ID || env.PAPERECHO_CACHE_ROOT);
function validateTarget(applicationRoot, env, target, platform) {
  const paths = resolveRuntimePaths({ applicationRoot, env: { ...env, PAPERECHO_LAYOUT: 'installed', PAPERECHO_DATA_ROOT: target } });
  assertRuntimeDataPath(paths, paths.userDataRoot);
  const recordRoot = path.dirname(startupLocationFile(env, { platform }));
  if (contains(paths.userDataRoot, recordRoot) || contains(recordRoot, paths.userDataRoot)) fail('STARTUP_RECORD_BOUNDARY');
  return paths;
}
// Called by the shared packaged bootstrap before preparing any data/cache/log owner.
export async function resolveStartupEnvironment({ applicationRoot, env, platform = process.platform }) {
  if (env.PAPERECHO_WORKSPACE_SELECTION) {
    if (platform !== 'darwin' || explicitStartupLocation(env)) fail('MIGRATION_SELECTION_CONFLICT');
    const { record, target } = readMigrationSelection(env.PAPERECHO_WORKSPACE_SELECTION);
    if (record.state === 'rolled-back') fail('MIGRATION_ROLLED_BACK_USE_PREVIOUS_VERSION');
    if (record.state !== 'active') fail('MIGRATION_WORKSPACE_NOT_SELECTED');
    const root = target;
    activeMigrationWorkspace(root);
    const selected = { ...env, PAPERECHO_LAYOUT: 'installed', PAPERECHO_DATA_ROOT: root };
    delete selected.PAPERECHO_WORKSPACE_SELECTION;
    const paths = resolveRuntimePaths({ applicationRoot, env: selected });
    assertRuntimeDataPath(paths, root);
    return selected;
  }
  if (!['darwin', 'win32'].includes(platform) || explicitStartupLocation(env) || env.PAPERECHO_CONFIG) return { ...env };
  const file = startupLocationFile(env, { platform });
  assertRuntimeDataPath({ layout: 'installed', userDataRoot: path.dirname(file) }, file);
  const bytes = await readBoundedBytes(path.dirname(file), file, { maxBytes: 4096 });
  if (bytes === null) return { ...env };
  await secureCredentialFile(file, { checkOnly: true });
  let record;
  try { record = JSON.parse(bytes.toString('utf8')); } catch { fail('STARTUP_RECORD_INVALID'); }
  if (record.schemaVersion !== 1 || Object.keys(record).sort().join(',') !== 'dataRoot,schemaVersion' || typeof record.dataRoot !== 'string') fail('STARTUP_RECORD_INVALID');
  const paths = validateTarget(applicationRoot, env, record.dataRoot, platform);
  // A removed target is not a fresh workspace: never silently recreate it.
  const target = await fs.lstat(paths.userDataRoot).catch(error => {
    if (error.code === 'ENOENT') fail('STARTUP_TARGET_MISSING');
    throw error;
  });
  if (!target.isDirectory()) fail('STARTUP_TARGET_MISSING');
  return { ...env, PAPERECHO_DATA_ROOT: paths.userDataRoot };
}
// Only formal installed entry points opt in. Portable/Dev and explicitly
// selected workspaces keep their existing precedence.
export async function resolveFormalStartupEnvironment(options) {
  const { env } = options;
  if (env.PAPERECHO_LAYOUT !== 'installed' || env.PAPERECHO_WORKSPACE_SELECTION
    || env.PAPERECHO_DATA_ROOT || env.PAPERECHO_WORKSPACE_ID || env.PAPERECHO_CACHE_ROOT) return resolveStartupEnvironment(options);
  const { PAPERECHO_LAYOUT, ...unbound } = env;
  const selected = await resolveStartupEnvironment({ ...options, env: unbound });
  return { ...selected, PAPERECHO_LAYOUT, ...(selected.PAPERECHO_DATA_ROOT ? {} : { PAPERECHO_WORKSPACE_ID: 'default' }) };
}
export async function assertFirstRunBlank(paths) {
  if (paths.layout !== 'installed' || paths.explicitDataRoot || inspectRestoreTransaction(paths.userDataRoot).state !== 'ABSENT') fail('STARTUP_SELECTION_UNAVAILABLE');
  assertRuntimeDataPath(paths, paths.userDataRoot);
  for (const entry of await boundedDirectory(paths.userDataRoot, 8)) {
    if (entry.name === 'config' && entry.isDirectory() && !(await boundedDirectory(path.join(paths.userDataRoot, 'config'), 1)).length) continue;
    if (entry.name === '.cache' && entry.isDirectory()) {
      const workbench = workbenchLeaseRoot(paths.userDataRoot);
      const children = await boundedDirectory(path.dirname(workbench), 1);
      if (children.every(child => child.isDirectory() && child.name === 'workbench')) {
        if (!children.length) continue;
        const runtimeFiles = await boundedDirectory(workbench, 8);
        if (runtimeFiles.every(child => child.isFile() && /^\.workflow\.lease\.json(?:\.takeover\.[a-f0-9]{64}\.json)?$/.test(child.name))) continue;
      }
    }
    if (entry.name !== 'logs' || !entry.isDirectory()) fail('STARTUP_DATA_PRESENT');
    const root = path.join(paths.userDataRoot, 'logs');
    const owner = await readBoundedJson(root, path.join(root, 'runtime.owner.json'), { maxBytes: 1024 });
    if (owner?.owner !== 'paperecho-runtime-log' || owner.schemaVersion !== 1) fail('STARTUP_DATA_PRESENT');
    for (const log of await boundedDirectory(root, 4)) {
      if (log.name === 'runtime.owner.json') continue;
      if (!['runtime.jsonl', 'runtime.previous.jsonl'].includes(log.name)) fail('STARTUP_DATA_PRESENT');
      const bytes = await readBoundedBytes(root, path.join(root, log.name), { maxBytes: 1048576 });
      for (const line of bytes.toString('utf8').split('\n').filter(Boolean)) {
        const value = JSON.parse(line);
        if (!/^GUI_(STARTED|READY|EXIT|LOAD_FAILED|RENDERER_GONE|CHILD_GONE)$/.test(value.code)) fail('STARTUP_DATA_PRESENT');
      }
    }
  }
}
// Save only a location, never config/Secret copies; the next process initializes owners.
export async function saveFirstRunLocation({ applicationRoot, env, currentPaths, target, atomicOptions = {}, platform = process.platform }) {
  if (explicitStartupLocation(env)) fail('STARTUP_SELECTION_UNAVAILABLE');
  const paths = validateTarget(applicationRoot, env, target, platform);
  if (contains(currentPaths.userDataRoot, paths.userDataRoot) || contains(paths.userDataRoot, currentPaths.userDataRoot) || contains(currentPaths.cacheRoot, paths.userDataRoot) || contains(paths.userDataRoot, currentPaths.cacheRoot)) fail('STARTUP_TARGET_BOUNDARY');
  const file = startupLocationFile(env, { platform });
  assertRuntimeDataPath({ layout: 'installed', userDataRoot: path.dirname(file) }, file);
  await withAtomicJsonLock(file, async () => {
    if (await readBoundedBytes(path.dirname(file), file, { maxBytes: 4096 }) !== null) fail('STARTUP_LOCATION_EXISTS');
    await assertFirstRunBlank(currentPaths);
    if (!(await fs.lstat(target)).isDirectory()) fail('STARTUP_TARGET_NOT_EMPTY');
    const { readActiveCore } = await import('./active_core.mjs');
    const approved = platform === process.platform ? await readActiveCore(paths.userDataRoot, env) : null;
    if (!approved) {
      if ((await boundedDirectory(target, 1)).length) fail('STARTUP_TARGET_NOT_EMPTY');
      const probe = path.join(target, '.paperecho-first-run-write');
      const handle = await fs.open(probe, 'wx', 0o600);
      try { await handle.close(); } finally { await fs.unlink(probe); }
    }
    await writeAtomicJson(file, { schemaVersion: 1, dataRoot: paths.userDataRoot }, { ...atomicOptions, validateTemporary: async temporary => {
      await secureCredentialFile(temporary);
      await atomicOptions.validateTemporary?.(temporary);
      await assertFirstRunBlank(currentPaths);
      if (approved) {
        const current = await readActiveCore(paths.userDataRoot, env);
        if (current?.build !== approved.build || current?.revision !== approved.revision) fail('CORE_BINDING_CHANGED');
      } else if ((await boundedDirectory(target, 1)).length) fail('STARTUP_TARGET_NOT_EMPTY');
    } });
  }, { canBreakStaleLock: async () => false });
  return paths.userDataRoot;
}
