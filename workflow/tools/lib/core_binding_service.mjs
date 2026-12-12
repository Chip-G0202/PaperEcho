import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { acquireCoreAdmission, withCoreProgramLock, coreTransactionLockOptions } from './core_maintenance.mjs';
import { withAtomicJsonLock, writeAtomicJson, readBoundedBytes, readBoundedJson } from './atomic_json.mjs';
import { secureCredentialFile } from './credential_file_security.mjs';
import { resolveApplicationRuntimeContext, workbenchLeaseRoot, assertRuntimeDataPath } from './runtime_config.mjs';
import { acquireWorkflowLease, releaseRunLease } from '../recovery/operation_ledger.mjs';
import { inspectRestoreTransaction } from '../recovery/restore_transaction_status.mjs';
import { startupLocationFile, assertFirstRunBlank } from './startup_location.mjs';
import { activeCoreRecordPath, coreTransitionPath, inspectCoreFiles, readActiveCore, readReplacedCore, sameCorePath } from './active_core.mjs';
import { workspaceCoreIdentity } from './workspace_core_identity.mjs';
import { assertWindowsProbeReference, inspectWindowsCandidate, windowsCandidatePath, windowsRuntimeFiles } from './windows_core_candidate.mjs';

import { assertWindowsDshCorePath } from './dsh_core_location.mjs';
import { assertWindowsProgramDirectory } from './restore_filesystem.mjs';

const fail = code => Object.assign(new Error(code), { code });
const execute = promisify(execFile);
// The probe gets a fresh local workspace, no provider configuration, and no
// write permission outside its own directory. No candidate business run is started.
async function probeCandidate(paths, env, verifiedReference) {
  assertRuntimeDataPath(paths, paths.cacheRoot, { cache:true });
  await fs.mkdir(paths.cacheRoot, { recursive:true });
  let guard;
  let temporary;
  if (process.platform === 'win32') {
    temporary = path.join(paths.cacheRoot,'core-probe-'+randomUUID());
    const { holdRestoreParent } = await import('./restore_filesystem.mjs');
    guard = await holdRestoreParent(temporary);
  } else {
    temporary = await fs.mkdtemp(path.join(paths.cacheRoot, 'core-probe-'));
  }
  const temporaryIdentity = await fs.lstat(temporary);
  try {
    const probeWorkspace = path.join(temporary, 'workspace');
    await fs.mkdir(probeWorkspace);
    const entry = pathToFileURL(path.join(verifiedReference || paths.resourceRoot,'workflow/tools/web/server.mjs')).href;
    const script = `
      import assert from 'node:assert/strict';
      const localFetch = globalThis.fetch;
      globalThis.fetch = async () => { throw new Error('CORE_PROBE_EXTERNAL_NETWORK_DISABLED'); };
      const { startControlCenter, controlCenterBuild } = await import(${JSON.stringify(entry)});
      const root = process.argv[1];
      const app = await startControlCenter({ root, port:0, services:{ secrets:{ redact:text=>text } } });
      try {
        const ready = await localFetch(app.url+'/api/ready');
        assert.equal(ready.status,200);
        const identity = await ready.json();
        const expected = await controlCenterBuild();
        assert.equal(identity.ready,true);
        for (const key of Object.keys(expected)) assert.equal(identity[key],expected[key]);
        assert.match(identity.coreBuild,/^[a-f0-9]{64}$/);
        assert.equal(identity.bridgeProtocol,1);
        const assets = await localFetch(app.url+'/app.js');
        assert.equal(assets.status,200);
        assert.ok((await assets.text()).includes(identity.coreBuild));
      } finally { await app.close(); }
    `;
    const clean = { HOME:temporary, USERPROFILE:temporary, LOCALAPPDATA:temporary, APPDATA:temporary,
      TMPDIR:temporary, TEMP:temporary, TMP:temporary, PAPERECHO_SKIP_DOTENV:'1' };
    if (process.versions.electron && env.ELECTRON_RUN_AS_NODE === '1') clean.ELECTRON_RUN_AS_NODE = '1';
    // The probe uses the real durable lease (including fsync). Node's
    // permission model disallows fsync, so use the platform isolation owner.
    const args = ['--input-type=module', '-e', script, probeWorkspace];
    if (process.platform === 'win32') {
      if (!verifiedReference) throw fail('CORE_CANDIDATE_PROBE_UNAVAILABLE');
      // The candidate was inspected as data. This loopback smoke starts only
      // the already trusted, byte-equivalent workbench implementation.
      if (process.env.SystemRoot) clean.SystemRoot = process.env.SystemRoot;
      try {
        guard.assertHeld();
        await execute(process.execPath,args,{ env:clean, cwd:temporary, timeout:15000, maxBuffer:32768, windowsHide:true });
        guard.assertHeld();
      }
      catch { throw fail('CORE_CANDIDATE_NOT_READY'); }
      return;
    }
    if (process.platform !== 'darwin') throw fail('CORE_CANDIDATE_PROBE_UNAVAILABLE');
    const quote = JSON.stringify;
    const policy = `(version 1)(allow default)(deny network*)
      (allow network-bind (local ip "localhost:*"))
      (allow network-inbound (local ip "localhost:*"))
      (allow network-outbound (remote ip "localhost:*"))
      (deny file-write*)(allow file-write* (subpath ${quote(temporary)}) (literal "/dev/null"))
      (deny file-read-data (subpath ${quote(os.homedir())}) (subpath ${quote(paths.userDataRoot)}))
      (allow file-read-data (subpath ${quote(temporary)})
        (subpath ${quote(paths.resourceRoot)}) (subpath "/System") (subpath "/usr/lib")
        (subpath "/Library/Apple") (subpath ${quote(path.dirname(process.execPath))})
        (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))`;
    try {
      await execute('/usr/bin/sandbox-exec', ['-p', policy, process.execPath, ...args],
        { env:clean, cwd:temporary, timeout:10000, maxBuffer:32768, windowsHide:true });
    } catch { throw fail('CORE_CANDIDATE_NOT_READY'); }
  } finally {
    try { await guard?.release(); }
    finally {
      const actual = await fs.lstat(temporary);
      if (!actual.isDirectory() || actual.dev !== temporaryIdentity.dev || actual.ino !== temporaryIdentity.ino) throw fail('CORE_PROBE_DIRECTORY_CHANGED');
      await fs.rm(temporary, { recursive:true, force:true });
    }
  }
}


