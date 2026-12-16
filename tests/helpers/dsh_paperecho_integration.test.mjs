import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { generateKeyPairSync, sign } from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {XMLValidator} from 'fast-xml-parser';
import {apply, inject} from '../../integrations/dsh-paperecho/index.js';
import {validateConfig} from '../../integrations/dsh-paperecho/control-client.js';
import {workbenchReadIdentity} from '../../workflow/tools/web/read_identity.mjs';
import {startControlCenter} from '../../workflow/tools/web/server.mjs';

const packageRoot=path.resolve('integrations/dsh-paperecho');
const workspace = 'a'.repeat(64);
const generation = 'b'.repeat(32);
const ready = {product:'PaperEcho Control Center',protocol:1,bridgeProtocol:1,ready:true,workspace,generation,pid:1,
  instance:'c'.repeat(64),coreBuild:'d'.repeat(64),apiBuild:'e'.repeat(64),assetBuild:'f'.repeat(64)};
async function fixture(t){
  const root=await fs.mkdtemp(path.resolve('tests/runs/dsh-paperecho-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));return root;
}
function context(registry=new Map()){
  const effects=[];let registrations=0,removals=0;
  const ctx={tools:{register(definition){
    if(registry.has(definition.name))throw new Error('DUPLICATE_TOOL');
    assert.equal(typeof definition.execute,'function');assert.equal(typeof definition.output.render,'function');
    assert.equal(definition.parameters.additionalProperties,false);assert.equal(definition.output.schema.type,'object');
    registrations++;registry.set(definition.name,definition);let removed=false;
    return ()=>{if(!removed){removed=true;removals++;registry.delete(definition.name);}};
  }},effect(callback){const cleanup=callback();assert.equal(typeof cleanup,'function');effects.push(cleanup);return cleanup;}};
  return {ctx,registry,dispose(){for(const cleanup of effects.splice(0).reverse())cleanup();},counts:()=>({registrations,removals}),tool:()=>registry.get('paperecho_inspect')};
}
async function fakeServer(t,handler,{unsigned=false}={}){
  const seen=[],sockets=new Set();
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const server=http.createServer((req,res)=>{seen.push({method:req.method,path:req.url,headers:req.headers});handler(req,res,(value,code=200,headers={}) => {
    const text=JSON.stringify(value);
    if(!unsigned){
      const payload=JSON.stringify([req.headers['x-paperecho-read-challenge'],req.url,code,generation,headers['Set-Cookie'] || '',text]);
      headers={...headers,'X-PaperEcho-Read-Generation':generation,'X-PaperEcho-Read-Signature':sign(null,Buffer.from(payload),privateKey).toString('base64url')};
    }
    res.writeHead(code,{'Content-Type':'application/json',...headers});res.end(text);
    return headers;
  });});
  server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));});
  return {endpoint:`http://127.0.0.1:${server.address().port}`,seen,server,workspace,publicKey:publicKey.export({type:'spki',format:'der'}).toString('base64url')};
}
const enable=({endpoint,workspace,publicKey},extra={})=>{const host=context();apply(host.ctx,{endpoint,workspace,publicKey,allowReadAccess:true,...extra});return host;};
const configFor=async (running,root)=>({endpoint:running.url,workspace:running.identity.workspace,publicKey:(await workbenchReadIdentity(root)).publicKey});
const sessionHeaders=port=>({'Set-Cookie':`paperecho_${port}=${'a'.repeat(64)}; HttpOnly; SameSite=Strict`});
const call=(host,action,signal)=>host.tool().execute({action},{signal});

