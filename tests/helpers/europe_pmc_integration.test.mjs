import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fetchEuropePmc,normalizeEuropePmcItem,testEuropePmcConnection} from '../../workflow/tools/stage1/retrieval_sources.mjs';
import {buildSearchIntent} from '../../workflow/tools/stage1/search_intent.mjs';
import {runSourceSelectionAndFetch} from '../../workflow/tools/stage1/source_selection_step.mjs';
import {loadSourceSelectionConfig,resolveRetrievalPlan} from '../../workflow/tools/lib/literature_config.mjs';
import {ConfigService} from '../../workflow/tools/lib/control_config_service.mjs';
import {SecretService} from '../../workflow/tools/lib/control_credentials_service.mjs';
import {getLiteratureIdentityKeys} from '../../workflow/tools/lib/literature_identity.mjs';
import {dedupWithDiagnostics} from '../../workflow/tools/stage1/dedupe_step.mjs';
import {writeAtomicJson} from '../../workflow/tools/stage1/source_state.mjs';
import {startControlCenter} from '../../workflow/tools/web/server.mjs';
const now=new Date('2026-11-08T12:00:00Z'),intent=buildSearchIntent({query:'graphene',dateRange:{}});
const record=(id,source='MED')=>({id:String(id),source,title:`Article ${id}`,pubYear:'2026',firstPublicationDate:'2026-10',journalInfo:{journal:{title:'Journal'}},authorList:{author:[{fullName:'Ada Doe'}]}});
const response=(records=[],next='',status=200,headers={},hitCount=20)=>({ok:status===200,status,headers:{get:name=>Object.entries(headers).find(([key])=>key.toLowerCase()===name.toLowerCase())?.[1] || ''},text:async()=>JSON.stringify({hitCount,nextCursorMark:next,resultList:{result:records}})});
const cfg=extra=>({enabled:true,formal_source:true,per_page:2,request_budget:4,max_pages:4,...extra});
const run=(config,fetchImpl,extra={})=>fetchEuropePmc(intent,cfg(config),{fetchImpl,now,wait:async()=>{},...extra});
const empty={items:[],failed:[],stateUpdates:[],audit:[],config:{},metrics:{}};
async function fixture(t){await fs.mkdir('tests/runs',{recursive:true});const root=await fs.mkdtemp(path.resolve('tests/runs/europe-pmc-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));await fs.mkdir(path.join(root,'config'));const template=JSON.parse(await fs.readFile('config/paperecho.config.example.json'));template.schemaVersion=6;template.sources={research_domain:'biomedical',domain_options:{biomedical:{primary_sources:['pubmed_pmc'],supplemental_sources:['rss']}},override_enabled_sources:['pubmed_pmc','openalex','crossref','europe_pmc'],retrieval:{crossref:{enabled:true,query:'graphene',rescue_enabled:false},europe_pmc:{enabled:true,query:'graphene',rescue_enabled:false}}};template.openalex={enabled:true,query:'graphene'};await fs.writeFile(path.join(root,'config/paperecho.config.json'),JSON.stringify(template));return root;}

test('Europe PMC core JSON request safely encodes query, uses no key/contact and separates date meanings',async()=>{
  const search=buildSearchIntent({query:'"T-cell & repair" OR kinase',dateRange:{from:'2020-01-01',to:'2026-11-08'}});let calls=0;
  const result=await fetchEuropePmc(search,cfg({include_preprints:true}),{now,wait:async()=>{},fetchImpl:async(url,options)=>{calls++;const u=new URL(url);assert.equal(u.origin+u.pathname,'https://www.ebi.ac.uk/europepmc/webservices/rest/search');assert.equal(u.searchParams.get('resultType'),'core');assert.equal(u.searchParams.get('format'),'json');assert.equal(u.searchParams.get('cursorMark'),'*');assert.ok(u.searchParams.get('query').includes('T-cell & repair'));assert.match(u.searchParams.get('query'),/UPDATE_DATE:\[2026-10-29 TO 2026-11-08\] OR CREATION_DATE:/);assert.match(u.searchParams.get('query'),/FIRST_PDATE:\[2020-01-01 TO 2026-11-08\]/);assert.ok(!u.searchParams.get('query').includes('NOT SRC:PPR'));assert.equal(u.searchParams.has('email'),false);assert.equal(options.headers.Authorization,undefined);assert.equal(options.redirect,'error');return response([record(1)]);}});assert.equal(calls,1);assert.equal(result.failed.length,0);assert.equal(result.items[0].journal,'Journal');assert.equal(result.items[0].authors,'Ada Doe');assert.equal(result.audit[0].dateMode,'UPDATE_DATE_OR_CREATION_DATE');
});
test('Europe PMC handles normal pages, repeats, short/empty final pages and exact hitCount completion',async()=>{
  let calls=0;const queries=[];const result=await run({},async url=>{calls++;queries.push(new URL(url).searchParams.get('query'));return calls===1?response([record(1),record(2)],'next'):response([record(2)],'last');});assert.equal(calls,2);assert.equal(result.items.length,2);assert.equal(result.failed.length,0);assert.equal(result.metrics.duplicateCount,1);assert.equal(queries[0],queries[1]);
  const zero=await run({},async()=>response([],'',200,{},0));assert.equal(zero.failed.length,0);assert.equal(zero.items.length,0);
  const full=await run({},async()=>response([record(1),record(2)],'',200,{},2));assert.equal(full.failed.length,0);
});
test('Europe PMC malformed JSON/shape, missing/stalled/cyclic cursors and hard caps never claim completion',async()=>{
  for(const [config,next,code] of [[{},'*','EUROPE_PMC_CURSOR_STALLED'],[{},'','EUROPE_PMC_CURSOR_STALLED'],[{max_pages:1},'next','EUROPE_PMC_PAGE_LIMIT'],[{request_budget:1},'next','EUROPE_PMC_REQUEST_BUDGET_EXCEEDED'],[{max_results:1},'next','EUROPE_PMC_RESULT_LIMIT']]){const result=await run(config,async()=>response([record(1),record(2)],next));assert.equal(result.failed[0].error,code);assert.equal(result.audit[0].complete,false);}
  for(const text of ['not json','{}']){const result=await run({},async()=>({ok:true,status:200,headers:{get:()=>null},text:async()=>text}));assert.equal(result.failed[0].error,'EUROPE_PMC_RESULTS_INVALID');}
  let calls=0;const cycle=await run({},async()=>response([record(++calls),record(calls+10)],calls===1?'a':calls===2?'b':'a'));assert.equal(cycle.failed[0].error,'EUROPE_PMC_CURSOR_STALLED');assert.equal(calls,3);
});
test('Europe PMC metadata preserves core/lite identifiers, missing fields, nested journal and date precision',()=>{
  const med=normalizeEuropePmcItem({...record(123),doi:'https://doi.org/10.1000/ABC',pmcid:'pmcid:pmc99',abstractText:'<jats:p>text</jats:p>'});assert.equal(med.pmid,'123');assert.equal(med.pmcid,'PMC99');assert.equal(med.doi,'10.1000/abc');assert.equal(med.publication_date,'2026-10');assert.equal(med.publication_date_precision,'month');assert.equal(med.abstract,'text');assert.equal(med.europe_pmc_source,'MED');assert.equal(med.europe_pmc_id,'123');
  const pmc=normalizeEuropePmcItem({id:'PMC99',source:'PMC',title:'Lite',journalTitle:'Lite Journal',pubYear:'2024',pmid:'PMID:123'});assert.equal(pmc.pmcid,'PMC99');assert.equal(pmc.pmid,'123');assert.equal(pmc.publication_date,'2024');assert.equal(pmc.publication_date_precision,'year');assert.equal(pmc.journal,'Lite Journal');assert.doesNotThrow(()=>normalizeEuropePmcItem(null));assert.equal(normalizeEuropePmcItem({title:'No date'}).publication_date,'');assert.equal(normalizeEuropePmcItem({pubYear:'invalid'}).publication_year,null);
});
test('Europe PMC namespaced source+id aliases do not merge colliding local ids or conflicting DOI',()=>{
  const med=normalizeEuropePmcItem({...record(123),title:'Identical title'}),pmc=normalizeEuropePmcItem({...record(123,'PMC'),title:'Identical title'});assert.equal(dedupWithDiagnostics([med,pmc]).items.length,2);assert.ok(getLiteratureIdentityKeys(med).includes('europe_pmc:med:123'));
  const preprint=normalizeEuropePmcItem({...record('PPR1','PPR'),title:'Preprint'});assert.equal(dedupWithDiagnostics([preprint,{...preprint,title:'Revised title'}]).items.length,1);
  assert.equal(dedupWithDiagnostics([{...med,doi:'10.1000/a'},{...med,doi:'10.1000/b'}]).items.length,2);
});
test('Europe PMC MED/PMC overlap and late DOI+PMID mappings bridge existing PubMed/OpenAlex/Crossref records',()=>{
  const med=normalizeEuropePmcItem({...record(123),title:'Shared',pmcid:'PMC99'});
  const pmc=normalizeEuropePmcItem({...record('PMC99','PMC'),title:'Shared',pmid:'123',doi:'10.1000/shared'});
  const items=[{title:'Old title',source:'pubmed',pmid:'123'},{title:'Crossref title',source:'crossref',doi:'10.1000/shared'},med,pmc,{title:'OpenAlex title',source:'openalex',doi:'10.1000/shared'}];
  const merged=dedupWithDiagnostics(items).items;assert.equal(merged.length,1);assert.equal(merged[0].pmcid.toUpperCase(),'PMC99');assert.equal(merged[0].doi,'10.1000/shared');assert.equal(merged[0].europe_pmc_identifiers.length,2);assert.deepEqual(new Set(merged[0].retrieval_sources),new Set(['pubmed','crossref','europe_pmc','openalex']));
  assert.equal(dedupWithDiagnostics([...merged,...items]).items.length,1);
  const incomplete=dedupWithDiagnostics([normalizeEuropePmcItem({source:'MED',pmid:'123',title:'Incomplete'}),normalizeEuropePmcItem({source:'PMC',id:'PMC99',pmid:'123',title:'Mapped'})]).items[0];assert.equal(incomplete.europe_pmc_source,'PMC');assert.equal(incomplete.europe_pmc_id,'PMC99');assert.equal(getLiteratureIdentityKeys(incomplete).includes('europe_pmc:med:pmc99'),false);
});
test('Europe PMC preprint versions are retained and distinct publication DOI is not title-merged',()=>{
  const versionList={version:[{source:'PPR',id:'PPR1',versionNumber:'1'}]};const pre=normalizeEuropePmcItem({...record('PPR1','PPR'),title:'Same title',doi:'10.1000/pre',versionNumber:'2',versionList,pubTypeList:{pubType:['Preprint']}});assert.equal(pre.is_preprint,true);assert.equal(pre.item_type_hint,'manuscript');assert.equal(pre.version_number,'2');assert.deepEqual(pre.version_metadata,versionList);
  const published=normalizeEuropePmcItem({...record(123),title:'Same title',doi:'10.1000/final'});assert.equal(dedupWithDiagnostics([pre,published]).items.length,2);
});
test('Europe PMC fixed update/creation overlap reuses a stable state key and failure preserves watermark',async t=>{
  const root=await fixture(t),stateRoot=path.join(root,'state');const first=await run({},async()=>response([record(1)]),{stateRoot});const update=first.stateUpdates[0];await writeAtomicJson(update.path,update.state);assert.equal(update.state.committed.watermark,now.toISOString());let query;
  const next=await run({},async url=>{query=new URL(url).searchParams.get('query');return response([record(1)])},{stateRoot,now:new Date('2026-11-09T12:00:00Z')});assert.equal(next.stateUpdates[0].path,update.path);assert.match(query,/UPDATE_DATE:\[2026-11-06 TO 2026-11-09\] OR CREATION_DATE:\[2026-11-06 TO 2026-11-09\]/);assert.ok(!query.includes('FIRST_PDATE'));
  const failed=await run({},async()=>response([], '',403),{stateRoot,now:new Date('2026-11-10T12:00:00Z')});assert.deepEqual(failed.stateUpdates[0].state.committed,update.state.committed);
});
test('Europe PMC 429/503 respect Retry-After, attempts consume budget, 403 never retries',async()=>{
  for(const status of [429,503]){let calls=0;const waits=[];const result=await run({request_budget:2},async()=>++calls===1?response([], '',status,{'Retry-After':'2'}):response([record(1)]),{wait:async ms=>waits.push(ms)});assert.equal(result.failed.length,0);assert.equal(calls,2);assert.ok(waits.includes(2000));assert.equal(result.metrics.requestCount,2);}
  let calls=0;const forbidden=await run({},async()=>{calls++;return response([], '',403)});assert.equal(calls,1);assert.equal(forbidden.failed[0].error,'EUROPE_PMC_FORBIDDEN');
  calls=0;const exhausted=await run({request_budget:2},async()=>{calls++;return response([], '',503)});assert.equal(calls,2);assert.equal(exhausted.audit[0].complete,false);
});
test('Europe PMC timeout, pre-cancel and mid-page cancellation never advance successful state',async t=>{
  const root=await fixture(t),stateRoot=path.join(root,'state');const timeout=await run({timeout_ms:5},async(_url,{signal})=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Object.assign(new Error('private failure'),{name:'AbortError'})),{once:true})),{stateRoot});assert.equal(timeout.failed[0].error,'EUROPE_PMC_TIMEOUT');assert.equal(timeout.stateUpdates[0].state.committed,null);
  const controller=new AbortController();controller.abort();let calls=0;const canceled=await run({},async()=>{calls++;return response()},{signal:controller.signal,stateRoot});assert.equal(calls,0);assert.equal(canceled.failed[0].error,'EUROPE_PMC_CANCELED');
  const mid=new AbortController();const partial=await run({},async()=>{mid.abort();return response([record(1),record(2)],'next')},{signal:mid.signal,stateRoot});assert.equal(partial.failed[0].error,'EUROPE_PMC_CANCELED');assert.equal(partial.stateUpdates[0].state.committed,null);
});
test('Europe PMC serializes concurrent adapter calls and uses conservative client pacing',async()=>{
  let active=0,peak=0;const waits=[];const fetchImpl=async()=>{active++;peak=Math.max(peak,active);await new Promise(resolve=>setTimeout(resolve,2));active--;return response()};await Promise.all([run({},fetchImpl,{wait:async ms=>waits.push(ms)}),run({},fetchImpl,{wait:async ms=>waits.push(ms)})]);assert.equal(peak,1);assert.ok(waits.some(ms=>ms>0));
});
test('Europe PMC settings persist and legacy rescue gate remains compatible; explicit off disables requests',async t=>{
  const root=await fixture(t),config=new ConfigService({root,env:{}});await config.updateMany([{id:'europe_pmc.enabled',value:true},{id:'europe_pmc.query',value:'kinase'},{id:'europe_pmc.include_preprints',value:true}]);assert.equal((await new ConfigService({root,env:{}}).list()).find(row=>row.id==='europe_pmc.query').value,'kinase');await assert.rejects(config.update('europe_pmc.page_size',1001),/SETTING_VALUE_INVALID/);
  const legacy=loadSourceSelectionConfig({sourceConfig:{research_domain:'biomedical',override_enabled_sources:['pubmed_pmc'],retrieval:{europe_pmc:{rescue_enabled:true,validated_unique_recall:true}}}});assert.equal(resolveRetrievalPlan(legacy).europePmcEnabled,false);assert.equal(resolveRetrievalPlan(legacy).europePmcRescueEnabled,true);
  await config.updateMany([{id:'europe_pmc.enabled',value:false}]);const plan=resolveRetrievalPlan(loadSourceSelectionConfig({root}));assert.equal(plan.europePmcEnabled,false);assert.equal(plan.europePmcRescueEnabled,false);
});
test('Europe PMC formal source success/failure/disabled keep PubMed, OpenAlex and Crossref running without duplicate rescue',async t=>{
  const root=await fixture(t);let epmc=0,pubmed=0,oa=0,crossref=0;const fetchers={fetchPubMed:async()=>{pubmed++;return {...empty,items:[{title:'PubMed',pmid:'123',source:'pubmed'}]}},fetchOpenAlex:async()=>{oa++;return empty},fetchCrossref:async()=>{crossref++;return empty},fetchEuropePmc:async()=>{epmc++;throw new Error('EUROPE_PMC_UNAVAILABLE')},fetchEuropePmcRescue:async()=>{throw new Error('duplicate rescue')}};
  const result=await runSourceSelectionAndFetch({root,pubmedPmcConfig:{query:'biomedical',databases:['pubmed']},now,fetchers});assert.equal(epmc,1);assert.equal(pubmed,1);assert.equal(oa,1);assert.equal(crossref,1);assert.equal(result.db.items.length,1);assert.equal(result.europePmc.failed[0].error,'EUROPE_PMC_UNAVAILABLE');
  fetchers.fetchEuropePmc=(search,config,options)=>{assert.equal(search.originalQuery,'graphene');assert.deepEqual(search.dateRange,{from:'',to:''});return fetchEuropePmc(search,config,{...options,fetchImpl:async()=>response([record(123)]),wait:async()=>{}})};
  const success=await runSourceSelectionAndFetch({root,pubmedPmcConfig:{query:'biomedical',minDate:'2026-11-01',maxDate:'2026-11-08',databases:['pubmed']},now,fetchers});assert.equal(success.europePmc.items.length,1);assert.equal(success.europePmc.stateUpdates.length,1);assert.ok(success.sourceSelection.enabled_sources.includes('europe_pmc'));
  await new ConfigService({root,env:{}}).update('europe_pmc.enabled',false);epmc=0;fetchers.fetchEuropePmc=async()=>{epmc++;return empty};await runSourceSelectionAndFetch({root,pubmedPmcConfig:{query:'biomedical'},now,fetchers});assert.equal(epmc,0);
});
test('Europe PMC HTTP connection test is session/CSRF protected, fixed core request and needs no credentials',async t=>{
  const root=await fixture(t);let calls=0;const running=await startControlCenter({root,port:0,services:{secrets:new SecretService({root,env:{}})},sourceFetchImpl:async(url,options)=>{calls++;const u=new URL(url);assert.equal(u.searchParams.get('pageSize'),'1');assert.equal(u.searchParams.get('resultType'),'core');assert.equal(options.headers.Authorization,undefined);return response([record(1)]);}});t.after(async()=>{running.server.closeAllConnections();await new Promise(resolve=>running.server.close(resolve))});const origin=new URL(running.url).origin;const session=await fetch(origin+'/api/session');const token=(await session.json()).token,cookie=session.headers.get('set-cookie').split(';')[0];const headers={cookie,origin,'x-csrf-token':token,'Content-Type':'application/json'};assert.equal((await fetch(origin+'/api/sources/europe-pmc/test',{method:'POST',body:'{}'})).status,403);assert.equal((await fetch(origin+'/api/sources/europe-pmc/test',{method:'POST',headers,body:'{"key":"not-supported"}'})).status,400);const tested=await fetch(origin+'/api/sources/europe-pmc/test',{method:'POST',headers,body:'{}'});assert.equal(tested.status,200);assert.equal((await tested.json()).ok,true);assert.equal(calls,1);
});
