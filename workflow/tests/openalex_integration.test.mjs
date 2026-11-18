import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fetchOpenAlex, runSelectedRetrievalSources, testOpenAlexConnection } from '../tools/stage1/retrieval_step.mjs';
import { writeAtomicJson } from '../tools/stage1/source_state.mjs';
import { SecretService } from '../tools/lib/control_credentials_service.mjs';
import { ConfigService } from '../tools/lib/control_config_service.mjs';
import { startControlCenter } from '../tools/web/server.mjs';

const now = new Date('2026-11-08T00:00:00Z');
const config = extra => ({enabled:true, query:'graphene', per_page:2, request_budget:4, diagnostics_enabled:false, semantic_rescue_enabled:false, filters:{}, ...extra});
const work = n => ({id:`https://openalex.org/W${n}`, title:`Work ${n}`, doi:`https://doi.org/10.1000/${n}`, publication_date:'2026-11', publication_year:2026, type:'article', authorships:[]});
const response = (value, status=200, headers={}) => ({ok:status===200, status, headers:{get:name=>Object.entries(headers).find(([key])=>key.toLowerCase()===name.toLowerCase())?.[1] || ''}, text:async()=>JSON.stringify(value)});
const ok = (results=[], next_cursor=null, count=results.length, headers={}) => response({results, meta:{count,next_cursor}},200,headers);
const controller = {run:fn=>fn(), recordFailure(){}, recordSuccess(){}, recordServerDirective(){}};

