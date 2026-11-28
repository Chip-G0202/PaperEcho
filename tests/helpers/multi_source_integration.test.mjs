import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {runSourceSelectionAndFetch} from '../../workflow/tools/stage1/source_selection_step.mjs';
import {dedupWithDiagnostics} from '../../workflow/tools/stage1/dedupe_step.mjs';
import {buildSourceState, canonicalQueryHash, sourceStatePath, loadSourceState, writeAtomicJson, commitRetrievalTransaction} from '../../workflow/tools/stage1/source_state.mjs';
import {loadSourceSelectionConfig, resolveRetrievalPlan} from '../../workflow/tools/lib/literature_config.mjs';
import {ConfigService} from '../../workflow/tools/lib/control_config_service.mjs';
import {SecretService} from '../../workflow/tools/lib/control_credentials_service.mjs';
import {installWorkflowCancellation, workflowCancellationSignal} from '../../workflow/tools/lib/workflow_cancellation.mjs';
import {normalizeSemanticScholarItem, normalizeEuropePmcItem, normalizeCrossrefDiscoveryItem} from '../../workflow/tools/stage1/retrieval_sources.mjs';
import {normalizeOpenAlexItem} from '../../workflow/tools/stage1/retrieval_step.mjs';
import {buildCreateItemRequest} from '../../workflow/tools/stage2/item_payload.mjs';
import {SOURCE_COLLECTIONS} from '../../workflow/tools/stage2/collection_preparation_step.mjs';
import {classifyItem} from '../../workflow/tools/stage1/rule_classifier.mjs';
import {getReviewDisplayMetadata} from '../../workflow/tools/lib/review_display_metadata.mjs';
import vm from 'node:vm';

const sources=['pubmed_pmc','openalex','crossref','europe_pmc','arxiv','semantic_scholar'];
const slots=['db','openalex','crossref','europePmc','arxiv','semanticScholar'];
const methods=['fetchPubMed','fetchOpenAlex','fetchCrossref','fetchEuropePmc','fetchArxiv','fetchSemanticScholar'];
const now=new Date('2026-11-09T12:00:00Z');
const pubmed={query:'graphene',databases:['pubmed'],minDate:'2026/11/01',maxDate:'2026/11/09'};
const empty=()=>({items:[],failed:[],audit:[],stateUpdates:[],config:{},metrics:{}});
const paper=(source,n)=>({title:`Synthetic ${n}`,doi:`10.1000/integration-${n}`,source,source_platform:source==='pubmed_pmc'?'pubmed':source,source_channel:'database',journal:'Fixture Journal',publication_date:'2026-11',publication_date_precision:'month'});
const rows=result=>slots.flatMap(slot=>result[slot].items);

