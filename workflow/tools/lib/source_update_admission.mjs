import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveFormalStartupEnvironment } from './startup_location.mjs';
import { readUpdateBuild } from '../web/update_check.mjs';
import { activeCoreBindings, readActiveCore, activeCoreRecordPath, coreTransitionPath, inspectCoreFiles, sameCorePath } from './active_core.mjs';
import { readBoundedJson, writeAtomicJson } from './atomic_json.mjs';
import { acquireCoreAdmission, withCoreProgramLock, coreProgramPath } from './core_maintenance.mjs';
import { resolveApplicationRuntimeContext, resolveRuntimePaths, workbenchLeaseRoot } from './runtime_config.mjs';
import { acquireWorkflowLease, inspectWorkflowLease, releaseRunLease } from '../recovery/operation_ledger.mjs';
import { inspectRestoreTransaction } from '../recovery/restore_transaction_status.mjs';
import { inspectStartupRecovery } from '../recovery/run_recovery.mjs';
import { secureCredentialFile } from './credential_file_security.mjs';
import { withZoteroRatingMutation } from './zotero_rating_sync.mjs';
import { backupWriterLockTargets } from './backup_service.mjs';

const failure = code => Object.assign(new Error(code), { code });

export async function selectedUpdateCore(applicationRoot, env) {
  if (env.PAPERECHO_LAYOUT && env.PAPERECHO_LAYOUT !== 'installed') return null;
  const selected = await resolveFormalStartupEnvironment({ applicationRoot, env });
  if (!selected.PAPERECHO_DATA_ROOT) return null;
  const binding = await readActiveCore(selected.PAPERECHO_DATA_ROOT,selected);
  if (!binding) return null;
  const build = await readUpdateBuild({ root:pathToFileURL(binding.resourceRoot+path.sep) });
  return { binding, version:build.version };
}

async function resolveOwners(root, env) {
  const bindings = await activeCoreBindings(root, env);
  const roots = new Set(bindings.map(record=>record.workspace));
  if (env.PAPERECHO_LAYOUT === 'installed' && env.PAPERECHO_DATA_ROOT) {
    const explicit = await readActiveCore(env.PAPERECHO_DATA_ROOT,env);
    if (explicit && !sameCorePath(explicit.resourceRoot,root)) throw failure('wrong_active_core');
    if (![...roots].some(workspace=>sameCorePath(workspace,env.PAPERECHO_DATA_ROOT))) roots.add(env.PAPERECHO_DATA_ROOT);
  }
  const contexts = [];
  for (const workspace of [...roots].sort()) {
    const clean = { HOME:env.HOME, LOCALAPPDATA:env.LOCALAPPDATA, USERPROFILE:env.USERPROFILE, PAPERECHO_SKIP_DOTENV:'1',
      PAPERECHO_LAYOUT:'installed', PAPERECHO_DATA_ROOT:workspace, PAPERECHO_APPLICATION_ROOT:root, PAPERECHO_RESOURCE_ROOT:root };
    const context = await resolveApplicationRuntimeContext({ cwd:root, env:clean, readOnly:true });
    contexts.push(context);
  }
  return { bindings, contexts };
}

async function inspectLease(runRoot) {
  const lease = await readBoundedJson(runRoot,path.join(runRoot,'.workflow.lease.json'),{maxBytes:8192});
  return inspectWorkflowLease(lease);
}