async function fixture(t) {
  await fs.mkdir('tests/runs',{recursive:true});
  const root = await fs.mkdtemp(path.resolve('tests/runs/openalex-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  await fs.mkdir(path.join(root,'config'));
  const template=JSON.parse(await fs.readFile('config/paperecho.config.example.json','utf8'));
  template.schemaVersion=6;
  template.sources={research_domain:'biomedical',domain_options:{biomedical:{primary_sources:['pubmed_pmc'],supplemental_sources:['rss']}},override_enabled_sources:null};
  template.openalex={enabled:false,query:'graphene'};
  await fs.writeFile(path.join(root,'config/paperecho.config.json'),JSON.stringify(template));
  return root;
}

test('disabled OpenAlex makes no request; PubMed survives OpenAlex authentication failure', async () => {
  const noFetch=async()=>{throw Error('SHOULD_NOT_FETCH')};
  assert.equal((await fetchOpenAlex(config({enabled:false}),{fetchImpl:noFetch})).skipped_reason,'openalex_disabled');
  let calls=0;
  const result=await runSelectedRetrievalSources({pubmedPmcConfig:{},openAlexConfig:config(),plan:{pubmedEnabled:true,openalexEnabled:true},openAlexApiKey:'invalid-fixture',fetchers:{fetchPubMed:async()=>({items:[{title:'PubMed survives'}],failed:[]}),fetchOpenAlex:(cfg,options)=>fetchOpenAlex(cfg,{...options,fetchImpl:async()=>{calls++;return response({error:'invalid key'},401)}})}});
  assert.equal(result.db.items.length,1);assert.equal(result.openalex.failed[0].error,'OPENALEX_KEY_INVALID');assert.equal(calls,1);
});

test('anonymous first page stays useful but never follows a key-gated cursor or advances state', async () => {
  let calls=0;
  const result=await fetchOpenAlex(config(),{stateRoot:'tests/runs/absent-openalex-fixture',now,fetchImpl:async(url,options)=>{calls++;assert.equal(options.headers.Authorization,undefined);assert.equal(new URL(url).searchParams.has('api_key'),false);return ok([work(1)],'next',2)}});
  assert.equal(calls,1);assert.equal(result.items.length,1);assert.equal(result.failed[0].error,'OPENALEX_KEY_REQUIRED_FOR_CURSOR');assert.equal(result.stateUpdates[0].state.committed,null);
});

test('Bearer key paginates, clamps legacy page size, retains metadata and never enters URL or report', async () => {
  const secret='fixture-openalex-private-value';let calls=0;
  const result=await fetchOpenAlex(config({per_page:200,api_key:secret}),{apiKey:secret,now,fetchImpl:async(url,options)=>{
    assert.equal(options.headers.Authorization,`Bearer ${secret}`);assert.equal(options.redirect,'error');assert.equal(new URL(url).searchParams.get('per_page'),'100');assert.ok(!url.includes(secret));
    return ++calls===1?ok([work(1)],'next',2):ok([{...work(2),ids:{pmid:'https://pubmed.ncbi.nlm.nih.gov/123/'},primary_location:{version:'publishedVersion',license:'cc-by',source:{display_name:'Fixture Journal'}}}],null,2);
  }});
  assert.equal(calls,2);assert.equal(result.failed.length,0);assert.equal(result.items[1].pmid,'123');assert.equal(result.items[1].publication_date,'2026-11');assert.equal(result.items[1].publication_version,'publishedVersion');assert.equal(result.items[1].oa_license,'cc-by');assert.ok(!JSON.stringify(result).includes(secret));
});

test('zero results and missing optional fields succeed; malformed results fail closed', async () => {
  assert.equal((await fetchOpenAlex(config(),{fetchImpl:async()=>ok()})).audit[0].complete,true);
  const partial=await fetchOpenAlex(config(),{fetchImpl:async()=>ok([{id:'https://openalex.org/W1',title:'Missing DOI and date'}])});
  assert.equal(partial.items[0].doi,'');assert.equal(partial.items[0].publication_date,'');
  const malformed=await fetchOpenAlex(config(),{fetchImpl:async()=>response({results:{}})});
  assert.equal(malformed.audit[0].complete,false);
});

test('401, inactive/revoked key, permission, daily budget and paid-plan 429 errors never retry or echo provider text', async () => {
  for(const [status,body,expected] of [[401,{error:'revoked'},'KEY_INVALID'],[403,{code:'key_not_activated'},'KEY_NOT_ACTIVATED'],[403,{error:'forbidden'},'PERMISSION_DENIED'],[429,{message:'Daily budget exhausted'},'BUDGET_EXHAUSTED'],[429,{message:'Plan upgrade required'},'PLAN_REQUIRED']]) {
    let calls=0;const secret='fixture-private-token';
    const result=await fetchOpenAlex(config(),{apiKey:secret,fetchImpl:async()=>{calls++;return response({...body,private:secret},status)}});
    assert.equal(calls,1);assert.equal(result.failed[0].error,`OPENALEX_${expected}`);assert.ok(!JSON.stringify(result).includes(secret));
  }
});

test('rate limiting honors Retry-After and each retry consumes the same bounded request budget', async () => {
  let calls=0;const delays=[];
  const result=await fetchOpenAlex(config(),{apiKey:'fixture',sourceConcurrencyController:controller,wait:async ms=>delays.push(ms),fetchImpl:async()=>++calls===1?response({message:'Rate limit exceeded'},429,{'Retry-After':'1'}):ok([work(1)])});
  assert.equal(calls,2);assert.ok(delays.includes(1000));assert.equal(result.metrics.requestCount,2);assert.equal(result.failed.length,0);
  calls=0;
  const limited=await fetchOpenAlex(config({request_budget:2}),{sourceConcurrencyController:controller,fetchImpl:async()=>{calls++;return response({},503)}});
  assert.equal(calls,2);assert.equal(limited.audit[0].complete,false);
});

test('response budget headers stop subsequent requests; paid sync filters never reach HTTP', async () => {
  let calls=0;
  const limited=await fetchOpenAlex(config(),{apiKey:'fixture',fetchImpl:async()=>{calls++;return ok([work(1)],'next',2,{'X-RateLimit-Remaining':'0'})}});
  assert.equal(calls,1);assert.equal(limited.failed[0].error,'OPENALEX_BUDGET_EXHAUSTED');
  const paid=await fetchOpenAlex(config({sort:'updated_date:desc'}),{fetchImpl:async()=>{throw Error('PAID_REQUEST_FORBIDDEN')}});
  assert.equal(paid.failed[0].error,'OPENALEX_PLAN_REQUIRED');assert.equal(paid.metrics.requestCount,0);
});

test('timeout and cancellation are bounded and do not advance successful watermarks', async () => {
  let calls=0;
  const timed=await fetchOpenAlex(config({timeout_ms:2,request_budget:2}),{sourceConcurrencyController:controller,fetchImpl:async(url,{signal})=>new Promise((resolve,reject)=>{calls++;signal.addEventListener('abort',()=>reject(new DOMException('fixture','AbortError')),{once:true})})});
  assert.equal(calls,2);assert.equal(timed.failed[0].error,'OPENALEX_TIMEOUT');
  const canceled=new AbortController();canceled.abort();
  const result=await fetchOpenAlex(config(),{signal:canceled.signal,fetchImpl:async()=>{throw Error('SHOULD_NOT_FETCH')}});
  assert.equal(result.failed[0].error,'OPENALEX_CANCELED');assert.equal(result.metrics.requestCount,0);
});

test('incremental publication-date overlap is repeatable; failure keeps the prior boundary', async t => {
  const root=await fixture(t);const opts={stateRoot:path.join(root,'source-state'),now};
  const first=await fetchOpenAlex(config(),{...opts,fetchImpl:async()=>ok()});
  await writeAtomicJson(first.stateUpdates[0].path,first.stateUpdates[0].state);
  let filter;
  const second=await fetchOpenAlex(config(),{...opts,now:new Date('2026-11-15T00:00:00Z'),fetchImpl:async url=>{filter=new URL(url).searchParams.get('filter');return response({message:'budget exhausted'},429)}});
  assert.match(filter,/from_publication_date:2026-11-05/);assert.doesNotMatch(filter,/created_date|updated_date/);
  assert.equal(second.stateUpdates[0].state.committed.committedThrough,'2026-11-08');assert.equal(second.audit[0].complete,false);
});

test('result/page limits and missing continuations are incomplete, never silent successful sync', async () => {
  const capped=await fetchOpenAlex(config({max_results:1}),{apiKey:'fixture',fetchImpl:async()=>ok([work(1),work(2)])});
  assert.equal(capped.items.length,1);assert.equal(capped.failed[0].error,'OPENALEX_RESULT_LIMIT_REACHED');
  const missing=await fetchOpenAlex(config(),{apiKey:'fixture',fetchImpl:async()=>ok([work(1)],null,10)});
  assert.equal(missing.failed[0].error,'OPENALEX_PAGING_INCOMPLETE');
  let calls=0;
  const invalid=await fetchOpenAlex(config({request_budget:'invalid',max_pages:'invalid',max_results:'invalid',per_page:'invalid'}),{apiKey:'fixture',fetchImpl:async url=>{assert.equal(new URL(url).searchParams.get('per_page'),'50');return ok([work(++calls)],`cursor-${calls}`,10000)}});
  assert.equal(calls,8);assert.equal(invalid.audit[0].complete,false);
});

test('Settings and SecretService persist independently, test stored keys, and clear back to anonymous', async t => {
  const root=await fixture(t), env={}; const secrets=new SecretService({root,env}); const configService=new ConfigService({root,env});
  await secrets.replace('OPENALEX_API_KEY','fixture-first-key');await secrets.replace('OPENALEX_API_KEY','fixture-second-key');
  await configService.updateMany([{id:'openalex.enabled',value:true},{id:'openalex.query',value:'graphene'},{id:'openalex.request_budget',value:3},{id:'sources.override',value:['pubmed_pmc','rss','openalex']}]);
  const stored=await fs.readFile(path.join(root,'config/paperecho.config.json'),'utf8');assert.ok(!stored.includes('fixture-second-key'));
  assert.equal((await configService.readOwner('source_selection.json')).retrieval.openalex.request_budget,3);
  assert.equal((await configService.list()).find(row=>row.id==='openalex.enabled').value,true);
  let bearer;
  const result=await testOpenAlexConnection({secrets,fetchImpl:async(url,options)=>{bearer=options.headers.Authorization;assert.equal(new URL(url).searchParams.get('per_page'),'1');return ok([work(1)],'next',100)}});
  assert.equal(bearer,'Bearer fixture-second-key');assert.equal(result.ok,true);assert.equal(result.requestCount,1);assert.ok(!JSON.stringify(result).includes('fixture-second-key'));
  await secrets.clear('OPENALEX_API_KEY');
  assert.equal((await testOpenAlexConnection({secrets,fetchImpl:async(url,options)=>{assert.equal(options.headers.Authorization,undefined);return ok()}})).accessMode,'anonymous');
});

test('source toggle UI preserves existing PubMed/RSS and exposes masked credentials and connection status', async () => {
  const app=await fs.readFile('workflow/tools/web/static/app.js','utf8');
  const source=app.slice(app.indexOf('function sourceSettingUpdates'),app.indexOf('function appendSourceSettings'));
  const update=vm.runInNewContext(source+';sourceSettingUpdates');
  const sources=[{id:'openalex'}];
  const enabled=JSON.parse(JSON.stringify(update([{id:'openalex.enabled',value:true}],{value:['pubmed_pmc','rss']},sources)));
  assert.deepEqual(enabled[1].value,['pubmed_pmc','rss','openalex']);
  const disabled=JSON.parse(JSON.stringify(update([{id:'openalex.enabled',value:false}],{value:['pubmed_pmc','rss','openalex']},sources)));
  assert.deepEqual(disabled[1].value,['pubmed_pmc','rss']);
  assert.match(app,/OPENALEX_API_KEY/);assert.match(app,/id: 'openalex'.*path: 'openalex'/);assert.match(app,/\/api\/sources\/\$\{source\.path\}\/test/);assert.match(app,/input.type = 'password'/);
});

test('HTTP connection test is session/CSRF protected, fixed-target and invokes no business workflow', async t => {
  const root=await fixture(t);const secrets=new SecretService({root,env:{}});let calls=0;
  const running=await startControlCenter({root,port:0,services:{secrets},sourceFetchImpl:async()=>{calls++;return ok([work(1)])}});
  t.after(async()=>{running.server.closeAllConnections();await new Promise(resolve=>running.server.close(resolve))});
  const origin=new URL(running.url).origin;
  const session=await fetch(origin+'/api/session');const token=(await session.json()).token;const cookie=session.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(origin+'/api/sources/openalex/test',{method:'POST',body:'{}'})).status,403);
  const headers={cookie,origin,'x-csrf-token':token,'Content-Type':'application/json'};
  assert.equal((await fetch(origin+'/api/sources/openalex/test',{method:'POST',headers,body:JSON.stringify({url:'https://other.example'})})).status,400);
  const tested=await fetch(origin+'/api/sources/openalex/test',{method:'POST',headers,body:'{}'});
  assert.equal(tested.status,200);assert.equal((await tested.json()).ok,true);assert.equal(calls,1);
});