test('bundle manifest, YAML insert, locales and original icon follow verified DSH contracts',async()=>{
  const manifest=JSON.parse(await fs.readFile(path.join(packageRoot,'package.json')));
  assert.equal(manifest.name,'@paperecho/dsh-paperecho');assert.equal(manifest.type,'module');assert.equal(manifest.engines.dsh,'>=0.2.2-rc.5');
  assert.equal(manifest.dsh.bundle.patch,'./cordis.patch.yml');assert.equal(manifest.exports['.'],'./index.js');assert.deepEqual(inject,['tools']);
  assert.equal(manifest.dependencies,undefined);assert.equal(manifest.scripts,undefined);assert.equal(manifest.dsh.client,undefined);
  const parsed=JSON.parse(execFileSync('python3',['-c','import json,sys,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))',path.join(packageRoot,'cordis.patch.yml')],{encoding:'utf8'}));
  assert.equal(parsed.length,1);assert.equal(parsed[0].insert.length,1);const row=parsed[0].insert[0];assert.equal(row.id,'paperecho-readonly');assert.equal(row.name,manifest.name);assert.equal(row.config.allowReadAccess,false);assert.doesNotThrow(()=>validateConfig(row.config));
  for(const lang of ['en','zh']){const locale=JSON.parse(await fs.readFile(path.join(packageRoot,`locale/${lang}.json`)));assert.equal(locale.meta.title,'PaperEcho');assert.ok(locale.meta.description);}
  const icon=await fs.readFile(path.join(packageRoot,'icon.svg'));assert.ok(icon.length<256*1024);assert.equal(XMLValidator.validate(icon.toString()),true);assert.doesNotMatch(icon.toString(),/<script|<image|href=/i);
});

test('the actual npm tarball installs offline in an isolated consumer and imports without DSH',async t=>{
  const root=await fixture(t),cache=path.join(root,'npm-cache'),consumer=path.join(root,'consumer');await fs.mkdir(consumer);
  await fs.writeFile(path.join(root,'user.npmrc'),'');await fs.writeFile(path.join(root,'global.npmrc'),'');
  const options={encoding:'utf8',timeout:30000,maxBuffer:1024*1024,env:{...process.env,npm_config_cache:cache,npm_config_userconfig:path.join(root,'user.npmrc'),npm_config_globalconfig:path.join(root,'global.npmrc')}};
  const packed=JSON.parse(execFileSync(process.execPath,[path.join(packageRoot,'pack.mjs'),root],options));
  const rootVersion=JSON.parse(await fs.readFile('package.json','utf8')).version;
  assert.equal(packed.coreVersion,rootVersion);
  const adapter = JSON.parse(await fs.readFile(path.join(packageRoot,'package.json'),'utf8'));
  assert.ok(packed.pluginVersion.startsWith(adapter.version+'-dev.'));
  assert.match(packed.sourceCommit,/^[a-f0-9]{40}$/);
  assert.match(packed.sha256,/^[a-f0-9]{64}$/);
  const names=packed.files;
  for(const name of ['package.json','index.js','control-client.js','cordis.patch.yml','locale/en.json','locale/zh.json','icon.svg','README.md'])assert.ok(names.includes(name),name);
  assert.ok(names.every(name=>!name.includes('..')&&!name.startsWith('/')&&!/\.env|node_modules|tests\/|review_results/.test(name)));
  const archive=packed.archive;
  await fs.writeFile(path.join(consumer,'package.json'),'{"private":true,"type":"module"}');
  execFileSync('npm',['install',archive,'--prefix',consumer,'--offline','--ignore-scripts','--no-audit','--no-fund','--package-lock=false'],options);
  const installed=await import(pathToFileURL(path.join(consumer,'node_modules/@paperecho/dsh-paperecho/index.js')));assert.equal(typeof installed.apply,'function');
  const installedRoot=path.join(consumer,'node_modules/@paperecho/dsh-paperecho');
  const version=JSON.parse(await fs.readFile(path.join(installedRoot,'package.json'),'utf8')).version;
  const identity=JSON.parse(await fs.readFile(path.join(installedRoot,'build-identity.json'),'utf8'));
  assert.equal(version,packed.pluginVersion);
  assert.equal(identity.sourceFingerprint,packed.sourceFingerprint);
});

test('loading and default activation make no network calls; read access requires explicit operator configuration',async t=>{
  const service=await fakeServer(t,(_req,_res,send)=>send(ready));const host=context();t.after(()=>host.dispose());
  apply(host.ctx,{endpoint:service.endpoint});assert.equal(service.seen.length,0);
  const result=await call(host,'availability');assert.equal(result.code,'READ_ACCESS_REQUIRED');assert.equal(result.ok,false);assert.equal(service.seen.length,0);
  const unenrolled=context();t.after(()=>unenrolled.dispose());apply(unenrolled.ctx,{endpoint:service.endpoint,allowReadAccess:true});
  assert.equal((await call(unenrolled,'availability')).code,'IDENTITY_REQUIRED');assert.equal(service.seen.length,0);
});