export async function inspectSourceUpdateAdmission(root, env) {
  const { bindings, contexts } = await resolveOwners(root,env);
  for (const context of contexts) {
    const workspace = context.userDataRoot;
    const gates = [
      [path.join(workspace,'.cache','core-admission'),'core_workspace_busy'],
      [workbenchLeaseRoot(workspace),'workbench_running'],
      [context.runRoot,'active_workflow_lease'],
    ];
    for (const [runRoot,reason] of gates) {
      if (!['absent','stale'].includes(await inspectLease(runRoot))) return { active:true, reason, bound:bindings.length };
    }
    if (inspectRestoreTransaction(workspace).blocking) return { active:true, reason:'workspace_recovery_required', bound:bindings.length };
    const state = await inspectStartupRecovery({ runRoot:context.runRoot, researchRoot:context.researchRoot,
      dataRoots:[workspace,context.projectRoot,context.reviewRoot] });
    if (state.blocking) return { active:true, reason:'workspace_recovery_required', bound:bindings.length };
  }
  return { active:false, reason:null, bound:bindings.length };
}

function updateReceipt(root, env, bindings) {
  const marker = coreTransitionPath(coreProgramPath(root,env));
  let target;
  let started = false;
  const save = (data, file) => writeAtomicJson(file,data,{validateTemporary:secureCredentialFile});
  const release = async () => {
    if (!started) return;
    await fs.unlink(marker);
    started = false;
  };
  return {
    async prepare(stagedRoot) {
      if (!bindings.length) return;
      target = await inspectCoreFiles(stagedRoot);
      if (target.kind !== 'source' || bindings.some(record=>record.dataContract !== target.dataContract)) {
        throw failure('active_core_data_migration_required');
      }
      await save({ schemaVersion:1, expectedBuild:target.build, before:bindings },marker);
      started = true;
    },
    async publish() {
      if (!started) return;
      const actual = await inspectCoreFiles(root);
      if (actual.build !== target.build) throw failure('active_core_build_mismatch');
      for (const record of bindings) await save({ ...record, ...actual, revision:record.revision+1 }, activeCoreRecordPath(record.workspace,env));
      for (const record of bindings) {
        if ((await readActiveCore(record.workspace,env,{allowTransition:true}))?.build !== target.build) throw failure('active_core_binding_unverified');
      }
    },
    finish:release,
    async restore() {
      if (!started) return;
      const actual = await inspectCoreFiles(root);
      if (bindings.some(record=>record.build !== actual.build)) throw failure('active_core_recovery_required');
      for (const record of bindings) await save(record,activeCoreRecordPath(record.workspace,env));
      for (const record of bindings) await readActiveCore(record.workspace,env,{allowTransition:true});
      await release();
    },
  };
}

export async function withSourceUpdateAdmission(root, env, operation) {
  if (!['darwin','win32'].includes(process.platform)) return operation();
  return withCoreProgramLock(root,env,async () => {
    const state = await inspectSourceUpdateAdmission(root,env);
    if (state.active) throw failure(state.reason);
    const { contexts, bindings } = await resolveOwners(root,env);
    const leases = [];
    try {
      for (const context of contexts) {
        const paths = resolveRuntimePaths({env:context.env});
        const admission = await acquireCoreAdmission(paths,'maintenance');
        if (!admission.acquired) throw failure('core_workspace_busy');
        leases.push(admission);
        for (const runRoot of [workbenchLeaseRoot(paths.userDataRoot),context.runRoot]) {
          const lease = await acquireWorkflowLease({runRoot,runId:'source-update',profile:'maintenance',allowTakeover:false});
          if (!lease.acquired) throw failure('active_workflow_lease');
          leases.push(lease);
        }
        const expected = bindings.find(record => record.workspace === context.userDataRoot);
        const actual = await readActiveCore(context.userDataRoot,env);
        if (actual?.revision !== expected?.revision || actual?.resourceRoot !== expected?.resourceRoot) throw failure('active_core_binding_changed');
        for (const writer of await backupWriterLockTargets(context,context,[context.runRoot])) {
          try { await fs.lstat(writer+'.lock'); throw failure('core_workspace_busy'); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
      }
      const work = () => operation(updateReceipt(root,env,bindings));
      return await contexts.reduceRight((next,context) => () => withZoteroRatingMutation(context.reviewRoot,next),work)();
    } finally {
      for (const lease of leases.reverse()) await releaseRunLease(lease);
    }
  });
}
