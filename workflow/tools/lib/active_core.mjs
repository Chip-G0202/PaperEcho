import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { boundedDirectory, readBoundedBytes, readBoundedJson } from './atomic_json.mjs';
import { secureCredentialFile } from './credential_file_security.mjs';
import { coreProgramPath } from './core_maintenance.mjs';
import { startupLocationFile } from './startup_location.mjs';
import { matchesWorkspaceCoreIdentity, workspaceCoreIdentity } from './workspace_core_identity.mjs';

const error = code => Object.assign(new Error(code), { code });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const hex = /^[0-9a-f]{64}$/;
import { assertWindowsDshCorePath } from './dsh_core_location.mjs';
import { assertWindowsProgramDirectory } from './restore_filesystem.mjs';

const protocol = 1;
const schema = 6;
const coreEntries = [
  'package.json', 'workflow/tools/lib/active_core.mjs', 'workflow/tools/runner/cli.mjs', 'workflow/tools/runner/main.mjs',
  'workflow/tools/web/server.mjs', 'workflow/tools/web/static/index.html', 'workflow/tools/web/static/app.js',
  'workflow/tools/web/static/styles.css', 'workflow/tools/web/static/paperecho-mark.svg',
  'workflow/tools/lib/ai_capabilities.cjs', 'config/paperecho.config.example.json',
];
const stateOwners = new Set([
  'workflow/tools/lib/application_config.mjs',
  'workflow/tools/lib/control_feedback_service.mjs',
  'workflow/tools/lib/control_review_query_service.mjs',
  'workflow/tools/lib/rating_feedback_evidence.mjs',
  'workflow/tools/lib/zotero_rating_sync.mjs',
  'workflow/tools/local/local_repository.mjs',
  'workflow/tools/recovery/operation_ledger.mjs',
  'workflow/tools/recovery/run_recovery.mjs',
  'workflow/tools/runner/config_loader.mjs',
  'workflow/tools/stage1/rating_feedback_learning.mjs',
  'workflow/tools/stage1/source_state.mjs',
]);
const optionalResources = ['package-lock.json', 'build-identity.json', 'config/prompt-title-translation.md', 'config/prompt-preference-learning.md',
  'desktop/electron/headless.mjs', 'desktop/electron/runtime.mjs'];
const within = (root, file) => {
  const relative = path.relative(root, file);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
};

async function safeDirectory(directory) {
  if (!path.isAbsolute(directory) || path.resolve(directory) !== directory) throw error('CORE_PATH_INVALID');
  const st = await fs.lstat(directory,{bigint:true});
  if (!st.isDirectory() || !sameCorePath(await fs.realpath(directory), directory)) throw error('CORE_PATH_UNSAFE');
  return st;
}

// Validate bytes with the caller's trusted code before loading a candidate module.
export async function inspectCoreFiles(resourceRoot) {
  await safeDirectory(resourceRoot);
  const files = new Set([...coreEntries, ...optionalResources, ...stateOwners]);
  async function walk(directory) {
    for (const entry of await fs.readdir(path.join(resourceRoot, directory), { withFileTypes: true })) {
      const file = directory + '/' + entry.name;
      if (entry.isSymbolicLink()) throw error('CORE_PATH_UNSAFE');
      if (entry.isDirectory()) await walk(file);
      else if (/\.(mjs|cjs|js|py|ps1)$/.test(entry.name)) files.add(file);
      if (files.size > 4000) throw error('CORE_INSPECTION_LIMIT');
    }
  }
  await walk('workflow/tools');
  const hash = createHash('sha256');
  const contract = createHash('sha256');
  const runtime = createHash('sha256');
  let metadata, totalBytes = 0;
  for (const file of [...files].sort()) {
    const bytes = await readBoundedBytes(resourceRoot, path.join(resourceRoot, file), { maxBytes: 4 * 1024 * 1024 });
    if (bytes === null) {
      if (optionalResources.includes(file)) continue;
      throw error('CORE_RESOURCE_MISSING');
    }
    totalBytes += bytes.length;
    if (totalBytes > 32 * 1024 * 1024) throw error('CORE_INSPECTION_LIMIT');
    if (file === 'package.json') metadata = JSON.parse(bytes.toString('utf8'));
    const key = JSON.stringify([file, bytes.length]);
    hash.update(key).update(bytes);
    if (stateOwners.has(file)) contract.update(key).update(bytes);
    if ((file.startsWith('workflow/tools/') && file !== 'workflow/tools/web/launcher-windows/build.ps1')
      || file.startsWith('config/')) runtime.update(key).update(bytes);
  }
  if (!['paperecho', 'paperecho-core'].includes(metadata?.name)) throw error('CORE_PRODUCT_UNRECOGNIZED');
  return Object.freeze({ build: hash.digest('hex'), kind: metadata.name === 'paperecho-core' ? 'installed' : 'source',
    dataSchema: schema, dataContract:contract.digest('hex'), runtimeBuild:runtime.digest('hex'), protocol });
}