test('authorized application tools discover the current owner without connection fields', async t => {
  const server = await fakeServer(t, (_req, _res, send) => send(ready, 200));
  const host = context();
  t.after(() => host.dispose());
  let calls = 0;
  let owner;
  apply(host.ctx, {allowReadAccess:true}, async () => { calls++; return owner; });
  assert.equal((await call(host, 'availability')).code, 'IDENTITY_REQUIRED');
  owner = {...server, pid:2, generation};
  assert.equal((await call(host, 'availability')).code, 'SERVICE_CHANGED');
  assert.equal(calls, 2);

  const denied = context();
  t.after(() => denied.dispose());
  apply(denied.ctx, {}, () => { calls++; return owner; });
  assert.equal((await call(denied, 'availability')).code, 'READ_ACCESS_REQUIRED');

  const oldFields = context();
  t.after(() => oldFields.dispose());
  apply(oldFields.ctx, {workspace, allowReadAccess:true}, () => { calls++; return owner; });
  assert.equal((await call(oldFields, 'availability')).code, 'IDENTITY_REQUIRED');
  assert.equal(calls, 2);
});

test('real native Control Center GET/session contract returns only availability, status and count projections',async t=>{
  const root=await fixture(t);let mutations=0;
  const forbidden=()=>{mutations++;throw new Error('NO_MUTATIONS');};
  const running=await startControlCenter({root,port:0,services:{
    secrets:{redact:value=>value},
    manualRun:{status:async()=>({status:'running',runId:'fixture-run',error:'fixture-private-key',products:[{path:'/private/research/file'}]}),start:forbidden},
    review:{status:async()=>({counts:{retrieved:9,created:4,grades:{A:1,B:2,C:1,D:0}},sources:['PRIVATE_QUERY'],privateKey:'fixture-private-key'})},
  }});
  t.after(()=>running.close());
  const dynamic = context();
  t.after(()=>dynamic.dispose());
  apply(dynamic.ctx, {allowReadAccess:true}, async () => ({
    ...await configFor(running,root), pid:running.identity.pid, generation:running.identity.generation,
  }));
  assert.equal((await call(dynamic,'summary')).data.counts.retrieved,9);
  const host=enable(await configFor(running,root));t.after(()=>host.dispose());
  assert.deepEqual(await call(host,'availability'),{ok:true,data:{available:true,protocol:1,
    workspace:running.identity.workspace,coreBuild:running.identity.coreBuild,apiBuild:running.identity.apiBuild}});
  assert.deepEqual(await call(host,'status'),{ok:true,data:{state:'running',hasRun:true}});
  const summary=await call(host,'summary');assert.equal(summary.data.counts.retrieved,9);assert.equal(summary.data.counts.created,4);assert.equal(summary.data.grades.B,2);assert.equal(summary.data.counts.updated,null);
  const output=host.tool().output.render({},summary);assert.equal(output[0].type,'text');assert.doesNotMatch(JSON.stringify([summary,output]),/fixture-private|PRIVATE_QUERY|private\/research|token|cookie/i);assert.equal(mutations,0);

  const challengeHeaders = { 'X-PaperEcho-Read-Challenge':'1'.repeat(64), 'X-PaperEcho-Resource-Build':running.identity.coreBuild };
  const session = await fetch(running.url + '/api/session', { headers:challengeHeaders });
  assert.deepEqual(await session.json(), {scope:'read'});
  const cookie = session.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(running.url + '/api/status', {headers:{Cookie:cookie}})).status,403);
  const browser = await (await fetch(running.url + '/api/session')).json();
  assert.equal((await fetch(running.url + '/api/run', {method:'POST',headers:{
    Cookie:cookie,Origin:running.url,'Content-Type':'application/json','X-CSRF-Token':browser.token,
  },body:'{}'})).status,403);
  assert.equal(mutations,0);
  assert.equal((await fetch(running.url + '/api/session', {headers:{...challengeHeaders,'X-PaperEcho-Resource-Build':'0'.repeat(64)}})).status,409);
});

test('tool schemas and argument checks reject commands, paths, endpoints, writes and extra properties before HTTP',async t=>{
  const service=await fakeServer(t,(_req,_res,send)=>send(ready));const host=enable(service);t.after(()=>host.dispose());
  for(const args of [null,[],{}, {action:'run'},{action:'status',path:'../../secret'},{action:'availability',endpoint:'http://evil.test'},{action:'summary',command:'$(id)'},{action:'availability',apiKey:'fixture-private-key'}]){
    assert.equal((await host.tool().execute(args,{})).code,'ARGUMENT_INVALID');
  }
  assert.equal(service.seen.length,0);assert.deepEqual(host.tool().parameters.properties.action.enum,['availability','status','summary']);
});

