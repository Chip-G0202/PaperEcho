import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {isolatedFixture,assertIsolatedPath} from './isolated_runtime_fixture.mjs';
import {createIsolatedTestChild,planChildEnvironment,validateChildEnvironment} from './isolated_child_environment.mjs';
import {migrationChildEnvironment} from './upgrade_migration_process.mjs';

const moduleURL=name=>new URL(name,import.meta.url).href;
const defaults=f=>({applicationRoot:path.join(f.root,'program')});
test('read-only child planning checks final configuration, secret, log and cache paths without creating directories',t=>{
  const f=isolatedFixture(t),before=fs.readdirSync(f.root),childRoot=path.join(f.root,'not-created');
  const env=planChildEnvironment(f.root,childRoot,defaults(f)),paths=validateChildEnvironment(f.root,env);
  for(const value of [env.HOME,env.USERPROFILE,env.APPDATA,env.LOCALAPPDATA,env.TMPDIR,paths.configPath,paths.secretPath,paths.logsRoot,paths.cacheRoot])assertIsolatedPath(f.root,value);
  assert.deepEqual(fs.readdirSync(f.root),before);assert.equal(fs.existsSync(childRoot),false);
});
test('only tool variables are inherited; private home replaces Windows-only parent profiles and removes credentials/injection',t=>{
  const f=isolatedFixture(t),scope=createIsolatedTestChild(f.root,{...defaults(f),hostEnv:{PATH:process.env.PATH,HOME:'/outside',LOCALAPPDATA:'C:\\Users\\Real',USERPROFILE:'/outside',SEMANTIC_SCHOLAR_API_KEY:'dummy-not-forwarded',NODE_OPTIONS:'--require forbidden',HTTPS_PROXY:'http://forbidden'}});
  try{
    for(const key of ['SEMANTIC_SCHOLAR_API_KEY','NODE_OPTIONS','HTTPS_PROXY'])assert.equal(Object.hasOwn(scope.env,key),false);
    for(const key of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TMPDIR','TMP','TEMP'])assertIsolatedPath(scope.root,scope.env[key]);
    assert.equal(scope.env.PATH,process.env.PATH);assert.equal(scope.env.PAPERECHO_SKIP_DOTENV,'1');
  }finally{scope.cleanup();}
});
test('packaged portable overrides retain layout, private temp and empty PATH without host profile inheritance',t=>{
  const f=isolatedFixture(t),app=path.join(f.root,'portable-app');
  const scope=createIsolatedTestChild(f.root,{applicationRoot:app,runtimeEnv:{PATH:'',PAPERECHO_LAYOUT:'portable',PAPERECHO_DATA_ROOT:path.join(app,'data'),ELECTRON_RUN_AS_NODE:'1'}});
  try{const paths=scope.validate();assert.equal(paths.layout,'portable');assert.equal(paths.applicationRoot,app);assert.equal(paths.userDataRoot,path.join(app,'data'));assert.equal(paths.cacheRoot,path.join(app,'data','.cache'));assert.equal(scope.env.PATH,'');assertIsolatedPath(scope.root,scope.env.HOME);}
  finally{scope.cleanup();}
});
test('actual child resolves its private HOME and writes config, SecretService, cache and runtime log only inside fixture',t=>{
  const f=isolatedFixture(t),scope=createIsolatedTestChild(f.root,defaults(f));
  const code=`
    import fs from 'node:fs';import path from 'node:path';import os from 'node:os';import assert from 'node:assert/strict';
    import {validateChildEnvironment} from ${JSON.stringify(moduleURL('./isolated_child_environment.mjs'))};
    import {prepareRuntimePaths} from ${JSON.stringify(moduleURL('../../workflow/tools/lib/runtime_config.mjs'))};
    import {SecretService} from ${JSON.stringify(moduleURL('../../workflow/tools/lib/control_credentials_service.mjs'))};
    import {RuntimeLog} from ${JSON.stringify(moduleURL('../../workflow/tools/lib/runtime_logging.mjs'))};
    const paths=validateChildEnvironment(process.argv[1],process.env);assert.equal(os.homedir(),process.env.HOME);
    prepareRuntimePaths(paths);fs.mkdirSync(path.dirname(paths.configPath),{recursive:true});fs.writeFileSync(paths.configPath,'{}');
    await new SecretService({root:paths.userDataRoot,env:process.env}).replace('SEMANTIC_SCHOLAR_API_KEY','dummy-private-child-key');
    fs.writeFileSync(path.join(paths.cacheRoot,'dummy-cache'),'dummy');
    const log=new RuntimeLog({env:process.env});await log.write('RUNNER_STARTED');
    console.log(JSON.stringify({config:fs.existsSync(paths.configPath),secret:fs.existsSync(paths.secretPath),cache:fs.existsSync(path.join(paths.cacheRoot,'dummy-cache')),log:fs.existsSync(path.join(paths.logsRoot,'runtime.jsonl'))}));`;
  try{
    scope.validate();const child=spawnSync(process.execPath,['--input-type=module','-e',code,f.root],{env:scope.env,cwd:scope.root,encoding:'utf8',timeout:10000});
    assert.equal(child.status,0,child.stderr.slice(0,800));assert.deepEqual(JSON.parse(child.stdout),{config:true,secret:true,cache:true,log:true});
  }finally{scope.cleanup();}
});
test('foreign paths, missing HOME, path traversal, unknown variables and linked destinations fail closed before writes',t=>{
  const f=isolatedFixture(t),before=fs.readdirSync(f.root);
  for(const runtimeEnv of [{HOME:'C:\\Users\\Actual'},{PAPERECHO_DATA_ROOT:path.join(f.root,'..','outside')},{SEMANTIC_SCHOLAR_API_KEY:'dummy'},{PAPERECHO_SKIP_DOTENV:'0'}]){
    assert.throws(()=>createIsolatedTestChild(f.root,{...defaults(f),runtimeEnv}),/TEST_PATH_NOT_ISOLATED|TEST_CHILD_/);
    assert.deepEqual(fs.readdirSync(f.root),before);
  }
  const scope=createIsolatedTestChild(f.root,defaults(f));
  try{
    const broken={...scope.env};delete broken.HOME;assert.throws(()=>validateChildEnvironment(f.root,broken),/TEST_PATH_NOT_ISOLATED/);
    fs.symlinkSync(scope.env.HOME,path.join(scope.root,'link'),process.platform==='win32'?'junction':'dir');
    assert.throws(()=>validateChildEnvironment(f.root,{...scope.env,PAPERECHO_DATA_ROOT:path.join(scope.root,'link','data')}),/TEST_PATH_NOT_ISOLATED/);
  }finally{scope.cleanup();}
});
test('independent concurrent child roots and identity-bound cleanup cannot remove peer data or follow nested links',t=>{
  const f=isolatedFixture(t),a=createIsolatedTestChild(f.root,defaults(f)),b=createIsolatedTestChild(f.root,defaults(f));
  try{
    assert.notEqual(a.root,b.root);fs.writeFileSync(path.join(b.root,'sentinel'),'dummy');
    assert.throws(()=>a.cleanup(b.root),/TEST_CHILD_CLEANUP_SCOPE/);
    fs.symlinkSync(b.root,path.join(a.root,'peer'),process.platform==='win32'?'junction':'dir');
    a.cleanup();assert.equal(fs.readFileSync(path.join(b.root,'sentinel'),'utf8'),'dummy');b.validate();
  }finally{a.cleanup();b.cleanup();}
});
test('migration adapter sanitizes both child OS environment and the runtime environment sent to the service',t=>{
  const f=isolatedFixture(t),hostEnv={PAPERECHO_LAYOUT:'installed',PAPERECHO_APPLICATION_ROOT:path.join(f.root,'new-program'),PAPERECHO_DATA_ROOT:path.join(f.root,'host-data'),PAPERECHO_SKIP_DOTENV:'1'};
  const scope=migrationChildEnvironment({root:f.root,hostEnv},{PATH:'',ELECTRON_RUN_AS_NODE:'1'});
  try{assert.equal(scope.env.PATH,'');assert.equal(scope.env.ELECTRON_RUN_AS_NODE,'1');assert.equal(scope.env.PAPERECHO_DATA_ROOT,hostEnv.PAPERECHO_DATA_ROOT);scope.validate();}
  finally{scope.cleanup();}
});

test('child and grandchild inherit OS write restrictions even with an empty grandchild environment',t=>{
  assert.equal(process.env.PAPERECHO_TEST_WRITE_SANDBOX,'1','use the sandbox verification entry; never probe writes unconfined');
  const f=isolatedFixture(t),scope=createIsolatedTestChild(f.root,defaults(f));
  // A synthetic, absent workspace path outside tests/runs: never a production target.
  const denied=path.resolve('tests','denied-'+path.basename(scope.root));
  assert.equal(fs.existsSync(denied),false);
  const grandchild=`try{require('node:fs').writeFileSync(${JSON.stringify(denied)},'dummy');process.exitCode=2;}catch(e){process.exitCode=['EPERM','EACCES'].includes(e.code)?0:3;}`;
  const code=`const fs=require('node:fs'),cp=require('node:child_process');let blocked=false;try{fs.writeFileSync(${JSON.stringify(denied)},'dummy');}catch(e){blocked=['EPERM','EACCES'].includes(e.code);}const r=cp.spawnSync(process.execPath,['-e',${JSON.stringify(grandchild)}],{env:{}});process.exitCode=blocked&&r.status===0?0:4;`;
  try{
    scope.validate();const child=spawnSync(process.execPath,['-e',code],{env:scope.env,encoding:'utf8',timeout:10000});
    assert.equal(child.status,0,child.stderr.slice(0,500));assert.equal(fs.existsSync(denied),false);
  }finally{scope.cleanup();}
});
