import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fetchArxiv,parseArxivAtom,arxivIdentifier,compileArxivIntent} from '../../workflow/tools/stage1/arxiv_source.mjs';
import {arxivRequestController} from '../../workflow/tools/lib/arxiv_request_policy.mjs';
import {buildSearchIntent} from '../../workflow/tools/stage1/search_intent.mjs';
import {runSourceSelectionAndFetch} from '../../workflow/tools/stage1/source_selection_step.mjs';
import {loadSourceSelectionConfig,resolveRetrievalPlan} from '../../workflow/tools/lib/literature_config.mjs';
import {ConfigService} from '../../workflow/tools/lib/control_config_service.mjs';
import {SecretService} from '../../workflow/tools/lib/control_credentials_service.mjs';
import {getLiteratureIdentityKeys,getLiteratureDedupeFingerprints} from '../../workflow/tools/lib/literature_identity.mjs';
import {dedupWithDiagnostics} from '../../workflow/tools/stage1/dedupe_step.mjs';
import {writeAtomicJson} from '../../workflow/tools/stage1/source_state.mjs';
import {findLiteratureRecord,ZOTERO_LIBRARY_INDEX_SCHEMA_VERSION} from '../../workflow/tools/lib/zotero_library_index_store.mjs';
import {addDuplicateIndexItem,findByIndex} from '../../workflow/tools/stage2/duplicate_fingerprints.mjs';
import {verifyCachedDuplicateMatch,findExistingByExactFields} from '../../workflow/tools/stage2/duplicate_scan.mjs';
import {startControlCenter} from '../../workflow/tools/web/server.mjs';
const ATOM='http://www.w3.org/2005/Atom',OS='http://a9.com/-/spec/opensearch/1.1/',ARXIV='http://arxiv.org/schemas/atom';
const now=new Date('2026-11-09T12:00:00Z'),intent=buildSearchIntent({query:'graphene'});
function entry(id='2301.01234v1',extra={}){const p=extra.prefix || '';return `<${p}entry><${p}id>http://arxiv.org/abs/${id}</${p}id><${p}title>${extra.title || 'A &amp; B'}</${p}title><${p}summary>${extra.summary || 'Summary'}</${p}summary><${p}published>${extra.published ?? '2026-11-01T00:00:00Z'}</${p}published><${p}updated>${extra.updated ?? '2026-11-08T00:00:00Z'}</${p}updated><${p}author><${p}name>Ada</${p}name></${p}author><${p}category term="cs.AI"/><arxiv:primary_category term="cs.AI"/><arxiv:journal_ref>Journal 2026</arxiv:journal_ref>${extra.doi?`<arxiv:doi>${extra.doi}</arxiv:doi>`:''}</${p}entry>`;}
function feed(entries=[],{total=entries.length,start=0,prefix=''}={}){return `<?xml version="1.0"?><${prefix}feed ${prefix?'xmlns:a':'xmlns'}="${ATOM}" xmlns:arxiv="${ARXIV}" xmlns:opensearch="${OS}"><opensearch:totalResults>${total}</opensearch:totalResults><opensearch:startIndex>${start}</opensearch:startIndex><opensearch:itemsPerPage>2</opensearch:itemsPerPage>${entries.join('')}</${prefix}feed>`;}
const response=(xml=feed(),status=200,headers={})=>({ok:status===200,status,headers:{get:name=>Object.entries(headers).find(([key])=>key.toLowerCase()===name.toLowerCase())?.[1] || ''},text:async()=>xml});
const cfg=extra=>({enabled:true,per_page:2,request_budget:5,max_pages:6,update_checks_enabled:false,...extra});
async function fixture(t){await fs.mkdir('tests/runs',{recursive:true});const root=await fs.mkdtemp(path.resolve('tests/runs/arxiv-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));await fs.mkdir(path.join(root,'config'));const template=JSON.parse(await fs.readFile('config/paperecho.config.example.json'));template.schemaVersion=6;template.sources={research_domain:'non_biomedical_stem',domain_options:{non_biomedical_stem:{primary_sources:['openalex'],supplemental_sources:['pubmed_pmc','crossref','europe_pmc','arxiv']}},override_enabled_sources:['pubmed_pmc','openalex','crossref','europe_pmc','arxiv'],retrieval:{crossref:{enabled:true,query:'graphene'},europe_pmc:{enabled:true,query:'graphene'},arxiv:{enabled:true,query:'graphene',update_checks_enabled:false}}};template.openalex={enabled:true,query:'graphene'};await fs.writeFile(path.join(root,'config/paperecho.config.json'),JSON.stringify(template));return root;}
const ticks=new Map();
function run(root,config,fetchImpl,extra={}){ticks.set(root,Math.max(ticks.get(root)||0,Date.now()));return fetchArxiv(intent,cfg(config),{root,rateRoot:path.join(root,'state'),now,fetchImpl,...extra,clock:()=>ticks.get(root),wait:async ms=>{ticks.set(root,ticks.get(root)+ms);await extra.wait?.(ms);}});}
const empty={items:[],failed:[],stateUpdates:[],audit:[],config:{},metrics:{}};

test('arXiv Atom parses default/prefixed namespaces, entities, categories and publication DOI relationship',()=>{
  for(const prefix of ['', 'a:']){const parsed=parseArxivAtom(feed([entry('2301.01234v2',{prefix,title:'A &amp; B &#x3C; C',summary:'&lt;img src=x onerror=y&gt;',doi:'https://doi.org/10.1000/ABC'})],{prefix}));const item=parsed.items[0];assert.equal(item.title,'A & B < C');assert.equal(item.abstract,'<img src=x onerror=y>');assert.equal(item.arxiv,'2301.01234');assert.equal(item.arxiv_version,2);assert.equal(item.published_doi,'10.1000/abc');assert.equal(item.doi,'');assert.equal(item.primary_category,'cs.AI');assert.deepEqual(item.categories,['cs.AI']);assert.equal(item.authors,'Ada');assert.equal(item.is_preprint,true);assert.equal(parsed.totalResults,1);}
  const inline=feed([entry()]).replace(` xmlns:opensearch="${OS}"`,'').replaceAll('<opensearch:',`<opensearch:`);const bound=inline.replace(/<opensearch:(\w+)>/g,`<opensearch:$1 xmlns:opensearch="${OS}">`);assert.equal(parseArxivAtom(bound).totalResults,1);
});
test('arXiv XML rejects DTD/entities, wrong namespaces, malformed/truncated HTML and API error feeds',()=>{
  for(const xml of ['<!DOCTYPE feed [<!ENTITY x SYSTEM "https://outside.test/entity">]>'+feed(),feed([entry().replace('A &amp; B','&bogus;')]),feed([entry().replace('A &amp; B','&#0;')]),feed().slice(0,-5),'<html>unavailable</html>',feed().replace(ATOM,'urn:wrong')])assert.throws(()=>parseArxivAtom(xml),/ARXIV_/);
  assert.throws(()=>parseArxivAtom(feed(['<entry><id>http://arxiv.org/api/errors#bad</id><title>Error</title></entry>'])),/ARXIV_ERROR_FEED/);
  const spoof=feed([entry().replace('</entry>','<evil:doi xmlns:evil="urn:evil">10.1000/spoof</evil:doi></entry>')]);assert.equal(parseArxivAtom(spoof).items[0].published_doi,'');
});
test('arXiv new/old IDs preserve versions while invalid dates and optional fields remain safe',()=>{
  assert.deepEqual(arxivIdentifier('https://arxiv.org/pdf/hep-th/9901001v2.pdf'),{base:'hep-th/9901001',version:2,id:'hep-th/9901001v2'});assert.equal(arxivIdentifier('2301.01234').version,null);assert.equal(arxivIdentifier('2301.1'),null);
  const item=parseArxivAtom(feed([entry('hep-th/9901001v1',{published:'2026-02-31T00:00:00Z',updated:'invalid'})])).items[0];assert.equal(item.publication_date,'');assert.equal(item.updated,'');assert.equal(item.publication_year,null);
  const minimal=parseArxivAtom(feed(['<entry><id>https://arxiv.org/abs/2301.01234v1</id><title>Minimal</title></entry>'])).items[0];assert.equal(minimal.abstract,'');assert.equal(minimal.authors,'');assert.equal(minimal.is_preprint,true);
  assert.equal(getLiteratureDedupeFingerprints({arxiv:'https://arxiv.org/pdf/2301.01234v2.pdf'}).arxiv,'2301.01234v2');
});
test('arXiv query maps common AST to all fields/ANDNOT and rejects unsupported field syntax',()=>{
  const compiled=compileArxivIntent(buildSearchIntent({query:'("T-cell & repair" OR kinase) AND NOT mouse'}));assert.ok(compiled.query.includes('all:"T-cell & repair"'));assert.ok(compiled.query.includes(' OR '));assert.ok(compiled.query.includes(' ANDNOT '));
  for(const query of ['ti:electron','immune[MeSH]','immune*','NOT mouse','mouse OR NOT rat'])assert.throws(()=>compileArxivIntent(buildSearchIntent({query})),/ARXIV_QUERY_UNSUPPORTED/);
  assert.ok(compileArxivIntent({...intent,publicationTypes:['article']}).warnings.includes('publication_type_filter_not_mapped_arxiv_preprints_only'));
});
test('arXiv submittedDate query is safely encoded and pagination validates total/start/actual entries',async t=>{
  const root=await fixture(t);const starts=[],queries=[];const result=await run(root,{},async(url,options)=>{const u=new URL(url);assert.equal(u.origin+u.pathname,'https://export.arxiv.org/api/query');assert.equal(options.headers.Authorization,undefined);assert.equal(options.redirect,'error');assert.equal(u.searchParams.get('sortBy'),'submittedDate');starts.push(u.searchParams.get('start'));queries.push(u.searchParams.get('search_query'));return response(starts.length===1?feed([entry(),entry('2301.01235v1')],{total:3}):feed([entry('2301.01236v1')],{total:3,start:2}));});assert.equal(result.failed.length,0);assert.deepEqual(starts,['0','2']);assert.equal(queries[0],queries[1]);assert.match(queries[0],/submittedDate:\[202610301200 TO 202611091200\]/);assert.equal(result.items.length,3);
  assert.equal((await run(root,{},async()=>response(feed()))).failed.length,0);
});
test('arXiv paging rejects incorrect/repeated offsets, early empty pages, caps and request exhaustion',async t=>{
  const root=await fixture(t);
  for(const [config,fetchImpl,code] of [[{},async()=>response(feed([entry()],{total:1,start:1})),'ARXIV_PAGING_INVALID'],[{},async()=>response(feed([],{total:4})),'ARXIV_PAGING_INCOMPLETE'],[{max_pages:1},async()=>response(feed([entry(),entry('2301.01235v1')],{total:4})),'ARXIV_PAGE_LIMIT'],[{request_budget:1},async()=>response(feed([entry(),entry('2301.01235v1')],{total:4})),'ARXIV_REQUEST_BUDGET_EXHAUSTED'],[{max_results:1},async()=>response(feed([entry(),entry('2301.01235v1')])),'ARXIV_RESULT_LIMIT']]){const result=await run(root,config,fetchImpl);assert.equal(result.failed[0].error,code);assert.equal(result.audit.at(-1).complete,false);}
  const repeated=await run(root,{},async url=>response(feed([entry(),entry('2301.01235v1')],{total:4,start:Number(new URL(url).searchParams.get('start'))})));assert.equal(repeated.failed[0].error,'ARXIV_PAGE_STALLED');
});
test('arXiv version dedupe preserves snapshots, legacy version semantics and separates published DOI',async t=>{
  const root=await fixture(t);const result=await run(root,{},async()=>response(feed([entry('2301.01234v1',{title:'Old'}),entry('2301.01234v2',{title:'New',doi:'10.1000/published'})])));assert.equal(result.items.length,1);assert.equal(result.items[0].arxiv_version,2);assert.equal(result.items[0].title,'New');assert.equal(result.items[0].arxiv_versions.length,2);
  const merged=dedupWithDiagnostics([result.items[0],{source:'semantic_scholar',title:'Legacy',arxiv:'2301.01234v1',is_preprint:true}]).items;assert.equal(merged.length,1);assert.ok(merged[0].arxiv_versions.some(version=>version.title==='Legacy'));
  assert.equal(dedupWithDiagnostics([{title:'Same',arxiv:'2301.01234v1'},{title:'Same',arxiv:'2301.01234v2'}]).items.length,2);
  for(const source of ['crossref','openalex','europe_pmc','pubmed'])assert.equal(dedupWithDiagnostics([result.items[0],{source,title:'New',doi:'10.1000/published',arxiv:'2301.01234',is_preprint:false}]).items.length,2);
  assert.equal(dedupWithDiagnostics([result.items[0],{...result.items[0],arxiv:'2301.01235',arxiv_id:'2301.01235',url:'https://arxiv.org/abs/2301.01235',arxiv_versions:[]}]).items.length,2);
});
test('arXiv incremental state detects known versions and bounded updated-head coverage without a fake date filter',async t=>{
  const root=await fixture(t),stateRoot=path.join(root,'state');const first=await run(root,{},async()=>response(feed([entry('2301.01234v1')])),{stateRoot});await writeAtomicJson(first.stateUpdates[0].path,first.stateUpdates[0].state);
  const phases=[];const second=await run(root,{update_checks_enabled:true},async url=>{const u=new URL(url);if(u.searchParams.has('id_list')){phases.push('known');assert.equal(u.searchParams.get('id_list'),'2301.01234');return response(feed([entry('2301.01234v2',{title:'Version two'})]));}if(u.searchParams.get('sortBy')==='lastUpdatedDate'){phases.push('head');assert.ok(!u.searchParams.get('search_query').includes('submittedDate'));assert.ok(!u.searchParams.get('search_query').includes('lastUpdatedDate:'));return response(feed([entry('2301.01236v1')],{total:1000}));}phases.push('submitted');assert.match(u.searchParams.get('search_query'),/submittedDate:\[202611071200 TO 202611101200\]/);return response(feed());},{stateRoot,now:new Date('2026-11-10T12:00:00Z')});assert.equal(second.failed.length,0);assert.deepEqual(phases,['submitted','known','head']);assert.equal(second.stateUpdates[0].path,first.stateUpdates[0].path);assert.equal(second.audit.at(-1).updateCoverageComplete,false);assert.equal(second.audit.at(-1).versionObservations[0].versionUpdated,true);assert.equal(second.stateUpdates[0].state.committed.knownVersions['2301.01234'].version,2);
  const failed=await run(root,{},async()=>response('',503),{stateRoot});assert.deepEqual(failed.stateUpdates[0].state.committed,first.stateUpdates[0].state.committed);
});
test('arXiv 429/503 retry at most three times within request budget and respect Retry-After',async t=>{
  const root=await fixture(t);
  for(const status of [429,503]){let calls=0;const waits=[];const result=await run(root,{request_budget:2},async()=>++calls===1?response('',status,{'Retry-After':'4'}):response(feed()),{wait:async ms=>waits.push(ms)});assert.equal(result.failed.length,0);assert.equal(calls,2);assert.ok(waits.includes(4000));}
  let calls=0;const exhausted=await run(root,{request_budget:2},async()=>{calls++;return response('',503)});assert.equal(calls,2);assert.equal(exhausted.failed[0].error,'ARXIV_UNAVAILABLE');
  const long=await run(root,{},async()=>response('',429,{'Retry-After':'60'}));assert.equal(long.metrics.requestCount,1);assert.equal(long.failed[0].error,'ARXIV_RATE_LIMITED');
});
test('arXiv timeout/cancel preserve prior successful watermarks and never request after pre-cancel',async t=>{
  const root=await fixture(t),stateRoot=path.join(root,'state');const successful=await run(root,{},async()=>response(feed()),{stateRoot});await writeAtomicJson(successful.stateUpdates[0].path,successful.stateUpdates[0].state);
  const timeout=await run(root,{timeout_ms:5,request_budget:1},async(_url,{signal})=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Object.assign(new Error('transport'),{name:'AbortError'})),{once:true})),{stateRoot});assert.equal(timeout.failed[0].error,'ARXIV_TIMEOUT');assert.deepEqual(timeout.stateUpdates[0].state.committed,successful.stateUpdates[0].state.committed);
  const control=new AbortController();control.abort();let calls=0;const canceled=await run(root,{},async()=>{calls++;return response()},{stateRoot,signal:control.signal});assert.equal(calls,0);assert.equal(canceled.failed[0].error,'ARXIV_CANCELED');
});
test('arXiv shared control serializes bodies and enforces three-second completion gaps across two processes',async t=>{
  const root=await fixture(t),events=path.join(root,'events.jsonl'),moduleUrl=new URL('../../workflow/tools/lib/arxiv_request_policy.mjs',import.meta.url).href;
  const code=`import fs from 'node:fs/promises';import {setTimeout as sleep} from 'node:timers/promises';import {arxivRequestController} from ${JSON.stringify(moduleUrl)};const controller=arxivRequestController({rateRoot:process.argv[1],wait:ms=>sleep(ms)});await controller.run(async()=>{await fs.appendFile(process.argv[2],JSON.stringify({kind:'start',pid:process.pid,time:Date.now()})+'\\n');await sleep(30);await fs.appendFile(process.argv[2],JSON.stringify({kind:'finish',pid:process.pid,time:Date.now()})+'\\n');});`;
  const child=()=>new Promise((resolve,reject)=>{const process=spawn(globalThis.process.execPath,['--input-type=module','-e',code,root,events],{env:{...globalThis.process.env,PAPERECHO_SKIP_DOTENV:'1'},stdio:['ignore','ignore','pipe']});let error='';process.stderr.on('data',data=>error+=data);process.on('error',reject);process.on('close',status=>status===0?resolve():reject(new Error(error)));});
  await Promise.all([child(),child()]);const lines=(await fs.readFile(events,'utf8')).trim().split('\n').map(line=>JSON.parse(line));assert.deepEqual(lines.map(row=>row.kind),['start','finish','start','finish']);assert.ok(lines[2].time-lines[1].time>=3000);
});
test('arXiv request owner fails closed on missing root, cooldown and canceled queue',async t=>{
  assert.throws(()=>arxivRequestController({}),/ARXIV_REQUEST_OWNER_REQUIRED/);const root=await fixture(t);await fs.mkdir(path.join(root,'request-control'));await fs.writeFile(path.join(root,'request-control','arxiv.json'),JSON.stringify({cooldownUntil:Date.now()+60000}));let calls=0;await assert.rejects(arxivRequestController({rateRoot:root,wait:async()=>{}}).run(async()=>calls++),/ARXIV_COOLDOWN/);assert.equal(calls,0);
});
test('arXiv config/Source Selection enable, disable and failures preserve other sources and produce auditable candidates',async t=>{
  const root=await fixture(t),config=new ConfigService({root,env:{}});await config.update('arxiv.query','electron');assert.equal((await config.list()).find(row=>row.id==='arxiv.query').value,'electron');let calls=0;const fetchers={fetchPubMed:async()=>empty,fetchOpenAlex:async()=>empty,fetchCrossref:async()=>empty,fetchEuropePmc:async()=>empty,fetchArxiv:async()=>{calls++;throw new Error('ARXIV_UNAVAILABLE')}};
  const failed=await runSourceSelectionAndFetch({root,pubmedPmcConfig:{query:'biology',databases:['pubmed']},now,fetchers});assert.equal(calls,1);assert.equal(failed.arxiv.failed[0].error,'ARXIV_UNAVAILABLE');
  fetchers.fetchArxiv=(search,config,options)=>{assert.equal(search.originalQuery,'electron');return run(root,config,async()=>response(feed([entry()])),{...options,stateRoot:path.join(root,'state')});};
  const success=await runSourceSelectionAndFetch({root,pubmedPmcConfig:{query:'biology'},now,pipeDir:path.join(root,'pipeline'),deferCommit:true,fetchers});assert.equal(success.arxiv.items.length,1);assert.equal(success.retrievalTransaction.artifact.candidates.arxiv.length,1);assert.equal(success.retrievalTransaction.artifact.complete,true);assert.equal(success.retrievalTransaction.stateUpdates.length,1);
  await config.update('arxiv.enabled',false);assert.equal(resolveRetrievalPlan(loadSourceSelectionConfig({root})).arxivEnabled,false);calls=0;fetchers.fetchArxiv=async()=>{calls++;return empty};await runSourceSelectionAndFetch({root,pubmedPmcConfig:{},now,fetchers});assert.equal(calls,0);
});
test('arXiv connection HTTP is authenticated, fixed-target, one request and contains no credentials',async t=>{
  const root=await fixture(t);let calls=0;const running=await startControlCenter({root,port:0,env:{},services:{config:new ConfigService({root,env:{}}),secrets:new SecretService({root,env:{}})},sourceFetchImpl:async(url,options)=>{calls++;assert.equal(new URL(url).searchParams.get('max_results'),'1');assert.equal(options.headers.Authorization,undefined);return response(feed([entry()]));}});t.after(async()=>{running.server.closeAllConnections();await new Promise(resolve=>running.server.close(resolve))});const origin=new URL(running.url).origin;const session=await fetch(origin+'/api/session');const token=(await session.json()).token,cookie=session.headers.get('set-cookie').split(';')[0],headers={cookie,origin,'x-csrf-token':token,'Content-Type':'application/json'};assert.equal((await fetch(origin+'/api/sources/arxiv/test',{method:'POST',body:'{}'})).status,403);assert.equal((await fetch(origin+'/api/sources/arxiv/test',{method:'POST',headers,body:'{"url":"https://outside.test"}'})).status,400);const tested=await fetch(origin+'/api/sources/arxiv/test',{method:'POST',headers,body:'{}'});assert.equal((await tested.json()).ok,true);assert.equal(calls,1);
});


