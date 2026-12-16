import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { activeCoreRecordPath } from '../../workflow/tools/lib/active_core.mjs';
import { startupLocationFile } from '../../workflow/tools/lib/startup_location.mjs';

const canonical = {
  schemaVersion:6, mode:'local', common:{projectRoot:'..',llm:{enabled:false,mode:'disabled'}},
  local:{input:'../input.json',outputRoot:'../output'},
};

test('packaged DSH can recover an unbound workspace without guessing, overwriting or bypassing owners',
  {skip:process.platform !== 'darwin'}, async t => {
  const root=await fs.mkdtemp(path.resolve('tests/runs/dsh-workspace-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const env={PATH:process.env.PATH,HOME:path.join(root,'build-home'),TMPDIR:root,
    npm_config_userconfig:path.join(root,'empty.npmrc'),npm_config_globalconfig:path.join(root,'empty-global.npmrc'),
    npm_config_cache:path.join(root,'npm-cache'),PAPERECHO_SKIP_DOTENV:'1'};
  await fs.mkdir(env.HOME);
  const {archive}=JSON.parse(execFileSync(process.execPath,['integrations/dsh-paperecho/pack.mjs',root,'--application'],
    {env,encoding:'utf8',timeout:30000}));
  execFileSync('/usr/bin/tar',['-xf',archive,'-C',root]);
  const entry=pathToFileURL(path.join(root,'package/application.js')).href;
  const call=(home,body)=>execFileSync(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict';
    import fs from 'node:fs/promises';
    import path from 'node:path';
    import {apply,openWorkbench} from ${JSON.stringify(entry)};
    const origins=['dsh-app://app'];
    const home=process.env.HOME;
    const workspace=path.join(home,'Library/Application Support/PaperEcho/default');
    const selection=path.join(home,'Library/Application Support/PaperEcho/.startup/location.json');
    const readSelection=async()=>JSON.parse(await fs.readFile(selection,'utf8')).dataRoot;
    async function run(operation, fn=()=>{}, chooser) {
      const app=await openWorkbench(origins,operation,undefined,chooser);
      try {
        assert.equal(app.owned,true);
        assert.equal((await fetch(app.url+'/api/ready').then(res=>res.json())).ready,true);
        await fn(app);
      } finally { await app.finish(); }
    }
    ${body}
  `],{env:{...env,HOME:home},encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe']});
  async function scenario(name,config) {
    const home=path.join(root,name);
    const data=path.join(home,'Library/Application Support/PaperEcho/default');
    await fs.mkdir(home);
    if(config) {
      await fs.mkdir(path.join(data,'config'),{recursive:true,mode:0o700});
      await fs.writeFile(path.join(data,'config/paperecho.config.json'),JSON.stringify(config),{mode:0o600});
      await fs.writeFile(path.join(data,'input.json'),'[]');
    }
    return {home,data};
  }

  const fresh=await scenario('fresh');
  call(fresh.home,`
  await assert.rejects(openWorkbench(origins),/PAPERECHO_SETUP_REQUIRED/);
  await assert.rejects(fs.access(workspace),{code:'ENOENT'});
  await assert.rejects(fs.access(selection),{code:'ENOENT'});
  await run('setup',async app=>{
    assert.equal(app.paths.userDataRoot,workspace);
    const ticket=await app.issueEmbed(origins[0]);
    assert.match(ticket.url,/__dsh-workbench/);
  });`);

  const actual=await scenario('configured-unbound',canonical);
  call(actual.home,`
    const cfg=path.join(workspace,'config/paperecho.config.json');
    const before=await fs.readFile(cfg,'utf8');
    await assert.rejects(openWorkbench(origins),/PAPERECHO_WORKSPACE_BINDING_REQUIRED/);
    await assert.rejects(openWorkbench(origins,'setup'),/PAPERECHO_WORKSPACE_BINDING_REQUIRED/);
    await assert.rejects(openWorkbench(origins,'choose',undefined,async()=>null),/PAPERECHO_WORKSPACE_CANCELLED/);
    await assert.rejects(fs.access(selection),{code:'ENOENT'});
    await run('associate',async app=>assert.equal(app.paths.userDataRoot,workspace));
    assert.equal(await fs.readFile(cfg,'utf8'),before);
    assert.equal(await readSelection(),workspace);
    await run('open',async app=>assert.equal(app.paths.userDataRoot,workspace));
    await assert.rejects(openWorkbench(origins,'create'),/PAPERECHO_WORKSPACE_ALREADY_SELECTED/);

  // A reinstall can have an intact approved binding and no startup selection.
  await fs.unlink(selection);
  await assert.rejects(openWorkbench(origins,'setup'),/PAPERECHO_WORKSPACE_ALREADY_SELECTED/);
  await run('open',async app=>{
    assert.equal(app.paths.userDataRoot,workspace);
    const owner=await app.discoverReadOwner();
    assert.equal(owner.endpoint,app.url);
    assert.equal(owner.generation,app.identity.generation);
  });
  await assert.rejects(fs.access(selection),{code:'ENOENT'});
  `);

  const sourceCase=await scenario('source-discovery',canonical);
  const source=path.join(sourceCase.home,'original-project');
  await fs.mkdir(source);
  const sourceArchive=path.join(root,'source.tar');
  execFileSync('git',['archive','--output='+sourceArchive,'HEAD']);
  execFileSync('/usr/bin/tar',['-xf',sourceArchive,'-C',source]);
  await fs.symlink(path.resolve('node_modules'),path.join(source,'node_modules'),'dir');
  await fs.writeFile(path.join(source,'config/paperecho.config.json'),JSON.stringify(canonical),{mode:0o600});
  await fs.writeFile(path.join(source,'input.json'),'[]');
  const cron=path.join(sourceCase.home,'.hermes/cron');
  await fs.mkdir(cron,{recursive:true,mode:0o700});
  await fs.writeFile(path.join(cron,'jobs.json'),JSON.stringify({jobs:[{
    enabled:true,workdir:source,skills:['paperecho-local'],
  }]}),{mode:0o600});
  call(sourceCase.home,`
    const source=path.join(home,'original-project');
    await fs.mkdir(path.dirname(selection),{recursive:true,mode:0o700});
    await fs.writeFile(selection,JSON.stringify({schemaVersion:1,dataRoot:workspace}),{mode:0o600});
    await assert.rejects(openWorkbench(origins),/PAPERECHO_LEGACY_CONFIRM_REQUIRED/);
    await run('legacy',async app=>{
      assert.equal(app.paths.userDataRoot,source);
      const {workspace:identity}=await fetch(app.url+'/api/ready').then(res=>res.json());
      assert.equal((await app.discoverReadOwner()).workspace,identity);
      const frame=await app.issueEmbed(origins[0]);
      const response=await fetch(frame.url,{headers:{'Sec-Fetch-Dest':'iframe',Referer:origins[0]+'/'}});
      assert.equal(response.status,200);
      assert.match(response.headers.get('Content-Security-Policy'),/frame-ancestors dsh-app:/);
      await assert.rejects(openWorkbench(origins),/PAPERECHO_LEGACY_OWNER_ACTIVE/);
    });
    await fs.unlink(path.join(home,'.hermes/cron/jobs.json'));
    await run('open',async app=>assert.equal(app.paths.userDataRoot,source));
    assert.equal(await readSelection(),workspace);
    assert.equal(await fs.readFile(path.join(source,'input.json'),'utf8'),'[]');
  `);

  const historical=await scenario('legacy',{...canonical,schemaVersion:2});
  call(historical.home,`
    await assert.rejects(openWorkbench(origins,'choose',undefined,async()=>workspace),
      {code:'MIGRATION_CANONICAL_CONFIG_REQUIRED'});
    await assert.rejects(fs.access(selection),{code:'ENOENT'});
  `);
  await assert.rejects(fs.access(activeCoreRecordPath(historical.data,{HOME:historical.home})),{code:'ENOENT'});

  const multiple=await scenario('multiple');
  const registration=path.dirname(activeCoreRecordPath(multiple.data,{HOME:multiple.home}));
  await fs.mkdir(registration,{recursive:true,mode:0o700});
  for(const name of ['a','b']) await fs.writeFile(path.join(registration,name.repeat(64)+'.json'),'{}',{mode:0o600});
  call(multiple.home,`
    await assert.rejects(openWorkbench(origins),/PAPERECHO_WORKSPACE_BINDING_REQUIRED/);
    await run('create',async app=>{
      assert.match(path.basename(app.paths.userDataRoot),/^dsh-/);
      assert.equal(await readSelection(),app.paths.userDataRoot);
    });
    await assert.rejects(fs.access(workspace),{code:'ENOENT'});
  `);
  assert.equal((await fs.readdir(registration)).length,3);

  const busy=await scenario('busy',canonical);
  call(busy.home,`
    const url=${JSON.stringify(pathToFileURL(path.resolve('desktop/browser-workbench/start.mjs')).href)};
    const {startBrowserWorkbench}=await import(url);
    const otherProgram=path.join(home,'other-program');
    await fs.mkdir(otherProgram);
    const owner=await startBrowserWorkbench({port:0,applicationRoot:otherProgram,
      env:{...process.env,PAPERECHO_LAYOUT:'installed',PAPERECHO_DATA_ROOT:workspace}});
    try {
      await assert.rejects(openWorkbench(origins,'associate'),{code:'CORE_WORKSPACE_BUSY'});
      await assert.rejects(fs.access(selection),{code:'ENOENT'});
    } finally { await owner.finish(); }
    await run('choose',async app=>assert.equal(app.paths.userDataRoot,workspace),async()=>workspace);
  `);
  assert.equal(JSON.parse(await fs.readFile(startupLocationFile({HOME:busy.home}),'utf8')).dataRoot,busy.data);

  const native=await scenario('native-picker',canonical);
  call(native.home,`
    const {createServer}=await import('node:http');
    const {once}=await import('node:events');
    const effects=[];
    let handler, picks=0;
    const peer={principal:{kind:'owner'}};
    const apiPeer={principal:{kind:'owner'}};
    const browserCookie='dsh-desktop-session='+'z'.repeat(43);
    const apiCookie='dsh-auth-'+'q'.repeat(43)+'=v2.body.signature';
    apply({
      tools:{register:()=>()=>{}},
      webServer:{register(route){handler=route.handler;return ()=>{};},getOrigin:()=> 'http://127.0.0.1:54217'},
      connection:{browserPeer:Symbol('in-process'),createSharedFetchHandler(){},admit(req){
        if (req.headers.cookie?.includes(browserCookie)) return {peer};
        if (req.headers.cookie?.includes(apiCookie)) return {peer:apiPeer};
        return {rejection:403};
      }},
      inject(names, callback){
        if(names[0]==='directoryPicker') callback({
          directoryPicker:{capability:()=>({kind:'native',pick:async()=>{picks++;return workspace;}})},
          effect:fn=>effects.push(fn()),
        });
        else if(names[0]==='connection.authentication') callback({connection:this.connection,effect:fn=>effects.push(fn())});
      },
      effect(fn){effects.push(fn());},
    });
    const server=createServer(handler);
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const base='http://127.0.0.1:'+server.address().port+'/paperecho-workbench/open';
    const request=(surface,admitted,operation='choose',tab='a')=>fetch(base,{method:'POST',headers:{
      'X-PaperEcho-Surface':surface,'X-PaperEcho-Tab':tab.repeat(36),'X-PaperEcho-Operation':operation,
      ...(admitted?{Cookie:browserCookie}:{Cookie:apiCookie+'; dsh-desktop-session='+'y'.repeat(43)})
    },body:'{"path":"/must-not-be-used"}'});
    try {
      assert.equal((await request('desktop',false)).status,403);
      const web=await request('web',true);
      assert.equal((await web.json()).error,'PAPERECHO_DIRECTORY_PICKER_UNAVAILABLE');
      assert.equal(picks,0);
      const cfg=path.join(workspace,'config/paperecho.config.json');
      const valid=await fs.readFile(cfg,'utf8');
      const invalid=JSON.parse(valid);
      invalid.local.input_path='input.json';
      await fs.writeFile(cfg,JSON.stringify(invalid));
      const rejected=await request('desktop',true,'associate');
      assert.equal(rejected.status,503);
      assert.equal((await rejected.json()).error,'PAPERECHO_WORKSPACE_CONFIG_INVALID');
      await assert.rejects(fs.access(selection),{code:'ENOENT'});
      await fs.writeFile(cfg,valid);
      const selected=await request('desktop',true);
      assert.equal(selected.status,200);
      const first=new URL((await selected.json()).url);
      assert.match(first.pathname,/__dsh-workbench/);
      assert.equal(picks,1);
      assert.equal(await readSelection(),workspace);
      assert.equal((await request('close',true,'open')).status,200);
      const reopened=new URL((await (await request('desktop',true,'open','b')).json()).url);
      assert.equal(reopened.origin,first.origin);
      assert.notEqual(reopened.pathname,first.pathname);
      const stale=await fetch(first,{headers:{Referer:'dsh-app://app/','Sec-Fetch-Dest':'iframe'}});
      assert.equal(stale.status,403);
      const current=await fetch(reopened,{headers:{Referer:'dsh-app://app/','Sec-Fetch-Dest':'iframe'}});
      assert.equal(current.status,200);
    } finally {
      for (const cleanup of effects.reverse()) await cleanup();
      server.close();
    }
  `);
  const nativeRecord=activeCoreRecordPath(native.data,{HOME:native.home});
  const binding=JSON.parse(await fs.readFile(nativeRecord,'utf8'));
  assert.match(binding.workspaceVolumeIdentity,/^[a-f0-9-]+:\d+:\d+$/);
  binding.workspaceIdentity=binding.workspaceIdentity.replace(/^\d+:/,'0:');
  await fs.writeFile(nativeRecord,JSON.stringify(binding));
  call(native.home,`await run('open',async app=>assert.equal(app.paths.userDataRoot,workspace));`);

  const detached=native.data+'-detached';
  await fs.rename(native.data,detached);
  await fs.symlink(detached,native.data);
  call(native.home,`await assert.rejects(openWorkbench(origins),{code:'RUNTIME_PATH_LINK_UNSAFE'});`);
  await fs.unlink(native.data);
  await fs.cp(detached,native.data,{recursive:true});
  call(native.home,`await assert.rejects(openWorkbench(origins),{code:'CORE_WORKSPACE_REPLACED'});`);
  await fs.rename(native.data,native.data+'-copy');
  await fs.rename(detached,native.data);
  const anotherVolume={...binding,workspaceVolumeIdentity:binding.workspaceVolumeIdentity.replace(/^[^:]+:/,'11111111-1111-1111-1111-111111111111:')};
  await fs.writeFile(nativeRecord,JSON.stringify(anotherVolume));
  call(native.home,`await assert.rejects(openWorkbench(origins),{code:'CORE_WORKSPACE_REPLACED'});`);

  delete binding.workspaceVolumeIdentity;
  const staleBinding=JSON.stringify(binding);
  await fs.writeFile(nativeRecord,staleBinding);
  call(native.home,`
    const peer=Symbol('host-browser');
    let handler,response;
    apply({
      tools:{register:()=>()=>{}},
      webServer:{register(route){handler=route.handler;return ()=>{};},getOrigin:()=> 'http://127.0.0.1:54217'},
      connection:{browserPeer:peer,admit:()=>({peer})},
      effect(fn){fn();},
    });
    await handler({method:'POST',headers:{
      'x-paperecho-surface':'desktop','x-paperecho-tab':'a'.repeat(36),'x-paperecho-operation':'open',
    }},{writeHead(status){response={status};return this;},end(body){response.body=JSON.parse(body);}});
    assert.deepEqual(response,{status:503,body:{error:'CORE_WORKSPACE_REPLACED'}});
  `);
  assert.equal(await fs.readFile(nativeRecord,'utf8'),staleBinding);
  call(native.home,`
    const {acquireWorkflowLease,releaseRunLease}=await import(${JSON.stringify(pathToFileURL(path.resolve('workflow/tools/recovery/operation_ledger.mjs')).href)});
    await assert.rejects(openWorkbench(origins,'reassociate',undefined,async()=>workspace+'-copy'),/PAPERECHO_REASSOCIATION_TARGET_MISMATCH/);
    const runRoot=path.join(workspace,'.cache','workbench');
    const lease=await acquireWorkflowLease({runRoot,runId:'test-owner',profile:'fixture',ttlMs:3000});
    assert.equal(lease.acquired,true);
    try { await assert.rejects(openWorkbench(origins,'reassociate',undefined,async()=>workspace),{code:'CORE_WORKSPACE_BUSY'}); }
    finally { await releaseRunLease(lease); }
    await run('reassociate',async app=>assert.equal(app.paths.userDataRoot,workspace),async()=>workspace);
  `);
  assert.equal(JSON.parse(await fs.readFile(nativeRecord,'utf8')).revision,binding.revision+1);
  const archivedBinding=nativeRecord+'.replaced-'+createHash('sha256').update(JSON.stringify(JSON.parse(staleBinding))).digest('hex');
  assert.deepEqual(JSON.parse(await fs.readFile(archivedBinding,'utf8')),JSON.parse(staleBinding));
  assert.equal((await fs.stat(archivedBinding)).mode&0o777,0o600);
  call(native.home,`await run('open',async app=>assert.equal(app.paths.userDataRoot,workspace));`);
});