test('configuration rejects nonliteral loopback origins, paths, credentials, invalid timeouts and arbitrary executable fields',()=>{
  for(const endpoint of ['https://127.0.0.1:8765','http://localhost:8765','http://127.0.0.1.evil:8765','http://127.0.0.1:8765/path','http://127.0.0.1:8765?key=secret','http://user:secret@127.0.0.1:8765','file:///tmp','http://0.0.0.0:8765','http://127.0.0.1:65536','http://127.0.0.1:0'])assert.throws(()=>validateConfig({endpoint}),/CONFIG_INVALID/);
  for(const config of [{allowReadAccess:'yes'},{timeoutMs:0},{timeoutMs:20000},{cwd:'/tmp'},{command:'node'},{apiKey:'fixture-secret'}])assert.throws(()=>validateConfig(config),/CONFIG_INVALID/);
});

test('only fixed GET routes and ephemeral session cookies are sent; repeated calls never submit a workflow',async t=>{
  const service=await fakeServer(t,(req,res,send)=>{
    if(req.url==='/api/ready')return send(ready);
    if(req.url==='/api/session')return send({scope:'read'},200,sessionHeaders(service.server.address().port));
    assert.equal(req.headers.cookie,`paperecho_${service.server.address().port}=${'a'.repeat(64)}`);send({status:'idle',runId:null});
  });
  const host=enable(service);t.after(()=>host.dispose());
  for(let i=0;i<2;i++)assert.equal((await call(host,'status')).data.state,'idle');
  assert.deepEqual(service.seen.map(row=>row.path),['/api/ready','/api/session','/api/run','/api/ready','/api/session','/api/run']);
  assert.ok(service.seen.filter(row=>row.path!=='/api/ready').every(row=>row.headers['x-paperecho-resource-build']===ready.coreBuild));
  assert.equal(new Set(service.seen.map(row=>row.headers['x-paperecho-read-challenge'])).size,6);
  assert.ok(service.seen.every(row=>row.method==='GET'&&row.headers.authorization===undefined&&row.headers['x-api-key']===undefined));
});

test('unsupported products/protocols, bad JSON and missing sessions fail safely without exposing remote content',async t=>{
  for(const kind of ['protocol','product','json','session']){
    const service=await fakeServer(t,(req,res,send)=>{
      if(kind==='json'){res.writeHead(200,{'Content-Type':'application/json'});res.end('fixture-private-key');return;}
      if(req.url==='/api/ready')return send({...ready,...(kind==='protocol'?{protocol:2}:kind==='product'?{product:'Other'}:{})});
      send({token:'fixture-private-key'});
    });
    const host=enable(service);t.after(()=>host.dispose());const result=await call(host,'status');assert.equal(result.ok,false);assert.doesNotMatch(JSON.stringify(result),/fixture-private-key/);assert.ok(['PROTOCOL_UNSUPPORTED','IDENTITY_UNVERIFIED','SESSION_REJECTED'].includes(result.code));
  }
});

test('redirects are not followed, oversized responses are bounded and error bodies are never returned',async t=>{
  for(const kind of ['redirect','oversized','forbidden','server']){
    const service=await fakeServer(t,(_req,_res,send)=>{
      if(kind==='oversized')return send({private:'x'.repeat(70000)});
      send({private:'fixture-private-key'},kind==='redirect'?302:kind==='forbidden'?403:503,{Location:'http://outside.invalid'});
    });
    const host=enable(service);t.after(()=>host.dispose());const result=await call(host,'availability');assert.equal(result.ok,false);assert.equal(service.seen.length,1);assert.doesNotMatch(JSON.stringify(result),/fixture-private|outside.invalid|xxxx/);
    assert.equal(result.code,kind==='oversized'?'RESPONSE_TOO_LARGE':kind==='forbidden'?'SESSION_REJECTED':kind==='server'?'NOT_READY':'CONTROL_API_ERROR');
  }
});