test('arXiv version changes reuse historical live/shared indexes and verify cached matches without schema migration',async()=>{
  const candidate=parseArxivAtom(feed([entry('2301.01234v2',{title:'New title'})])).items[0],previous={title:'Old title',arxiv:'2301.01234v1',is_preprint:true};
  const index={byDoi:new Map(),byPmid:new Map(),byPmcid:new Map(),byArxiv:new Map(),byTitle:new Map(),meta:new Map()};addDuplicateIndexItem(index,previous,'OLD',{fromCache:true});
  const match=findByIndex(candidate,index);assert.equal(match.itemKey,'OLD');assert.equal(match.reason,'duplicate_by_arxiv_base');assert.equal(await verifyCachedDuplicateMatch(candidate,match,{liveItemsByKey:new Map([['OLD',previous]])}),true);
  const shared={records:{old:{identity:{arxiv:'2301.01234v1',title:'Old title'},presence:{local:true}}}};assert.equal(findLiteratureRecord(shared,candidate,'local'),shared.records.old);assert.equal(ZOTERO_LIBRARY_INDEX_SCHEMA_VERSION,2);
  let calls=0;const key=await findExistingByExactFields(candidate,{zoteroBackend:{searchLibrary:async()=>{calls++;return {items:[{key:'OLD',...previous}],failed:[]};}}});assert.equal(key,'OLD');assert.ok(calls>0);
  assert.equal(findByIndex({title:'Different',arxiv:'2301.01234v2'},index),null);
});
test('arXiv historical aliases reject published-record and reliable-identifier conflicts',()=>{
  const candidate=parseArxivAtom(feed([entry('2301.01234v2')])).items[0];
  for(const previous of [{arxiv:'2301.01234v1',doi:'10.1000/published',is_preprint:false},{arxiv:'2301.01235v1'}]){
    const index={byDoi:new Map(),byPmid:new Map(),byPmcid:new Map(),byArxiv:new Map(),byTitle:new Map(),meta:new Map()};addDuplicateIndexItem(index,previous,'OLD');assert.equal(findByIndex(candidate,index),null);assert.equal(findLiteratureRecord({records:{old:{identity:previous}}},candidate),null);
  }
});