export function sameCorePath(left, right, paths = path) {
  return typeof left === 'string' && typeof right === 'string' && paths.relative(left, right) === '';
}

export function activeCoreRecordPath(workspace, env) {
  return path.join(path.dirname(startupLocationFile(env)), 'cores', digest(path.resolve(workspace).normalize('NFC').toLowerCase()) + '.json');
}

export const coreTransitionPath = record => record + '.pending';

export const readActiveCore = (workspace,env,options) => readCoreBinding(workspace,env,options);

// Only the user-owned Core registry contributes startup candidates. A broken
// or ambiguous registry is distinct from an empty one.
export async function discoverBoundWorkspace(env) {
  const directory = path.join(path.dirname(startupLocationFile(env)), 'cores');
  const entries = await boundedDirectory(directory, 500);
  const bindings = entries.filter(entry => /^[a-f0-9]{64}\.json$/.test(entry.name));
  if (!bindings.length && entries.some(entry => /^[a-f0-9]{64}\.json\.pending$/.test(entry.name))) {
    throw error('CORE_RECOVERY_REQUIRED');
  }
  if (bindings.length === 0) return null;
  if (bindings.length !== 1) throw error('CORE_WORKSPACE_SELECTION_REQUIRED');
  const file = path.join(directory, bindings[0].name);
  const record = await readBoundedJson(directory, file, { maxBytes:8192 });
  if (typeof record?.workspace !== 'string' || !path.isAbsolute(record.workspace)
    || path.resolve(record.workspace) !== record.workspace || activeCoreRecordPath(record.workspace,env) !== file) {
    throw error('CORE_BINDING_INVALID');
  }
  const binding = await readActiveCore(record.workspace, env);
  if (!binding) throw error('CORE_BINDING_CHANGED');
  return binding.workspace;
}


// Only the explicit maintenance handoff can inspect a stale binding. It must
// publish a new verified binding before starting a workbench or Runner.
export const readReplacedCore = (workspace,env,options) => readCoreBinding(workspace,env,options,true);

