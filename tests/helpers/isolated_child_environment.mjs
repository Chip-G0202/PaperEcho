import fs from 'node:fs';
import path from 'node:path';
import {resolveRuntimePaths} from '../../workflow/tools/lib/runtime_config.mjs';
import {repositoryRoot,fixtureBase,homeEnvironment,assertIsolatedPath,assertRuntimeTargets} from './isolated_runtime_fixture.mjs';

const tools=['PATH','SystemRoot','WINDIR','COMSPEC','PWSH_PATH'];
const paths=['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TMPDIR','TMP','TEMP',
  'PAPERECHO_APPLICATION_ROOT','PAPERECHO_RESOURCE_ROOT','PAPERECHO_DATA_ROOT','PAPERECHO_CACHE_ROOT',
  'PAPERECHO_CONFIG','PAPERECHO_APPLICATION_CONFIG','ZOTERO_PROJECT_ROOT','review_results_ROOT'];
const allowed=new Set([...tools,...paths,'PAPERECHO_LAYOUT','PAPERECHO_WORKSPACE_ID','PAPERECHO_SKIP_DOTENV','ELECTRON_RUN_AS_NODE']);
function ownedRoot(root){
  assertIsolatedPath(repositoryRoot,root);assertIsolatedPath(fixtureBase,root);
  if(path.resolve(root)===path.resolve(fixtureBase)||!fs.lstatSync(root).isDirectory())throw new Error('TEST_CHILD_ROOT_INVALID');
}
// Read-only, including checks of ancestors and all resolved runtime destinations.
export function validateChildEnvironment(root,env){
  ownedRoot(root);
  for(const [key,value] of Object.entries(env)){
    if(!allowed.has(key)||typeof value!=='string')throw new Error('TEST_CHILD_ENV_INVALID');
    if(paths.includes(key))assertIsolatedPath(root,value);
  }
  for(const key of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TMPDIR','TMP','TEMP'])assertIsolatedPath(root,env[key]);
  if(env.PAPERECHO_SKIP_DOTENV!=='1')throw new Error('TEST_CHILD_DOTENV_FORBIDDEN');
  return assertRuntimeTargets(root,resolveRuntimePaths({env,homeDir:env.HOME}));
}
export function planChildEnvironment(root,childRoot,{applicationRoot,runtimeEnv={},hostEnv=process.env}={}){
  ownedRoot(root);assertIsolatedPath(root,childRoot);
  const env={};
  // Never spread the ambient environment: no tokens, NODE_OPTIONS, npm config or proxy settings.
  for(const key of tools)if(typeof hostEnv[key]==='string')env[key]=hostEnv[key];
  Object.assign(env,homeEnvironment(childRoot),{PAPERECHO_LAYOUT:'installed',
    PAPERECHO_APPLICATION_ROOT:applicationRoot,PAPERECHO_DATA_ROOT:path.join(childRoot,'data'),PAPERECHO_CACHE_ROOT:path.join(childRoot,'cache')});
  for(const [key,value] of Object.entries(runtimeEnv)){
    if(!allowed.has(key))throw new Error('TEST_CHILD_ENV_INVALID');
    if(value!==undefined)env[key]=value;
  }
  if(env.PAPERECHO_LAYOUT==='portable'&&!runtimeEnv.PAPERECHO_CACHE_ROOT)env.PAPERECHO_CACHE_ROOT=path.join(env.PAPERECHO_DATA_ROOT,'.cache');
  validateChildEnvironment(root,env);return env;
}
export function createIsolatedTestChild(root,options){
  // Validate every override before the first write; mkdir/mkdtemp cannot target a foreign root.
  planChildEnvironment(root,path.join(root,'child-preflight-not-created'),options);
  const owner=fs.lstatSync(root),childRoot=fs.mkdtempSync(path.join(root,'child-'));
  fs.chmodSync(childRoot,0o700);const identity=fs.lstatSync(childRoot);let closed=false;
  const env=planChildEnvironment(root,childRoot,options);
  for(const key of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TMPDIR','TMP','TEMP']){
    validateChildEnvironment(root,env);fs.mkdirSync(env[key],{recursive:true});
  }
  function cleanup(target=childRoot){
    if(target!==childRoot)throw new Error('TEST_CHILD_CLEANUP_SCOPE');
    if(closed)return;
    ownedRoot(root);assertIsolatedPath(root,childRoot);
    const now=fs.lstatSync(childRoot),parent=fs.lstatSync(root);
    if(parent.dev!==owner.dev||parent.ino!==owner.ino||now.dev!==identity.dev||now.ino!==identity.ino||!now.isDirectory())throw new Error('TEST_CHILD_CLEANUP_IDENTITY');
    fs.rmSync(childRoot,{recursive:true,force:false});closed=true;
  }
  return {root:childRoot,env,validate:()=>validateChildEnvironment(root,env),cleanup};
}
