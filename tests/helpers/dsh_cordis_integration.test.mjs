import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {XMLValidator} from 'fast-xml-parser';
import {apply, inject} from '../../integrations/dsh-cordis/index.js';
import {validateConfig} from '../../integrations/dsh-cordis/control-client.js';
import {startControlCenter} from '../../workflow/tools/web/server.mjs';

const packageRoot=path.resolve('integrations/dsh-cordis');
const ready={product:'PaperEcho Control Center',protocol:1,ready:true};
async function fixture(t){
  const root=await fs.mkdtemp(path.resolve('tests/runs/dsh-cordis-'));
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
async function fakeServer(t,handler){
  const seen=[],sockets=new Set();
  const server=http.createServer((req,res)=>{seen.push({method:req.method,path:req.url,headers:req.headers});handler(req,res);});
  server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));});
  return {endpoint:`http://127.0.0.1:${server.address().port}`,seen,server};
}
const send=(res,value,code=200,headers={})=>{res.writeHead(code,{'Content-Type':'application/json',...headers});res.end(JSON.stringify(value));};
const enable=(endpoint,extra={})=>{const host=context();apply(host.ctx,{endpoint,allowReadAccess:true,...extra});return host;};
const call=(host,action,signal)=>host.tool().execute({action},{signal});

test('bundle manifest, YAML insert, locales and original icon follow verified DSH contracts',async()=>{
  const manifest=JSON.parse(await fs.readFile(path.join(packageRoot,'package.json')));
  assert.equal(manifest.name,'@paperecho/dsh-cordis');assert.equal(manifest.type,'module');assert.equal(manifest.engines.dsh,'0.2.2-rc.1');
  assert.equal(manifest.dsh.bundle.patch,'./cordis.patch.yml');assert.equal(manifest.exports['.'],'./index.js');assert.deepEqual(inject,['tools']);
  assert.equal(manifest.dependencies,undefined);assert.equal(manifest.scripts,undefined);assert.equal(manifest.dsh.client,undefined);
  const parsed=JSON.parse(execFileSync('python3',['-c','import json,sys,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))',path.join(packageRoot,'cordis.patch.yml')],{encoding:'utf8'}));
  assert.equal(parsed.length,1);assert.equal(parsed[0].insert.length,1);const row=parsed[0].insert[0];assert.equal(row.id,'paperecho-readonly');assert.equal(row.name,manifest.name);assert.equal(row.config.allowReadAccess,false);assert.doesNotThrow(()=>validateConfig(row.config));
  for(const lang of ['en','zh']){const locale=JSON.parse(await fs.readFile(path.join(packageRoot,`locale/${lang}.json`)));assert.ok(locale.meta.title);assert.ok(locale.meta.description);}
  const icon=await fs.readFile(path.join(packageRoot,'icon.svg'));assert.ok(icon.length<256*1024);assert.equal(XMLValidator.validate(icon.toString()),true);assert.doesNotMatch(icon.toString(),/<script|<image|href=/i);
});

test('the actual npm tarball installs offline in an isolated consumer and imports without DSH',async t=>{
  const root=await fixture(t),cache=path.join(root,'npm-cache'),consumer=path.join(root,'consumer');await fs.mkdir(consumer);
  await fs.writeFile(path.join(root,'user.npmrc'),'');await fs.writeFile(path.join(root,'global.npmrc'),'');
  const options={encoding:'utf8',timeout:30000,maxBuffer:1024*1024,env:{...process.env,npm_config_cache:cache,npm_config_userconfig:path.join(root,'user.npmrc'),npm_config_globalconfig:path.join(root,'global.npmrc')}};
  const packed=JSON.parse(execFileSync('npm',['pack',packageRoot,'--ignore-scripts','--offline','--json','--pack-destination',root],options))[0];
  const names=packed.files.map(row=>row.path);
  for(const name of ['package.json','index.js','control-client.js','cordis.patch.yml','locale/en.json','locale/zh.json','icon.svg','README.md'])assert.ok(names.includes(name),name);
  assert.ok(names.every(name=>!name.includes('..')&&!name.startsWith('/')&&!/\.env|node_modules|tests\/|review_results/.test(name)));
  const archive=path.join(root,packed.filename);
  await fs.writeFile(path.join(consumer,'package.json'),'{"private":true,"type":"module"}');
  execFileSync('npm',['install',archive,'--prefix',consumer,'--offline','--ignore-scripts','--no-audit','--no-fund','--package-lock=false'],options);
  const installed=await import(pathToFileURL(path.join(consumer,'node_modules/@paperecho/dsh-cordis/index.js')));assert.equal(typeof installed.apply,'function');
});