async function readCoreBinding(workspace, env, { verifyFiles = true, allowTransition = false } = {}, reviewReplacement = false) {
  const recordPath = activeCoreRecordPath(workspace, env);
  if (!allowTransition && await readBoundedBytes(path.dirname(recordPath), coreTransitionPath(recordPath), { maxBytes:4096 })) {
    throw error('CORE_RECOVERY_REQUIRED');
  }
  const bytes = await readBoundedBytes(path.dirname(recordPath), recordPath, { maxBytes: 8192 });
  if (!bytes) return null;
  await secureCredentialFile(recordPath, { checkOnly: true });
  let record;
  try { record = JSON.parse(bytes.toString('utf8')); } catch { throw error('CORE_BINDING_INVALID'); }
  if (record?.schemaVersion !== 1 || !Number.isSafeInteger(record.revision) || record.revision < 1
    || !sameCorePath(record.workspace, workspace) || typeof record.workspaceIdentity !== 'string'
    || typeof record.applicationRoot !== 'string' || typeof record.resourceRoot !== 'string'
    || !hex.test(record.build || '') || !['installed', 'source'].includes(record.kind)
    || record.dataSchema !== schema || record.protocol !== protocol || !hex.test(record.dataContract || '')) throw error('CORE_BINDING_INVALID');
  const program = coreProgramPath(record.resourceRoot,env);
  if (!allowTransition && await readBoundedBytes(path.dirname(program), coreTransitionPath(program), { maxBytes:32768 })) {
    throw error('CORE_RECOVERY_REQUIRED');
  }
  const data = await safeDirectory(workspace);
  const current = record.workspaceVolumeIdentity === undefined
    ? {workspaceIdentity:`${data.dev}:${data.ino}`}
    : await workspaceCoreIdentity(workspace,data);
  if (matchesWorkspaceCoreIdentity(record,current) === reviewReplacement) {
    throw error(reviewReplacement ? 'CORE_WORKSPACE_BINDING_CHANGED' : 'CORE_WORKSPACE_REPLACED');
  }
  if (within(workspace, record.applicationRoot) || within(record.applicationRoot, workspace)
    || !within(record.applicationRoot, record.resourceRoot)) throw error('CORE_WORKSPACE_OVERLAP');
  if (record.kind === 'source' && !sameCorePath(record.applicationRoot, record.resourceRoot)) throw error('CORE_BINDING_INVALID');
  if (verifyFiles) {
    await safeDirectory(record.applicationRoot);
    const actual = await inspectCoreFiles(record.resourceRoot);
    if (record.build !== actual.build || record.kind !== actual.kind || record.dataContract !== actual.dataContract) throw error('CORE_BUILD_CHANGED');
    if (process.platform === 'win32' && record.kind === 'installed') {
      if (record.dshDistribution !== undefined) {
        if (record.artifactId) throw error('CORE_BINDING_INVALID');
        const base = assertWindowsDshCorePath(record.applicationRoot,record.resourceRoot,record.dshDistribution,env);
        await assertWindowsProgramDirectory(record.resourceRoot,{ancestor:base});
      } else {
        if (!hex.test(record.artifactId || '')) throw error('CORE_WINDOWS_RELEASE_UNVERIFIED');
        const { verifyWindowsArtifactReceipt } = await import('./windows_core_candidate.mjs');
        await verifyWindowsArtifactReceipt(record.applicationRoot,record.resourceRoot,record.artifactId);
      }
    }
  }
  return Object.freeze(record);
}

export async function activeCoreEnvironment(paths, env) {
  if (paths.layout !== 'installed' || !['darwin', 'win32'].includes(process.platform)) return { env, binding:null };
  const binding = await readActiveCore(paths.userDataRoot, env);
  return binding ? { binding, env: { ...env, PAPERECHO_DATA_ROOT: binding.workspace,
    PAPERECHO_APPLICATION_ROOT: binding.applicationRoot, PAPERECHO_RESOURCE_ROOT: binding.resourceRoot } } : { env, binding:null };
}

export async function assertActiveCore(paths, env, loadedRoot, loadedBuild) {
  if (paths.layout !== 'installed' || !['darwin', 'win32'].includes(process.platform)) return;
  const binding = await readActiveCore(paths.userDataRoot, env);
  if (binding && !sameCorePath(binding.resourceRoot, loadedRoot)) throw error('CORE_ENTRY_MISMATCH');
  if (binding && loadedBuild && loadedBuild !== binding.build) throw error('CORE_PROCESS_RESTART_REQUIRED');
}

export async function activeCoreBindings(resourceRoot, env) {
  if (!['darwin','win32'].includes(process.platform)) return [];
  const directory = path.dirname(activeCoreRecordPath(resourceRoot, env));
  const files = await fs.readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  if (files.length > 500) throw error('CORE_INSPECTION_LIMIT');
  const bindings = [];
  for (const name of files.sort()) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const file = path.join(directory,name);
    const bytes = await readBoundedBytes(directory,file,{maxBytes:8192});
    if (!bytes) continue;
    await secureCredentialFile(file,{checkOnly:true});
    const record = JSON.parse(bytes.toString('utf8'));
    if (!sameCorePath(record.resourceRoot, resourceRoot)) continue;
    if (typeof record.workspace !== 'string' || activeCoreRecordPath(record.workspace,env) !== file) throw error('CORE_BINDING_INVALID');
    bindings.push(await readActiveCore(record.workspace,env));
  }
  return bindings;
}