test('arXiv HTTP error bodies are canceled inside the request slot before another attempt',async t=>{
  const root=await fixture(t);let bodies=0,peak=0,calls=0,cancels=0;
  const result=await run(root,{request_budget:2},async()=>{calls++;bodies++;peak=Math.max(peak,bodies);if(calls===1)return {...response('',503),body:{cancel:async()=>{await Promise.resolve();bodies--;cancels++;}}};return {...response(),text:async()=>{bodies--;return feed();}};});
  assert.equal(result.failed.length,0);assert.equal(calls,2);assert.equal(cancels,1);assert.equal(peak,1);assert.equal(bodies,0);
});
test('arXiv queue is bounded and cancellation returns before an earlier request completes',async t=>{
  const root=await fixture(t);let tick=Date.now(),release,entered,called=false;const ready=new Promise(resolve=>entered=resolve),options={rateRoot:root,clock:()=>tick,wait:async ms=>{tick+=ms;}};
  const first=arxivRequestController(options).run(async()=>{entered();await new Promise(resolve=>release=resolve);});await ready;
  const abort=new AbortController(),second=arxivRequestController({...options,signal:abort.signal}).run(async()=>{called=true;});
  const third=arxivRequestController(options).run(async()=>{}),fourth=arxivRequestController(options).run(async()=>{});
  await assert.rejects(arxivRequestController(options).run(async()=>{}),/ARXIV_REQUEST_BUSY/);abort.abort();await assert.rejects(second,/ARXIV_CANCELED/);release();await Promise.all([first,third,fourth]);assert.equal(called,false);
});