const receipt = binding => binding ? { revision:binding.revision, build:binding.build } : null;
const sameReceipt = (actual, expected) => actual === null && expected === null
  || Boolean(actual && expected && actual.revision === expected.revision && actual.build === expected.build);

async function readTransitionCore(workspace,env,options,reassociate) {
  try { return await readActiveCore(workspace,env,options); }
  catch(error) {
    if (!reassociate || error.code !== 'CORE_WORKSPACE_REPLACED') throw error;
    return readReplacedCore(workspace,env,options);
  }
}

async function reconcileCoreTransition(workspace, env, record) {
  const marker = coreTransitionPath(record);
  const state = await readBoundedJson(path.dirname(marker), marker, { maxBytes:4096 });
  if (!state) return;
  await secureCredentialFile(marker, { checkOnly:true });
  const valid = value => Number.isSafeInteger(value?.revision) && value.revision > 0 && /^[a-f0-9]{64}$/.test(value.build || '');
  if (state.schemaVersion !== 1 || !valid(state.after) || !(state.before === null || valid(state.before))
    || state.after.revision !== (state.before?.revision || 0) + 1) throw fail('CORE_RECOVERY_REQUIRED');
  const actual = receipt(await readTransitionCore(workspace,env,{verifyFiles:false,allowTransition:true},state.reassociate === true));
  if (sameReceipt(actual, state.after)) await readActiveCore(workspace, env, { allowTransition:true });
  else if (!sameReceipt(actual, state.before)) throw fail('CORE_RECOVERY_REQUIRED');
  await fs.unlink(marker);
}

export const bindInitialCore = options => withCandidateDirectory({ ...options, revision:0 });
export const switchActiveCore = options => withCandidateDirectory(options);
export const reassociateActiveCore = options => publishCore({ ...options, reassociate:true });