test('timeout, caller cancellation and unloading abort owned requests without stopping the native service',async t=>{
  const service=await fakeServer(t,()=>{});
  const timed=enable(service,{timeoutMs:100});assert.equal((await call(timed,'availability')).code,'TIMEOUT');timed.dispose();
  const host=enable(service);const controller=new AbortController();const pending=call(host,'availability',controller.signal);controller.abort();assert.equal((await pending).code,'CANCELED');
  const inflight=call(host,'availability');const definition=host.tool();host.dispose();assert.equal((await inflight).code,'PLUGIN_DISABLED');assert.equal(host.registry.size,0);assert.equal(service.server.listening,true);
  assert.equal((await definition.execute({action:'availability'},{})).code,'PLUGIN_DISABLED');
});

test('four-call concurrency bound rejects excess calls and disposal settles all pending work',async t=>{
  const service=await fakeServer(t,()=>{});const host=enable(service);
  const pending=Array.from({length:4},()=>call(host,'availability'));assert.equal((await call(host,'availability')).code,'BUSY');host.dispose();
  assert.ok((await Promise.all(pending)).every(result=>result.code==='PLUGIN_DISABLED'));
});

test('mock absent/enabled/disabled/re-enabled lifecycle preserves native files and does not duplicate registrations',async t=>{
  const root=await fixture(t),file=path.join(root,'user-data.json'),original='{"research":"fixture","secret":"fixture-preserved"}';await fs.writeFile(file,original);
  const service=await fakeServer(t,(req,_res,send)=>req.url === '/api/ready' ? send(ready)
    : send({scope:'read'},200,sessionHeaders(service.server.address().port)));
  assert.equal(service.server.listening,true);
  const {endpoint,workspace,publicKey}=service;
  const credentials={endpoint,workspace,publicKey,allowReadAccess:true};
  const host=context();apply(host.ctx,credentials);assert.equal(host.registry.size,1);assert.throws(()=>apply(host.ctx,{}),/ALREADY_ACTIVE/);assert.equal(host.registry.size,1);assert.equal((await call(host,'availability')).ok,true);
  host.dispose();host.dispose();assert.deepEqual(host.counts(),{registrations:1,removals:1});assert.equal(host.registry.size,0);assert.equal(service.server.listening,true);
  apply(host.ctx,credentials);assert.equal((await call(host,'availability')).ok,true);host.dispose();assert.deepEqual(host.counts(),{registrations:2,removals:2});assert.equal(await fs.readFile(file,'utf8'),original);
});

test('tool conflicts and missing DSH services fail without replacing unrelated registrations',()=>{
  assert.throws(()=>apply({}),/CONTRACT_UNSUPPORTED/);
  const registry=new Map([['paperecho_inspect',{owner:'another-plugin'}]]),host=context(registry);
  assert.throws(()=>apply(host.ctx,{}),/DUPLICATE_TOOL/);assert.deepEqual(registry.get('paperecho_inspect'),{owner:'another-plugin'});assert.deepEqual(host.counts(),{registrations:0,removals:0});
});


test('unauthenticated copies and other workspace identities never receive a session request',async t=>{
  const unsigned=await fakeServer(t,(_req,_res,send)=>send(ready),{unsigned:true});
  const other=await fakeServer(t,(_req,_res,send)=>send({...ready,workspace:'0'.repeat(64)}));
  const spoof=enable(unsigned), wrong=enable(other);
  t.after(()=>{spoof.dispose();wrong.dispose();});
  assert.equal((await call(spoof,'summary')).code,'IDENTITY_UNVERIFIED');
  assert.equal((await call(wrong,'summary')).code,'WORKSPACE_MISMATCH');
  for(const service of [unsigned,other]) assert.deepEqual(service.seen.map(row=>row.path),['/api/ready']);
});

test('same-port restart retains enrollment but a replacement workspace is rejected',async t=>{
  const root=await fixture(t),otherRoot=await fixture(t);
  const services={secrets:{redact:value=>value},manualRun:{status:async()=>({status:'idle'})}};
  let running=await startControlCenter({root,port:0,services});
  t.after(()=>running?.close());
  const port=new URL(running.url).port;
  const host=enable(await configFor(running,root));
  t.after(()=>host.dispose());
  const originalGeneration=running.identity.generation;
  assert.equal((await call(host,'status')).ok,true);
  await running.close();running=null;
  assert.equal((await call(host,'availability')).code,'UNAVAILABLE');
  running=await startControlCenter({root,port:Number(port),services});
  assert.notEqual(running.identity.generation,originalGeneration);
  assert.equal((await call(host,'availability')).ok,true);
  await running.close();running=null;
  running=await startControlCenter({root:otherRoot,port:Number(port),services});
  assert.equal((await call(host,'status')).code,'IDENTITY_UNVERIFIED');
});


