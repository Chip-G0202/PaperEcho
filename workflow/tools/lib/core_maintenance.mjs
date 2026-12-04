import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { withAtomicJsonLock, readBoundedJson } from './atomic_json.mjs';
import { startupLocationFile } from './startup_location.mjs';
import { assertRuntimeDataPath } from './runtime_config.mjs';
import { acquireWorkflowLease } from '../recovery/operation_ledger.mjs';

export function acquireCoreAdmission(paths, profile) {
  const runRoot = assertRuntimeDataPath(paths, path.resolve(paths.userDataRoot, '.cache', 'core-admission'));
  return acquireWorkflowLease({ runRoot, runId:'core-admission', profile, ttlMs:3000 });
}

export function coreProgramPath(resourceRoot, env) {
  const authority = path.dirname(startupLocationFile(env));
  const key = createHash('sha256').update(path.resolve(resourceRoot).normalize('NFC').toLowerCase()).digest('hex');
  return assertRuntimeDataPath({ layout:'installed', userDataRoot:authority }, path.join(authority,'programs',key));
}

export const coreTransactionLockOptions = {
  metadata:{ hostname:os.hostname() },
  staleMs:3000,
  async canBreakStaleLock(file) {
    try {
      const owner = await readBoundedJson(path.dirname(file),file,{maxBytes:1024});
      if (owner?.hostname !== os.hostname() || !Number.isSafeInteger(owner.pid) || owner.pid <= 1) return false;
      try { process.kill(owner.pid,0); } catch (error) { return error.code === 'ESRCH'; }
    } catch { return false; }
    return false;
  },
};

export function withCoreProgramLock(resourceRoot, env, operation) {
  return withAtomicJsonLock(coreProgramPath(resourceRoot,env), operation, coreTransactionLockOptions);
}
