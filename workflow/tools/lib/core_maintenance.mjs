import path from 'node:path';
import { assertRuntimeDataPath } from './runtime_config.mjs';
import { acquireWorkflowLease } from '../recovery/operation_ledger.mjs';

export function acquireCoreAdmission(paths, profile) {
  const runRoot = assertRuntimeDataPath(paths, path.resolve(paths.userDataRoot, '.cache', 'core-admission'));
  return acquireWorkflowLease({ runRoot, runId:'core-admission', profile, ttlMs:3000 });
}