async function withCandidateDirectory(options) {
  if (process.platform !== 'win32') return publishCore(options);
  if (!options.confirmQuiescent || !options.paths.explicitDataRoot || options.paths.layout !== 'installed') return publishCore(options);
  const { holdRestoreParent } = await import('./restore_filesystem.mjs');
  const guard = await holdRestoreParent(options.paths.resourceRoot,{ existing:true });
  let receipt;
  try { receipt = await publishCore({ ...options, directoryGuard:guard }); }
  finally {
    // Release reporting must preserve the publication result or original error.
    await guard.release().catch(() => { if (receipt) receipt.guardRelease = 'unconfirmed'; });
  }
  return receipt;
}

async function publishCore({ paths, env, loadedRoot, expectedBuild, revision, confirmQuiescent = false, directoryGuard, firstRun = false, dshDistribution, reassociate = false }) {
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) throw fail('CORE_REVISION_INVALID');
  if (!confirmQuiescent) throw fail('CORE_QUIESCENCE_CONFIRMATION_REQUIRED');
  const windows = process.platform === 'win32';
  if (reassociate && (windows || revision === 0)) throw fail('CORE_WORKSPACE_UNAVAILABLE');
  if (paths.layout !== 'installed' || !paths.explicitDataRoot || !['darwin', 'win32'].includes(process.platform)
    || !windows && !sameCorePath(paths.resourceRoot, loadedRoot)) {
    throw fail('CORE_EXPLICIT_WORKSPACE_REQUIRED');
  }
  const { userDataRoot: workspace, resourceRoot, applicationRoot } = paths;
  const dshManaged = windows && dshDistribution !== undefined;
  const distributionRoot = dshManaged && assertWindowsDshCorePath(applicationRoot,resourceRoot,dshDistribution,env);
  if (dshManaged && (!directoryGuard || !sameCorePath(resourceRoot,loadedRoot))) throw fail('CORE_WINDOWS_DSH_PATH_INVALID');
  const directoryIdentity = async () => {
    const st = await fs.lstat(workspace,{bigint:true});
    if (!st.isDirectory() || !sameCorePath(await fs.realpath(workspace),workspace)) throw fail('CORE_PATH_UNSAFE');
    return st;
  };
  const identity = async () => {
    const st=await directoryIdentity();
    return `${st.dev}:${st.ino}:${st.birthtimeNs}`;
  };
  const observed = await directoryIdentity();
  const originalIdentity = `${observed.dev}:${observed.ino}:${observed.birthtimeNs}`;
  const unconfigured = async () => {
    try {
      if ((await fs.lstat(paths.configPath)).isSymbolicLink()) throw fail('CORE_PATH_UNSAFE');
      return false;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!firstRun || revision !== 0) throw fail('CORE_WORKSPACE_CONFIG_REQUIRED');
      return true;
    }
  };
  const blank = await unconfigured();
  if (blank) await assertFirstRunBlank({ ...paths, explicitDataRoot:false });

  const inspect = async () => {
    if (!windows || dshManaged) {
      if (dshManaged) await assertWindowsProgramDirectory(resourceRoot,{ancestor:distributionRoot});
      const core = await inspectCoreFiles(resourceRoot);
      if (core.build !== expectedBuild) throw fail('CORE_BUILD_CHANGED');
      if (dshManaged && core.kind !== 'installed') throw fail('CORE_PRODUCT_UNRECOGNIZED');
      return dshManaged ? {...core,dshDistribution} : core;
    }
    const candidate = await inspectWindowsCandidate(applicationRoot);
    if (!sameCorePath(candidate.resourceRoot, resourceRoot) || candidate.approvedBuild !== expectedBuild) throw fail('CORE_BUILD_CHANGED');
    const reference = { ...await inspectCoreFiles(loadedRoot), ...await windowsRuntimeFiles(loadedRoot) };
    assertWindowsProbeReference(candidate,reference);
    const { applicationRoot: _app, resourceRoot: _resource, approvedBuild: _approval, ...core } = candidate;
    return core;
  };
  const core = await inspect();
  const context = await resolveApplicationRuntimeContext({ cwd: applicationRoot, env, readOnly:true });
  assertRuntimeDataPath(paths, context.runRoot);
  if (!(blank && !context.configPath) && !sameCorePath(context.configPath,paths.configPath)) {
    throw fail('CORE_WORKSPACE_CONFIG_REQUIRED');
  }
  const record = activeCoreRecordPath(workspace, env);
  assertRuntimeDataPath({ layout:'installed', userDataRoot:path.dirname(record) }, record);
  return withCoreProgramLock(resourceRoot, env, () => withAtomicJsonLock(record, async () => {
    if (blank && !await unconfigured()) throw fail('CORE_WORKSPACE_CONFIG_CHANGED');
    if (inspectRestoreTransaction(workspace).blocking || await identity() !== originalIdentity) throw fail('CORE_WORKSPACE_UNAVAILABLE');
    const leases = [];
    try {
      const admission = await acquireCoreAdmission(paths, 'maintenance');
      if (!admission.acquired) throw fail('CORE_WORKSPACE_BUSY');
      leases.push(admission);
      const leaseRoot = assertRuntimeDataPath(paths, workbenchLeaseRoot(workspace));
      // Share the existing HTTP and Runner locks. Older external programs must
      // already have been paused by the operator's quiescence confirmation.
      for (const runRoot of [leaseRoot, context.runRoot]) {
        const prior = await readBoundedJson(runRoot, path.join(runRoot,'.workflow.lease.json'), { maxBytes:8192 });
        // Only recover a lease created by this operation. A dead Runner
        // can still have unresolved children or external effects.
        const resumeMaintenance = prior?.profile === 'maintenance' && prior?.runId === 'core-association';
        const lease = await acquireWorkflowLease({ runRoot, runId:'core-association', profile:'maintenance',
          ttlMs:3000, allowTakeover:resumeMaintenance });
        if (!lease.acquired) throw fail('CORE_WORKSPACE_BUSY');
        leases.push(lease);
      }
      const { backupWriterLockTargets } = await import('./backup_service.mjs');
      const writers = await backupWriterLockTargets(context, context, [context.runRoot]);
      for (const file of [...writers.map(target => target + '.lock'), path.join(context.reviewRoot,'.zotero-rating-mutation.lock')]) {
        try { await fs.lstat(file); throw fail('CORE_WORKSPACE_BUSY'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      const { withZoteroRatingMutation } = await import('./zotero_rating_sync.mjs');
      try {
        return await withZoteroRatingMutation(context.reviewRoot, async () => {
          await reconcileCoreTransition(workspace, env, record);
          const previous = reassociate ? await readReplacedCore(workspace,env)
            : await readActiveCore(workspace, env, { verifyFiles:false });
          if (previous && revision === 0) throw fail('CORE_BINDING_EXISTS');
          if ((previous?.revision || 0) !== revision) throw fail('CORE_REVISION_CONFLICT');
          if (dshManaged && previous && !previous.dshDistribution) throw fail('CORE_WINDOWS_DSH_PATH_INVALID');
          if (previous && previous.dataContract !== core.dataContract) throw fail('CORE_DATA_MIGRATION_REQUIRED');
          if (previous || windows) await probeCandidate(paths, env, windows ? loadedRoot : undefined);
          const workspaceEvidence = await workspaceCoreIdentity(workspace,observed);
          if ((reassociate || previous?.workspaceVolumeIdentity) && !workspaceEvidence.workspaceVolumeIdentity) throw fail('CORE_WORKSPACE_UNAVAILABLE');
          if (reassociate) {
            const digest=createHash('sha256').update(JSON.stringify(previous)).digest('hex');
            await writeAtomicJson(record+`.replaced-${digest}`,previous,{validateTemporary:secureCredentialFile});
          }
          const next = { schemaVersion:1, revision:revision + 1, workspace, ...workspaceEvidence, applicationRoot, resourceRoot, ...core };
          const marker = coreTransitionPath(record);
          await writeAtomicJson(marker, { schemaVersion:1, before:receipt(previous), after:receipt(next), ...(reassociate && {reassociate:true}) },
            { validateTemporary:secureCredentialFile });
          try {
            await writeAtomicJson(record, next, { validateTemporary: async temporary => {
              await secureCredentialFile(temporary);
              if (await identity() !== originalIdentity || inspectRestoreTransaction(workspace).blocking) throw fail('CORE_WORKSPACE_UNAVAILABLE');
              if (blank && !await unconfigured()) throw fail('CORE_WORKSPACE_CONFIG_CHANGED');
              directoryGuard?.assertHeld();
              await inspect();
              directoryGuard?.assertHeld();
            } });
            const published = await readActiveCore(workspace, env, { allowTransition:true });
            if (!sameReceipt(receipt(published), receipt(next))) throw fail('CORE_BINDING_CHANGED');
          } catch (error) {
            try {
              const actual = receipt(await readTransitionCore(workspace,env,{verifyFiles:false,allowTransition:true},reassociate));
              if (sameReceipt(actual, receipt(previous))) {
                await fs.unlink(marker);
                throw error;
              }
              if (!previous || !sameReceipt(actual, receipt(next))) throw fail('CORE_RECOVERY_REQUIRED');
              await writeAtomicJson(record, previous, { validateTemporary:secureCredentialFile });
              // A pre-verification Windows binding can be restored as evidence.
              // Its ordinary launch path remains blocked until it is verified.
              const legacyWindows = windows && previous.kind === 'installed' && !previous.artifactId && !previous.dshDistribution;
              const restored = await readTransitionCore(workspace,env,{allowTransition:true,verifyFiles:!legacyWindows},reassociate);
              if (!sameReceipt(receipt(restored),receipt(previous))) throw fail('CORE_RECOVERY_REQUIRED');
              await fs.unlink(marker);
            } catch (recoveryError) {
              if (recoveryError === error) throw error;
              throw fail('CORE_RECOVERY_REQUIRED');
            }
            throw fail('CORE_SWITCH_ROLLED_BACK');
          }
          await fs.unlink(marker);
          return { revision:next.revision, ...core };
        });
      } catch (error) {
        if (error.message.startsWith('ATOMIC_JSON_LOCK_TIMEOUT:')) throw fail('CORE_WORKSPACE_BUSY');
        throw error;
      }
    } finally {
      for (const lease of leases.reverse()) await releaseRunLease(lease);
    }
  }, coreTransactionLockOptions));
}

// Selecting an existing, approved workspace is separate from adding a binding.
// Never change an established selection during discovery or first attachment.
export async function selectBoundWorkspace({ workspace, env }) {
  if (process.platform === 'win32') workspace = windowsCandidatePath(workspace);
  if (!path.isAbsolute(workspace) || path.resolve(workspace) !== workspace) throw fail('CORE_EXPLICIT_WORKSPACE_REQUIRED');
  const binding = await readActiveCore(workspace, env);
  if (!binding) throw fail('CORE_BINDING_REQUIRED');
  const location = startupLocationFile(env);
  assertRuntimeDataPath({ layout:'installed', userDataRoot:path.dirname(location) }, location);
  return withAtomicJsonLock(location, async () => {
    const bytes = await readBoundedBytes(path.dirname(location), location, { maxBytes:4096 });
    if (bytes) {
      await secureCredentialFile(location, { checkOnly:true });
      const current = JSON.parse(bytes.toString('utf8'));
      if (current.schemaVersion === 1 && sameCorePath(current.dataRoot,workspace)) return { selected:true };
      throw fail('STARTUP_LOCATION_EXISTS');
    }
    await writeAtomicJson(location, { schemaVersion:1, dataRoot:workspace }, {
      validateTemporary: async temporary => {
        await secureCredentialFile(temporary);
        const actual = await readActiveCore(workspace, env);
        if (actual?.revision !== binding.revision || actual?.build !== binding.build) throw fail('CORE_BINDING_CHANGED');
      },
    });
    return { selected:true };
  }, { canBreakStaleLock: async () => false });
}
