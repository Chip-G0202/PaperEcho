import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile, fork, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { boundedDirectory, readBoundedJson, withAtomicJsonLock, writeAtomicJson } from './atomic_json.mjs';
import { secureCredentialFile } from './credential_file_security.mjs';
import { inspectCoreFiles, readActiveCore } from './active_core.mjs';
import { startupLocationFile } from './startup_location.mjs';
import { workspaceCoreIdentity, matchesWorkspaceCoreIdentity } from './workspace_core_identity.mjs';
import { inspectRestoreTransaction } from '../recovery/restore_transaction_status.mjs';
import { controlCenterOwner, controlCenterWorkspace } from '../web/server.mjs';
import { workbenchReadIdentity } from '../web/read_identity.mjs';

const failure = code => Object.assign(new Error(code), {code});
const execute = promisify(execFile);

async function owned(file, directory, privateFile = false) {
  const info = await fs.lstat(file,{bigint:true});
  if (!(directory ? info.isDirectory() : info.isFile() && info.nlink === 1n)
    || info.uid !== BigInt(process.getuid()) || (info.mode & (privateFile ? 0o077n : 0o022n)) !== 0n
    || await fs.realpath(file) !== file) throw failure('PAPERECHO_LEGACY_IDENTITY_UNVERIFIED');
  return info;
}

async function inspectSource(root, env) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.resolve(root) !== root) {
    throw failure('PAPERECHO_LEGACY_IDENTITY_UNVERIFIED');
  }
  const info = await owned(root,true);
  await owned(path.join(root,'config'),true);
  const config = path.join(root,'config','paperecho.config.json');
  await owned(config,false);
  if ((await readBoundedJson(root,config,{maxBytes:262144}))?.schemaVersion !== 6
    || inspectRestoreTransaction(root).state !== 'ABSENT'
    || await readActiveCore(root,env)) throw failure('PAPERECHO_LEGACY_IDENTITY_UNVERIFIED');
  const { build,kind } = await inspectCoreFiles(root);
  if (kind !== 'source') throw failure('PAPERECHO_LEGACY_IDENTITY_UNVERIFIED');
  return {schemaVersion:1,root,build,...await workspaceCoreIdentity(root,info)};
}

function receiptPath(env) {
  return path.join(path.dirname(startupLocationFile(env)), 'dsh-source-location.json');
}

async function loadReceipt(env) {
  const file = receiptPath(env);
  const record = await readBoundedJson(path.dirname(file),file,{maxBytes:4096});
  if (!record) return null;
  await owned(file,false,true);
  const actual = await inspectSource(record.root,env);
  if (record.schemaVersion !== 1 || record.build !== actual.build
    || !matchesWorkspaceCoreIdentity(record,actual)) throw failure('PAPERECHO_LEGACY_IDENTITY_UNVERIFIED');
  return actual;
}

async function scheduledRoots(home) {
  const directory = path.join(home,'.hermes','cron');
  const file = path.join(directory,'jobs.json');
  try { await owned(file,false,true); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const value = await readBoundedJson(directory,file,{maxBytes:2097152});
  return (Array.isArray(value?.jobs) ? value.jobs : []).filter(job => job?.enabled === true
    && typeof job.workdir === 'string'
    && !/--(?:user-data-root|config)(?:\s|=)|PAPERECHO_(?:DATA_ROOT|LAYOUT|CONFIG)\s*=/.test(job.prompt || '') && (
      [job.skill,...(Array.isArray(job.skills) ? job.skills : [])].some(skill => /^paperecho-(?:local|zotero-(?:web|desktop))$/.test(skill || ''))
      || /(?:^|[\s/])skills\/paperecho-(?:local|zotero-(?:web|desktop))\/scripts\/run\.mjs\b/.test(job.prompt || '')
    )).map(job => job.workdir);
}

async function runningRoots(home) {
  const {stdout} = await execute('/bin/ps',['-axww','-o','uid=','-o','pid=','-o','command='],
    {timeout:2000,maxBuffer:2097152});
  const roots = [];
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+[^\n]*? (\/[^\n]+)\/workflow\/tools\/web\/launcher\.mjs --serve --port [1-9]\d{0,4}$/.exec(line);
    if (!match || Number(match[1]) !== process.getuid()) continue;
    const root = match[3];
    const relative = path.relative(home,root);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue;
    const owner = await controlCenterOwner(root,{userDataRoot:root}).catch(() => null);
    if (owner?.pid === Number(match[2])) roots.push(root);
  }
  return roots;
}

