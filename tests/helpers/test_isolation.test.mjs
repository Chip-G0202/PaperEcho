import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {resolveRuntimePaths} from '../../workflow/tools/lib/runtime_config.mjs';
import {fixtureBase,isolatedFixture,assertIsolatedPath,assertRuntimeTargets,childPermissionArgs} from './isolated_runtime_fixture.mjs';
import {preflight} from './test_isolation_preflight.mjs';

test('read-only preflight confines each layout without creating any target',()=>{
  assert.deepEqual(preflight(),{layouts:3,targetsConfined:true,writes:0});
});
test('Windows-style fixture variables on macOS use explicit private data/cache roots, independent of real HOME',t=>{
  const f=isolatedFixture(t),app=path.join(f.root,'app');
  const env={...f.env,PAPERECHO_LAYOUT:'installed',PAPERECHO_APPLICATION_ROOT:app,PAPERECHO_DATA_ROOT:path.join(f.root,'data'),PAPERECHO_CACHE_ROOT:path.join(f.root,'cache'),PAPERECHO_WORKSPACE_ID:'research-a'};
  const paths=assertRuntimeTargets(f.root,resolveRuntimePaths({env}));
  assert.equal(paths.userDataRoot,env.PAPERECHO_DATA_ROOT);assert.equal(paths.cacheRoot,env.PAPERECHO_CACHE_ROOT);assert.equal(fs.existsSync(paths.userDataRoot),false);
  assert.equal(assertIsolatedPath(f.root,paths.configPath),paths.configPath);
  assert.throws(()=>assertIsolatedPath(f.root,path.join(f.root,'..','outside')),/TEST_PATH_NOT_ISOLATED/);
  assert.throws(()=>assertIsolatedPath(f.root,'C:\\untrusted\\data'),/TEST_PATH_NOT_ISOLATED/);
});
test('missing or escaped roots and symlink destinations fail before writing; cleanup cannot remove another root',t=>{
  const f=isolatedFixture(t),data=f.check(path.join(f.root,'data')),protectedDir=f.check(path.join(f.root,'protected'));
  fs.mkdirSync(data);fs.mkdirSync(protectedDir);const sentinel=path.join(protectedDir,'sentinel');fs.writeFileSync(sentinel,'unchanged');
  fs.symlinkSync(protectedDir,path.join(data,'link'),process.platform==='win32'?'junction':'dir');
  assert.throws(()=>assertIsolatedPath(data,path.join(data,'link/sentinel')),/TEST_PATH_NOT_ISOLATED/);
  assert.throws(()=>assertIsolatedPath(f.root,undefined),/TEST_PATH_NOT_ISOLATED/);
  assert.throws(()=>f.cleanup(path.dirname(f.root)),/TEST_PATH_NOT_ISOLATED/);
  assert.equal(fs.readFileSync(sentinel,'utf8'),'unchanged');
});
test('guarded child rejects writes outside its fixture without creating a file',t=>{
  const f=isolatedFixture(t),forbidden=path.join(path.dirname(f.root),'forbidden-probe-'+path.basename(f.root));
  const script=`import fs from 'node:fs';try{fs.writeFileSync(process.argv[1],'blocked');process.exitCode=9;}catch(e){if(e.code!=='ERR_ACCESS_DENIED')throw e;}`;
  // This test exercises the explicit child permission boundary, even in a regular parent.
  const args=childPermissionArgs(f.root);
  const guardedScript=`import {assertIsolatedPath} from ${JSON.stringify(new URL('./isolated_runtime_fixture.mjs',import.meta.url).href)};try{assertIsolatedPath(process.argv[2],process.argv[1]);process.exitCode=9;}catch(e){if(e.message!=='TEST_PATH_NOT_ISOLATED')throw e;}`;
  execFileSync(process.execPath,[...args,'--input-type=module','-e',args.length?script:guardedScript,forbidden,f.root],{env:{...f.env,PATH:process.env.PATH},stdio:'pipe'});
  assert.equal(fs.existsSync(forbidden),false);
});
test('cleanup unlinks an escaping link without removing its separately owned target',t=>{
  const f=isolatedFixture(t);
  const prefix=assertIsolatedPath(fixtureBase,path.join(fixtureBase,'isolation-peer-'));
  const peer=fs.mkdtempSync(prefix),identity=fs.lstatSync(peer);
  t.after(()=>{
    assertIsolatedPath(fixtureBase,peer);const current=fs.lstatSync(peer);
    assert.equal(current.ino,identity.ino);assert.equal(current.dev,identity.dev);fs.rmSync(peer,{recursive:true});
  });
  const sentinel=assertIsolatedPath(peer,path.join(peer,'sentinel'));fs.writeFileSync(sentinel,'unchanged');
  const link=f.check(path.join(f.root,'escaping-link'));fs.symlinkSync(peer,link,process.platform==='win32'?'junction':'dir');
  assert.throws(()=>f.check(path.join(link,'sentinel')),/TEST_PATH_NOT_ISOLATED/);
  f.cleanup();assert.equal(fs.existsSync(f.root),false);assert.equal(fs.readFileSync(sentinel,'utf8'),'unchanged');
});
