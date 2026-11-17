import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const repositoryRoot=fileURLToPath(new URL('../../',import.meta.url));
export const fixtureBase=path.join(repositoryRoot,'tests/runs');
let active=false;
const fail=()=>{throw new Error('TEST_PATH_NOT_ISOLATED');};

// No writes. Reject foreign paths before inspecting any filesystem metadata.
export function assertIsolatedPath(root,target){
  for(const value of [root,target])if(typeof value!=='string'||!path.isAbsolute(value)
    ||value.split(/[\\/]/).includes('..')||process.platform!=='win32'&&/^[a-z]:|^\\/i.test(value))fail();
  const relative=path.relative(root,target);
  if(relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))fail();
  let current=root;
  for(const part of ['',...relative.split(path.sep).filter(Boolean)]){
    if(part)current=path.join(current,part);
    try{if(fs.lstatSync(current).isSymbolicLink())fail();}
    catch(error){if(error.code!=='ENOENT')throw error;}
  }
  return target;
}
export function assertRuntimeTargets(root,paths){
  for(const key of ['applicationRoot','resourceRoot','userDataRoot','cacheRoot','logsRoot','tempRoot','configPath','secretPath'])assertIsolatedPath(root,paths[key]);
  return paths;
}
export function homeEnvironment(root){
  return {HOME:path.join(root,'home'),USERPROFILE:path.join(root,'home'),APPDATA:path.join(root,'profile/roaming'),LOCALAPPDATA:path.join(root,'profile/local'),TMPDIR:path.join(root,'tmp'),TMP:path.join(root,'tmp'),TEMP:path.join(root,'tmp'),PAPERECHO_SKIP_DOTENV:'1'};
}

// Each Node test worker owns one fixture at a time. All deletion is inode-bound.
export function isolatedFixture(t){
  if(active)throw new Error('TEST_FIXTURE_OVERLAP');
  const actual=fs.realpathSync(repositoryRoot);
  if(path.resolve(actual)!==path.resolve(repositoryRoot))fail();
  assertIsolatedPath(repositoryRoot,fixtureBase);
  fs.mkdirSync(fixtureBase,{recursive:true});
  const root=fs.mkdtempSync(path.join(fixtureBase,'isolated-'));
  const identity=fs.lstatSync(root),env=homeEnvironment(root);
  const keys=[...Object.keys(env),'PAPERECHO_LAYOUT','PAPERECHO_APPLICATION_ROOT','PAPERECHO_RESOURCE_ROOT','PAPERECHO_DATA_ROOT','PAPERECHO_CACHE_ROOT','PAPERECHO_CONFIG','PAPERECHO_APPLICATION_CONFIG','PAPERECHO_WORKSPACE_ID','ZOTERO_PROJECT_ROOT','review_results_ROOT'];
  const before=new Map(keys.map(key=>[key,process.env[key]]));
  for(const key of keys)delete process.env[key];
  Object.assign(process.env,env);active=true;let closed=false;
  function cleanup(target=root){
    if(target!==root)fail();
    if(closed)return;
    try{
      assertIsolatedPath(fixtureBase,root);
      const now=fs.lstatSync(root);
      if(now.dev!==identity.dev||now.ino!==identity.ino||!now.isDirectory())fail();
      // fs.rm removes nested links themselves; it does not traverse their targets.
      fs.rmSync(root,{recursive:true,force:false});closed=true;
    }finally{
      for(const [key,value] of before)if(value===undefined)delete process.env[key];else process.env[key]=value;
      active=false;
    }
  }
  t.after(()=>cleanup());
  return {root,env,check:target=>assertIsolatedPath(root,target),paths:paths=>assertRuntimeTargets(root,paths),cleanup};
}

// Extra enforcement for child probes when the parent uses Node's permission mode.
export function childPermissionArgs(root){
  assertIsolatedPath(fixtureBase,root);
  return process.permission?['--permission','--allow-fs-read=*',`--allow-fs-write=${root}`]:[];
}