export async function discoverLegacySource(env,{search = true,chosen} = {}) {
  if (process.platform !== 'darwin') return null;
  const receipt = await loadReceipt(env);
  if (receipt) return {project:receipt, approved:true};
  if (!search) return null;
  const groups = await Promise.all([scheduledRoots(env.HOME), runningRoots(env.HOME)]);
  const roots = [...new Set(groups.flat())];
  if (chosen !== undefined) {
    if (roots.length && !roots.includes(chosen)) throw failure('PAPERECHO_LEGACY_IDENTITY_UNVERIFIED');
    return {project:await inspectSource(chosen,env),approved:false};
  }
  if (roots.length > 1) throw failure('PAPERECHO_LEGACY_PROJECT_AMBIGUOUS');
  if (roots.length === 0) return null;
  return {project:await inspectSource(roots[0],env),approved:false};
}

// The old default may still contain credentials or settings. Leave the entire
// installed workspace and its formal selection intact.
export async function hasNoLegacyHistory(root) {
  const data = path.join(root,'review_results');
  try {
    for (const entry of await boundedDirectory(data,32)) {
      if (!entry.isDirectory() || entry.name !== '文献评价') return false;
      const review = path.join(data,entry.name);
      for (const child of await boundedDirectory(review,32)) {
        if (!child.isDirectory() || child.name !== 'runs' || (await boundedDirectory(path.join(review,child.name),1)).length) return false;
      }
    }
    return true;
  } catch (error) {
    if (error.message === 'INSPECTION_LIMIT') return false;
    throw error;
  }
}

export async function saveLegacySource(project, env) {
  const file = receiptPath(env);
  await fs.mkdir(path.dirname(file),{recursive:true,mode:0o700});
  await owned(path.dirname(file),true);
  await withAtomicJsonLock(file,async () => {
    const existing = await loadReceipt(env);
    const actual = await inspectSource(project.root,env);
    if (actual.build !== project.build || !matchesWorkspaceCoreIdentity(project,actual)
      || existing && (existing.root !== project.root || existing.build !== project.build)) {
      throw failure('PAPERECHO_LEGACY_IDENTITY_UNVERIFIED');
    }
    if (!existing) await writeAtomicJson(file,actual,{validateTemporary:file=>secureCredentialFile(file)});
  },{canBreakStaleLock:async()=>false});
}

async function stopLegacyOwner(root, owner, env) {
  const options = {cwd:root,env,timeout:8000,maxBuffer:8192};
  const {stdout} = await execute('/bin/ps',['-p',String(owner.pid),'-o','uid=','-o','command='],options);
  const command = stdout.trim().match(/^(\d+)\s+(\/\S*\/node) (.*)$/);
  const launcher = path.join(root,'workflow/tools/web/launcher.mjs');
  const port = new URL(owner.endpoint).port;
  if (!command || Number(command[1]) !== process.getuid() || !port
    || command[3] !== launcher+' --serve --port '+port) throw failure('PAPERECHO_LEGACY_OWNER_ACTIVE');
  const node = command[2];
  if (await fs.realpath(node) !== node || !(await fs.lstat(node)).isFile()) throw failure('PAPERECHO_LEGACY_OWNER_ACTIVE');

  const verified = await controlCenterOwner(root,{userDataRoot:root});
  if (verified?.pid !== owner.pid || verified.generation !== owner.generation) throw failure('PAPERECHO_LEGACY_OWNER_ACTIVE');
  await execute(node,[launcher,'--stop'],options).catch(() => { throw failure('PAPERECHO_LEGACY_OWNER_ACTIVE'); });
  for (let attempt=0;attempt<30;attempt++) {
    const actual = await controlCenterOwner(root,{userDataRoot:root});
    if (!actual) return async () => {
      if (await controlCenterOwner(root,{userDataRoot:root})) return;
      const restored = spawn(node,[launcher,'--serve','--port',port],{cwd:root,env,detached:true,stdio:'ignore'});
      await new Promise((resolve,reject)=>{restored.once('spawn',resolve);restored.once('error',reject);});
      restored.unref();
    };
    if (actual.generation !== owner.generation || actual.pid !== owner.pid) break;
    await delay(100);
  }
  throw failure('PAPERECHO_LEGACY_OWNER_ACTIVE');
}