test('loading and default activation make no network calls; read access requires explicit operator configuration',async t=>{
  const service=await fakeServer(t,(_req,res)=>send(res,ready));const host=context();t.after(()=>host.dispose());
  apply(host.ctx,{endpoint:service.endpoint});assert.equal(service.seen.length,0);
  const result=await call(host,'availability');assert.equal(result.code,'READ_ACCESS_REQUIRED');assert.equal(result.ok,false);assert.equal(service.seen.length,0);
});

test('real native Control Center GET/session contract returns only availability, status and count projections',async t=>{
  const root=await fixture(t);let mutations=0;
  const forbidden=()=>{mutations++;throw new Error('NO_MUTATIONS');};
  const running=await startControlCenter({root,port:0,services:{
    secrets:{redact:value=>value},
    manualRun:{status:async()=>({status:'running',runId:'fixture-run',error:'fixture-private-key',products:[{path:'/private/research/file'}]}),start:forbidden},
    review:{status:async()=>({counts:{retrieved:9,created:4,grades:{A:1,B:2,C:1,D:0}},sources:['PRIVATE_QUERY'],privateKey:'fixture-private-key'})},
  }});
  t.after(async()=>{running.server.closeAllConnections();await new Promise(resolve=>running.server.close(resolve));});
  const host=enable(running.url);t.after(()=>host.dispose());
  assert.deepEqual(await call(host,'availability'),{ok:true,data:{available:true,protocol:1}});
  assert.deepEqual(await call(host,'status'),{ok:true,data:{state:'running',hasRun:true}});
  const summary=await call(host,'summary');assert.equal(summary.data.counts.retrieved,9);assert.equal(summary.data.counts.created,4);assert.equal(summary.data.grades.B,2);assert.equal(summary.data.counts.updated,null);
  const output=host.tool().output.render({},summary);assert.equal(output[0].type,'text');assert.doesNotMatch(JSON.stringify([summary,output]),/fixture-private|PRIVATE_QUERY|private\/research|token|cookie/i);assert.equal(mutations,0);
});

test('tool schemas and argument checks reject commands, paths, endpoints, writes and extra properties before HTTP',async t=>{
  const service=await fakeServer(t,(_req,res)=>send(res,ready));const host=enable(service.endpoint);t.after(()=>host.dispose());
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
  const service=await fakeServer(t,(req,res)=>{
    if(req.url==='/api/ready')return send(res,ready);
    if(req.url==='/api/session')return send(res,{token:'not-returned' },200,{'Set-Cookie':`paperecho_${service.server.address().port}=${'a'.repeat(64)}; HttpOnly; SameSite=Strict`});
    assert.equal(req.headers.cookie,`paperecho_${service.server.address().port}=${'a'.repeat(64)}`);send(res,{status:'idle',runId:null});
  });
  const host=enable(service.endpoint);t.after(()=>host.dispose());
  for(let i=0;i<2;i++)assert.equal((await call(host,'status')).data.state,'idle');
  assert.deepEqual(service.seen.map(row=>row.path),['/api/ready','/api/session','/api/run','/api/ready','/api/session','/api/run']);
  assert.ok(service.seen.every(row=>row.method==='GET'&&row.headers.authorization===undefined&&row.headers['x-api-key']===undefined));
});

test('unsupported products/protocols, bad JSON and missing sessions fail safely without exposing remote content',async t=>{
  for(const kind of ['protocol','product','json','session']){
    const service=await fakeServer(t,(req,res)=>{
      if(kind==='json'){res.writeHead(200,{'Content-Type':'application/json'});res.end('fixture-private-key');return;}
      if(req.url==='/api/ready')return send(res,{...ready,...(kind==='protocol'?{protocol:2}:kind==='product'?{product:'Other'}:{})});
      send(res,{token:'fixture-private-key'});
    });
    const host=enable(service.endpoint);t.after(()=>host.dispose());const result=await call(host,'status');assert.equal(result.ok,false);assert.doesNotMatch(JSON.stringify(result),/fixture-private-key/);assert.ok(['PROTOCOL_UNSUPPORTED','RESPONSE_INVALID','SESSION_REJECTED'].includes(result.code));
  }
});