async function fixture(t,selected=sources){
  const root=await fs.mkdtemp(path.resolve('tests/runs/multi-source-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  await fs.mkdir(path.join(root,'config'));
  await setSources(root,selected);
  await fs.writeFile(path.join(root,'config/openalex_search.json'),JSON.stringify({enabled:true,query:'graphene',filters:{},semantic_rescue_enabled:false}));
  return root;
}
async function setSources(root,selected){
  await fs.writeFile(path.join(root,'config/source_selection.json'),JSON.stringify({version:1,research_domain:'biomedical',domain_options:{biomedical:{primary_sources:['pubmed_pmc'],supplemental_sources:[]}},override_enabled_sources:selected,retrieval:{diagnostics:{enabled:false},crossref:{query:'graphene',rescue_enabled:false},europe_pmc:{query:'graphene',rescue_enabled:false},arxiv:{query:'graphene'},semantic_scholar:{query:'graphene'},openalex:{semantic_rescue_enabled:false}}}));
}
function adapters(callback){
  return Object.fromEntries([...sources.map((source,i)=>[methods[i],(...args)=>callback(source,i,args)]),['fetchRssAll',async()=>{throw new Error('UNSELECTED_RSS');}],['fetchCrossrefRescue',async()=>{throw new Error('DUPLICATE_CROSSREF_RESCUE');}],['fetchEuropePmcRescue',async()=>{throw new Error('DUPLICATE_EPMC_RESCUE');}]]);
}
const collect=(root,fetchers,extra={})=>runSourceSelectionAndFetch({root,pubmedPmcConfig:pubmed,now,fetchers,...extra});

test('all 64 six-source switch combinations schedule each enabled source exactly once, including none',async t=>{
  const root=await fixture(t);
  for(let mask=0;mask<64;mask++){
    const selected=sources.filter((_,i)=>mask&(1<<i));await setSources(root,selected);const calls=[];
    const result=await collect(root,adapters(async(source,i)=>{calls.push(source);return {...empty(),items:[paper(source,i)]};}));
    assert.deepEqual(calls.slice().sort(),selected.slice().sort(),`source mask ${mask}`);
    assert.equal(rows(result).length,selected.length,`source mask ${mask}`);
    assert.equal(result.retrievalHealth.unionCandidateCount,selected.length,`source mask ${mask}`);
  }
});

test('completion order, repeated pages/runs and late ID bridges preserve six-source identity and provenance',async t=>{
  const root=await fixture(t);
  const records=[{...paper('pubmed',0),doi:'',pmid:'7'},normalizeOpenAlexItem({id:'https://openalex.org/W1',doi:'https://doi.org/10.1000/BRIDGE',title:'OpenAlex spelling',publication_date:'2026-11-01'}),normalizeCrossrefDiscoveryItem({DOI:'10.1000/bridge',title:['Crossref spelling'],published:{'date-parts':[[2026,11]]},type:'journal-article'}),normalizeEuropePmcItem({source:'MED',id:'7',pmid:'7',pmcid:'PMC8',title:'Europe PMC spelling',pubYear:'2026'}),{...paper('arxiv',4),doi:'',arxiv:'2301.01234',arxiv_versions:[{id:'2301.01234v1',version:1},{id:'2301.01234v2',version:2}],is_preprint:true,published_doi:'10.1000/bridge'},normalizeSemanticScholarItem({paperId:'P1',corpusId:123,title:'Late bridge',externalIds:{DOI:'10.1000/bridge',PubMed:'7',PubMedCentral:'PMC8'},publicationTypes:['JournalArticle'],year:2026})];
  let baseline;
  for(const reverse of [false,true]){
    const completed=[];const result=await collect(root,adapters(async(source,i)=>{await new Promise(resolve=>setTimeout(resolve,reverse?6-i:i));completed.push(source);return {...empty(),items:[structuredClone(records[i]),structuredClone(records[i])]};}));
    assert.notEqual(completed[0],reverse?'pubmed_pmc':'semantic_scholar');
    const merged=dedupWithDiagnostics(rows(result)).items;assert.equal(merged.length,2);assert.equal(result.retrievalHealth.unionCandidateCount,2);
    const formal=merged.find(item=>!item.is_preprint);assert.equal(formal.pmid,'7');assert.equal(formal.pmcid,'PMC8');assert.equal(formal.semantic_scholar_id,'P1');assert.equal(formal.corpus_id,'123');assert.equal(formal.europe_pmc_id,'7');
    assert.deepEqual(new Set(formal.retrieval_sources),new Set(['pubmed','openalex','crossref','europe_pmc','semantic_scholar']));
    assert.equal(merged.find(item=>item.is_preprint).arxiv_versions.length,2);
    assert.equal(dedupWithDiagnostics([...structuredClone(merged),...rows(result)]).items.length,2);
    const identity=merged.map(item=>({doi:item.doi,pmid:item.pmid,pmcid:item.pmcid,arxiv:item.arxiv,paperId:item.semantic_scholar_id,corpusId:item.corpus_id,sources:[...(item.retrieval_sources || [])].sort()}));
    if(baseline)assert.deepEqual(identity,baseline);else baseline=identity;
  }
  for(const order of [records,[...records].reverse(),[records[5],...records.slice(0,5)]])assert.equal(dedupWithDiagnostics(structuredClone(order)).items.length,2);
  assert.equal(dedupWithDiagnostics([{title:'Same',doi:'10.1000/a'},{title:'Same',doi:'10.1000/b'},{title:'No DOI',pmid:'1'},{title:'No DOI',pmid:'2'}]).items.length,4);
});

test('source transaction commits independent state, retains a failed source watermark and does not duplicate repeated candidates',async t=>{
  const root=await fixture(t),stateRoot=path.join(root,'state'),pipeDir=path.join(root,'pipeline');
  const paths=new Map();let failing=false;
  const fetchers=adapters(async(source,i)=>{
    const queryHash=canonicalQueryHash({source,query:'graphene'}),file=sourceStatePath({stateRoot,profile:'weekly',source,queryHash});paths.set(source,file);
    const previous=await loadSourceState(file);const complete=!(failing&&source==='semantic_scholar');
    const state=buildSourceState({previous,profile:'weekly',source,queryHash,adapterVersion:'integration-fixture-v1',checkedAt:now.toISOString(),proposal:{complete,itemCount:complete?1:0,committed:{watermark:failing?'2026-11-09':'2026-11-08'},failureStage:'retrieval',error:'SEMANTIC_SCHOLAR_RATE_LIMITED'}});
    return {...empty(),items:complete?[paper(source,i)]:[],failed:complete?[]:[{source,stage:'retrieval',error:'SEMANTIC_SCHOLAR_RATE_LIMITED'}],audit:[{source,complete}],stateUpdates:[{path:file,state}]};
  });
  const first=await collect(root,fetchers,{pipeDir,sourceStateRoot:stateRoot,deferCommit:true});assert.equal(first.retrievalTransaction.stateUpdates.length,6);assert.equal(new Set(paths.values()).size,6);
  for(const file of paths.values())await assert.rejects(fs.access(file),{code:'ENOENT'});
  await commitRetrievalTransaction(first.retrievalTransaction);failing=true;
  const second=await collect(root,fetchers,{pipeDir,sourceStateRoot:stateRoot});assert.equal(second.retrievalTransaction.artifact.complete,false);
  for(const [source,file] of paths){const state=await loadSourceState(file);assert.equal(state.source,source);assert.equal(state.committed.watermark,source==='semantic_scholar'?'2026-11-08':'2026-11-09');}
  assert.equal(dedupWithDiagnostics([...rows(first),...rows(second)]).items.length,6);
  const audit=JSON.parse(await fs.readFile(second.retrievalAuditPath));assert.equal(audit.candidateCounts.semanticScholar,0);assert.equal(audit.candidateCounts.pubmedPmc,1);
});

test('each source timeout, 429, 503 or malformed-response failure preserves the other five sources',async t=>{
  const root=await fixture(t);
  for(const failing of sources)for(const error of ['TIMEOUT','HTTP_429','HTTP_503','RESULTS_INVALID']){
    const calls=[];const result=await collect(root,adapters(async(source,i)=>{calls.push(source);if(source===failing)throw new Error(`${source.toUpperCase()}_${error}`);return {...empty(),items:[paper(source,i)]};}));
    assert.equal(calls.length,6);assert.equal(new Set(calls).size,6);assert.equal(rows(result).length,5);
    const failed=result[slots[sources.indexOf(failing)]];assert.equal(failed.failed.length,1);assert.equal(result.retrievalHealth.unionCandidateCount,5);
  }
});

test('mid-retrieval workflow cancellation retains completed records and marks remaining source audits incomplete',async t=>{
  const root=await fixture(t),processApi=new EventEmitter(),control=installWorkflowCancellation(processApi);t.after(()=>control.dispose());
  const result=await collect(root,adapters(async(source,i)=>{
    if(source==='pubmed_pmc')return {...empty(),items:[paper(source,i)],audit:[{source,complete:true}]};
    const signal=workflowCancellationSignal();if(!signal.aborted)await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    return {...empty(),failed:[{source,stage:'retrieval',error:'WORKFLOW_CANCELED'}],audit:[{source,complete:false}]};
  }),{pipeDir:path.join(root,'pipeline'),deferCommit:true, ...(()=>{setTimeout(()=>processApi.emit('SIGINT'),5);return {};})()});
  assert.equal(control.signal.aborted,true);assert.equal(result.db.items.length,1);assert.equal(rows(result).length,1);assert.equal(result.retrievalTransaction.artifact.complete,false);
  for(const slot of slots.slice(1))assert.equal(result[slot].audit[0].complete,false);
  assert.equal(result.retrievalTransaction.stateUpdates.length,0);
});

test('legacy config and Settings source owners retain configuration and isolate the two optional credentials',async t=>{
  const root=await fixture(t),config=new ConfigService({root,env:{}}),secrets=new SecretService({root,env:{}});
  const legacy=resolveRetrievalPlan(loadSourceSelectionConfig({sourceConfig:{research_domain:'biomedical'}}));assert.equal(legacy.pubmedEnabled,true);assert.equal(legacy.rssEnabled,true);assert.equal(legacy.semanticScholarEnabled,false);
  await config.updateMany([{id:'crossref.query',value:'agriculture'},{id:'semantic_scholar.query',value:'education'},{id:'sources.override',value:['pubmed_pmc']}]);
  const reloaded=await new ConfigService({root,env:{}}).list();assert.equal(reloaded.find(row=>row.id==='crossref.query').value,'agriculture');assert.equal(reloaded.find(row=>row.id==='semantic_scholar.query').value,'education');
  await config.update('sources.override',[]);assert.deepEqual(loadSourceSelectionConfig({root}).enabled_sources,[]);
  assert.equal(resolveRetrievalPlan(loadSourceSelectionConfig({sourceConfig:{research_domain:'biomedical',override_enabled_sources:null}})).pubmedEnabled,true);
  for(const id of ['OPENALEX_API_KEY','SEMANTIC_SCHOLAR_API_KEY'])await secrets.replace(id,`fixture-${id}`);
  await secrets.replace('SEMANTIC_SCHOLAR_API_KEY','fixture-replaced');await secrets.clear('SEMANTIC_SCHOLAR_API_KEY');
  await secrets.withCredential('OPENALEX_API_KEY',value=>assert.equal(value,'fixture-OPENALEX_API_KEY'));
  await secrets.withCredential('SEMANTIC_SCHOLAR_API_KEY',value=>assert.equal(value,''));
  const plain=await fs.readFile(path.join(root,'config/source_selection.json'),'utf8');assert.equal(plain.includes('fixture-'),false);
  const ids=(await secrets.list()).map(row=>row.id);for(const source of ['CROSSREF','EUROPE_PMC','ARXIV'])assert.equal(ids.includes(`${source}_API_KEY`),false);
});

test('four disciplines and six source records retain grading, report projection and existing Zotero payload contracts',async()=>{
  for(const query of ['education outcomes','quantum networks','agriculture soil','cancer immunotherapy'])for(const source of sources){
    const item={...paper(source,1),title:query,publication_type:'Article',pmid:source==='pubmed_pmc'?'7':'',grade:'B'};
    const classified=classifyItem(item);assert.equal(classified.rule_status,"unknown");assert.equal(classified.hard_excluded,false);
    const request=await buildCreateItemRequest({...item,...classified,_target_collections:['SOURCE_KEY','GRADE_KEY']});assert.equal(request.itemType,'journalArticle');assert.equal(request.fields.date,'2026-11');assert.deepEqual(request.collections,['SOURCE_KEY','GRADE_KEY']);assert.equal(SOURCE_COLLECTIONS[item.source_channel],'数据库检索');if(source!=='pubmed_pmc')assert.equal(SOURCE_COLLECTIONS[item.source_platform],'数据库检索');
    const display=getReviewDisplayMetadata(item);assert.equal(display.title,query);assert.ok(display.source);assert.equal(display.date,'2026-11');
  }
});

test('packaging allowlist includes all source adapters, request policies, owners, UI and defaults without including secrets',async()=>{
  // Evaluate the actual pure whitelist, without loading unrelated Electron fuse tooling.
  const policy=await fs.readFile('desktop/electron-poc/package-policy.mjs','utf8');
  const pure=policy.slice(policy.indexOf('// Only maintained'),policy.indexOf('// These packages')).replace('export function sourceAllowed','function sourceAllowed');
  const sourceAllowed=vm.runInNewContext(pure+'; sourceAllowed');
  for(const file of ['workflow/tools/stage1/retrieval_sources.mjs','workflow/tools/stage1/retrieval_step.mjs','workflow/tools/stage1/source_selection_step.mjs','workflow/tools/stage1/arxiv_source.mjs','workflow/tools/stage1/source_state.mjs','workflow/tools/lib/literature_identity.mjs','workflow/tools/lib/literature_metadata.mjs','workflow/tools/lib/openalex_request_policy.mjs','workflow/tools/lib/crossref_request_policy.mjs','workflow/tools/lib/arxiv_request_policy.mjs','workflow/tools/lib/semantic_scholar_request_policy.mjs','workflow/tools/lib/control_config_service.mjs','workflow/tools/lib/control_credentials_service.mjs','workflow/tools/web/server.mjs','workflow/tools/web/static/app.js','config/source_selection.json','config/openalex_search.json']){
    await fs.access(file);assert.equal(sourceAllowed(file),true,file);
  }
  for(const file of ['.env','config/paperecho.config.json','review_results/source_state/example.json','tests/runs/stage1g-acceptance.json'])assert.equal(sourceAllowed(file),false,file);
});