export async function openLegacySource(project, origins, env, pair, verifyIdleOwner) {
  const {root} = project;
  const discoverReadOwner = async () => {
    const actual = await inspectSource(root,env);
    if (actual.build !== project.build || !matchesWorkspaceCoreIdentity(project,actual)) return null;
    const owner = await controlCenterOwner(root,{userDataRoot:root});
    const identity = owner && await workbenchReadIdentity(root);
    return identity ? {...owner,endpoint:owner.url,workspace:controlCenterWorkspace(root),publicKey:identity.publicKey} : null;
  };
  const childEnv = {HOME:env.HOME,PATH:env.PATH,PAPERECHO_LAYOUT:'dev'};
  for (const key of ['LANG','TMPDIR']) {
    if (process.env[key]) childEnv[key] = process.env[key];
  }
  let restore;
  let port = '8765';
  const existing = await controlCenterOwner(root,{userDataRoot:root});
  if (existing) {
    if (pair) {
      const {connectPairedWorkbench} = await import('../web/workbench_pairing.mjs');
      const connection = await connectPairedWorkbench({...pair,url:existing.url,generation:existing.generation})
        .catch(() => { throw failure('PAPERECHO_PAIR_REJECTED'); });
      return {...connection,owned:false,discoverReadOwner,paths:{userDataRoot:root}};
    }
    if (!verifyIdleOwner) throw failure('PAPERECHO_LEGACY_OWNER_ACTIVE');
    const owner = await discoverReadOwner();
    if (!owner || owner.pid !== existing.pid || owner.generation !== existing.generation || !await verifyIdleOwner(owner)) {
      throw failure('PAPERECHO_LEGACY_OWNER_ACTIVE');
    }
    restore = await stopLegacyOwner(root,owner,childEnv);
    port = new URL(owner.endpoint).port;
  }
  if (process.versions.electron) childEnv.ELECTRON_RUN_AS_NODE = '1';
  const worker = new URL('./legacy_source_workbench_child.mjs',import.meta.url);
  const child = fork(worker,[root,JSON.stringify(origins),project.build,port],{
    cwd:root,env:childEnv,execArgv:[],stdio:['ignore','ignore','ignore','ipc'],
  });
  let requestId = 0;
  const pending = new Map();
  function clear() {
    for (const entry of pending.values()) entry.reject(failure('PAPERECHO_LEGACY_WORKBENCH_UNAVAILABLE'));
    pending.clear();
  }
  child.on('exit',clear);
  child.on('error',clear);
  child.on('disconnect',clear);
  child.on('message',({id,result,error}) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (error) entry.reject(failure(error));
    else entry.resolve(result);
  });
  function call(operation, value, id = ++requestId) {
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(failure('PAPERECHO_LEGACY_WORKBENCH_UNAVAILABLE'));
      },15000);
      pending.set(id,{resolve:value=>{clearTimeout(timer);resolve(value);},
        reject:error=>{clearTimeout(timer);reject(error);}});
      if (id !== 0) child.send({operation,value,id},error=>{
        if (error) {pending.get(id)?.reject(failure('PAPERECHO_LEGACY_WORKBENCH_UNAVAILABLE'));pending.delete(id);}
      });
    });
  }
  try {
    const app = await call('ready',null,0);
    return {...app,owned:true,paths:{userDataRoot:root},discoverReadOwner,
      async issueEmbed(origin) {
        const {url,id} = await call('issue',origin);
        return {url,revoke:()=>call('revoke',id)};
      },
      async finish() { if (child.connected) await call('close'); await restore?.(); },
    };
  } catch (error) {
    if (child.connected) child.disconnect();
    await restore?.();
    throw error;
  }
}