test('redirects are not followed, oversized responses are bounded and error bodies are never returned',async t=>{
  for(const kind of ['redirect','oversized','forbidden','server']){
    const service=await fakeServer(t,(_req,res)=>{
      if(kind==='oversized')return send(res,{private:'x'.repeat(70000)});
      send(res,{private:'fixture-private-key'},kind==='redirect'?302:kind==='forbidden'?403:503,{Location:'http://outside.invalid'});
    });
    const host=enable(service.endpoint);t.after(()=>host.dispose());const result=await call(host,'availability');assert.equal(result.ok,false);assert.equal(service.seen.length,1);assert.doesNotMatch(JSON.stringify(result),/fixture-private|outside.invalid|xxxx/);
    assert.equal(result.code,kind==='oversized'?'RESPONSE_TOO_LARGE':kind==='forbidden'?'SESSION_REJECTED':'CONTROL_API_ERROR');
  }
});

test('timeout, caller cancellation and unloading abort owned requests without stopping the native service',async t=>{
  const service=await fakeServer(t,()=>{});
  const timed=enable(service.endpoint,{timeoutMs:100});assert.equal((await call(timed,'availability')).code,'TIMEOUT');timed.dispose();
  const host=enable(service.endpoint);const controller=new AbortController();const pending=call(host,'availability',controller.signal);controller.abort();assert.equal((await pending).code,'CANCELED');
  const inflight=call(host,'availability');const definition=host.tool();host.dispose();assert.equal((await inflight).code,'PLUGIN_DISABLED');assert.equal(host.registry.size,0);assert.equal(service.server.listening,true);
  assert.equal((await definition.execute({action:'availability'},{})).code,'PLUGIN_DISABLED');
});

test('four-call concurrency bound rejects excess calls and disposal settles all pending work',async t=>{
  const service=await fakeServer(t,()=>{});const host=enable(service.endpoint);
  const pending=Array.from({length:4},()=>call(host,'availability'));assert.equal((await call(host,'availability')).code,'BUSY');host.dispose();
  assert.ok((await Promise.all(pending)).every(result=>result.code==='PLUGIN_DISABLED'));
});

test('mock absent/enabled/disabled/re-enabled lifecycle preserves native files and does not duplicate registrations',async t=>{
  const root=await fixture(t),file=path.join(root,'user-data.json'),original='{"research":"fixture","secret":"fixture-preserved"}';await fs.writeFile(file,original);
  const service=await fakeServer(t,(_req,res)=>send(res,ready));assert.equal(service.server.listening,true);
  const host=context();apply(host.ctx,{endpoint:service.endpoint,allowReadAccess:true});assert.equal(host.registry.size,1);assert.throws(()=>apply(host.ctx,{}),/ALREADY_ACTIVE/);assert.equal(host.registry.size,1);assert.equal((await call(host,'availability')).ok,true);
  host.dispose();host.dispose();assert.deepEqual(host.counts(),{registrations:1,removals:1});assert.equal(host.registry.size,0);assert.equal(service.server.listening,true);
  apply(host.ctx,{endpoint:service.endpoint,allowReadAccess:true});assert.equal((await call(host,'availability')).ok,true);host.dispose();assert.deepEqual(host.counts(),{registrations:2,removals:2});assert.equal(await fs.readFile(file,'utf8'),original);
});

test('tool conflicts and missing DSH services fail without replacing unrelated registrations',()=>{
  assert.throws(()=>apply({}),/CONTRACT_UNSUPPORTED/);
  const registry=new Map([['paperecho_inspect',{owner:'another-plugin'}]]),host=context(registry);
  assert.throws(()=>apply(host.ctx,{}),/DUPLICATE_TOOL/);assert.deepEqual(registry.get('paperecho_inspect'),{owner:'another-plugin'});assert.deepEqual(host.counts(),{registrations:0,removals:0});
});