test('a previously signed readiness response cannot be replayed on a new challenge',async t=>{
  let previous;
  const service=await fakeServer(t,(req,res,send)=>{
    if(req.url!=='/api/ready') return send({scope:'read'},200,sessionHeaders(service.server.address().port));
    if(!previous) {
      previous=send(ready);
      return;
    }
    res.writeHead(200,{'Content-Type':'application/json',...previous});
    res.end(JSON.stringify(ready));
  });
  const host=enable(service);
  t.after(()=>host.dispose());
  assert.equal((await call(host,'availability')).ok,true);
  assert.equal((await call(host,'availability')).code,'IDENTITY_UNVERIFIED');
  assert.deepEqual(service.seen.map(row=>row.path),['/api/ready','/api/session','/api/ready']);
});

test('opt-in workbench embedding has an isolated session and preserves standalone frame protections',async t=>{
  const root=await fixture(t);
  const dshOrigin='http://127.0.0.1:51873';
  let starts=0;
  const app=await startControlCenter({root,port:0,embedParents:[dshOrigin],services:{
    secrets:{redact:value=>value},manualRun:{status:async()=>({status:'idle'}),start:async()=>{starts++;return {status:'running'};}},
  }});
  t.after(()=>app.close());
  const headers={'Sec-Fetch-Dest':'iframe',Referer:dshOrigin+'/'};
  assert.throws(()=>app.issueEmbed('http://127.0.0.1:51874'),/WORKBENCH_EMBED_ORIGIN_INVALID/);
  const normal=await fetch(app.url);
  assert.match(normal.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  assert.equal((await fetch(app.url,{headers:{...headers,'Sec-Fetch-Site':'same-site'}})).status,403);
  const {url:link,revoke}=app.issueEmbed(dshOrigin);
  assert.equal((await fetch(link,{headers:{...headers,Referer:'http://127.0.0.1:51874/'}})).status,403);
  assert.equal((await fetch(link,{headers:{...headers,'Sec-Fetch-Dest':'document'}})).status,403);
  const page=await fetch(link,{headers:{...headers,'Sec-Fetch-Site':'same-site'}});
  assert.equal(page.status,200);
  assert.ok(page.headers.get('content-security-policy').includes('frame-ancestors '+dshOrigin+';'));
  const embedded=(await page.text()).match(/name="paperecho-embed-session" content="([a-f0-9]{64})"/)[1];
  assert.equal((await fetch(link,{headers})).status,403);
  const frameHeaders={'X-PaperEcho-Embed-Session':embedded};
  const frame=await fetch(app.url+'/api/session',{headers:frameHeaders});
  assert.equal(frame.headers.has('set-cookie'),false);
  const {token}=await frame.json();
  const normalSession=await (await fetch(app.url+'/api/session')).json();
  assert.notEqual(token,normalSession.token);
  const post=(route,origin,csrf,access=frameHeaders)=>fetch(app.url+route,{method:'POST',
    headers:{...access,Origin:origin,'X-CSRF-Token':csrf,'Content-Type':'application/json'},
    body:'{}',
  });
  assert.equal((await post('/api/run',dshOrigin,token)).status,403);
  assert.equal((await post('/api/run',app.url,normalSession.token)).status,403);
  assert.equal((await post('/api/run',app.url,token,{})).status,403);
  assert.equal((await post('/api/run',app.url,token)).status,202);
  assert.equal(starts,1);
  assert.equal((await post('/api/shutdown',app.url,token)).status,403);
  assert.equal((await fetch(app.url+'/api/session',{headers:{
    ...frameHeaders,'X-PaperEcho-Read-Challenge':'1'.repeat(64),
  }})).status,403);
  revoke();
  assert.equal((await post('/api/run',app.url,token)).status,403);
  assert.equal(starts,1);
  const unused=app.issueEmbed(dshOrigin);
  unused.revoke();
  assert.equal((await fetch(unused.url,{headers})).status,403);
});
