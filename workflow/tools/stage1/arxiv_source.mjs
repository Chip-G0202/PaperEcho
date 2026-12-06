import { projectVersion } from '../lib/project_version.mjs';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {XMLParser,XMLValidator} from 'fast-xml-parser';
import {fetchResponseWithRetry} from '../lib/retrieval_http.mjs';
import {normalizeLiteratureIdentifier} from '../lib/literature_identity.mjs';
import {normalizeDoi} from '../lib/doi_normalization.mjs';
import {normalizePublicationDate} from '../lib/literature_metadata.mjs';
import {workflowCancellationSignal} from '../lib/workflow_cancellation.mjs';
import {arxivRequestController,arxivLimit,arxivFailure,arxivMessage} from '../lib/arxiv_request_policy.mjs';
import {canonicalQueryHash,sourceStatePath,loadSourceState,sourceInitialWindowAnchor,buildSourceState} from './source_state.mjs';
import {dedupWithDiagnostics} from './dedupe_step.mjs';
import {buildSearchIntent} from './search_intent.mjs';
const VERSION='arxiv-atom-v1',ATOM='http://www.w3.org/2005/Atom',ARXIV='http://arxiv.org/schemas/atom',OS='http://a9.com/-/spec/opensearch/1.1/';
const parser=new XMLParser({ignoreAttributes:false,attributeNamePrefix:'@_',parseTagValue:false,trimValues:true,processEntities:true,htmlEntities:true});
const array=value=>value==null?[]:Array.isArray(value)?value:[value];
const plain=value=>typeof value==='string'||typeof value==='number'?String(value).replace(/\s+/g,' ').trim():value&&typeof value==='object'?plain(value['#text']):'';
function namespaces(node,parent={}) {const ns={...parent};if(node&&typeof node==='object')for(const [key,value] of Object.entries(node)){if(key==='@_xmlns')ns['']=value;else if(key.startsWith('@_xmlns:'))ns[key.slice(8)]=value;}return ns;}
function named(node,local,uri,parent) {
  const ns=namespaces(node,parent),out=[];
  if(!node||typeof node!=='object')return out;
  for(const [name,raw] of Object.entries(node)){if(name.startsWith('@_')||name.startsWith('?'))continue;const parts=name.split(':'),prefix=parts.length>1?parts[0]:'';if(parts.at(-1)!==local)continue;for(const value of array(raw)){if(namespaces(value,ns)[prefix]===uri)out.push({value,ns:namespaces(value,ns)});}}
  return out;
}
const first=(node,name,uri,ns)=>named(node,name,uri,ns)[0]?.value;
const date=value=>{const text=plain(value);return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(text)&&normalizePublicationDate(text.slice(0,10))&&Number.isFinite(Date.parse(text))?text:'';};
export function arxivIdentifier(value) {
  const raw=plain(value).replace(/^https?:\/\/(?:export\.)?arxiv\.org\/(?:abs|pdf)\//i,'').replace(/^arxiv:\s*/i,'').replace(/\.pdf$/i,'');
  const match=raw.match(/^((?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z-]+)?\/\d{7}))(?:v([1-9]\d*))?$/i);
  if(!match)return null;
  return {base:normalizeLiteratureIdentifier('arxiv',match[1]),version:match[2]?Number(match[2]):null,id:raw};
}
export function parseArxivAtom(xml) {
  xml=String(xml || '');
  if(/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)||/&(?!(?:amp|lt|gt|quot|apos);|#\d+;|#x[0-9a-fA-F]+;)[a-zA-Z_][\w.-]*;/.test(xml)||XMLValidator.validate(xml)!==true)throw new Error('ARXIV_XML_INVALID');
  for(const match of xml.matchAll(/&#(x[0-9a-fA-F]+|\d+);/g)) {
    const point=match[1].startsWith('x')?parseInt(match[1].slice(1),16):Number(match[1]);
    if(!(point===9||point===10||point===13||point>=0x20&&point<=0xD7FF||point>=0xE000&&point<=0xFFFD||point>=0x10000&&point<=0x10FFFF))throw new Error('ARXIV_XML_INVALID');
  }
  let doc;try{doc=parser.parse(xml);}catch{throw new Error('ARXIV_XML_INVALID');}
  const roots=Object.entries(doc).filter(([key])=>!key.startsWith('?')&&!key.startsWith('@_'));
  if(roots.length!==1)throw new Error('ARXIV_FEED_INVALID');
  const [root,feed]=roots[0],ns=namespaces(feed),prefix=root.includes(':')?root.split(':')[0]:'';
  if(root.split(':').at(-1)!=='feed'||ns[prefix]!==ATOM||Array.isArray(feed))throw new Error('ARXIV_FEED_INVALID');
  const count=name=>{const value=plain(first(feed,name,OS,ns));return /^\d+$/.test(value)&&Number.isSafeInteger(Number(value))?Number(value):null;};
  const items=named(feed,'entry',ATOM,ns).map(({value:entry,ns:entryNs})=>{
    const read=(name,uri=ATOM)=>first(entry,name,uri,entryNs),rawId=plain(read('id'));
    if(/\/api\/errors(?:#|\/|$)/i.test(rawId))throw new Error('ARXIV_ERROR_FEED');
    const identifier=arxivIdentifier(rawId);if(!identifier)throw new Error('ARXIV_ID_INVALID');
    const title=plain(read('title'));if(!title)throw new Error('ARXIV_ENTRY_INVALID');
    const published=date(read('published')),updated=date(read('updated')),publishedDoi=normalizeDoi(plain(read('doi',ARXIV)));
    const item={source:'arxiv',source_channel:'arxiv',source_platform:'arxiv',retrieval_sources:['arxiv'],arxiv:identifier.base,arxiv_id:identifier.base,arxiv_entry_id:rawId,arxiv_version:identifier.version,
      title,abstract:plain(read('summary')),authors:named(entry,'author',ATOM,entryNs).map(({value,ns})=>plain(first(value,'name',ATOM,ns))).filter(Boolean).join(', '),published,updated,publication_date:published.slice(0,10),publication_date_precision:published?'day':'',publication_year:published?Number(published.slice(0,4)):null,
      categories:named(entry,'category',ATOM,entryNs).map(({value})=>plain(value?.['@_term'])).filter(Boolean),primary_category:plain(read('primary_category',ARXIV)?.['@_term']),journal_ref:plain(read('journal_ref',ARXIV)),journal:'arXiv',publicationTitle:'arXiv',publication_type:'Preprint',item_type_hint:'manuscript',is_preprint:true,
      doi:'',published_doi:publishedDoi,url:`https://arxiv.org/abs/${identifier.base}`};
    item.arxiv_versions=[{id:identifier.id,version:identifier.version,published,updated,title,abstract:item.abstract,authors:item.authors,published_doi:publishedDoi,journal_ref:item.journal_ref}];
    return item;
  });
  return {items,totalResults:count('totalResults'),startIndex:count('startIndex'),itemsPerPage:count('itemsPerPage')};
}
export function compileArxivIntent(intent={}) {
  if(intent.parseErrors?.length)throw new Error('ARXIV_QUERY_UNSUPPORTED');
  const render=node=>{
    if(!node)throw new Error('ARXIV_QUERY_UNSUPPORTED');
    if(node.type==='term'){const value=plain(node.value);if(!value||/[:\[\]*?]/.test(value))throw new Error('ARXIV_QUERY_UNSUPPORTED');return `all:"${value.replace(/\\/g,'\\\\').replace(/"/g,'\\"')}"`;}
    if(node.type==='not')throw new Error('ARXIV_QUERY_UNSUPPORTED');
    const children=node.children || [];
    if(node.type==='or'){if(children.some(child=>child.type==='not'))throw new Error('ARXIV_QUERY_UNSUPPORTED');return `(${children.map(render).join(' OR ')})`;}
    if(node.type!=='and')throw new Error('ARXIV_QUERY_UNSUPPORTED');
    const positive=children.filter(child=>child.type!=='not'),negative=children.filter(child=>child.type==='not');if(!positive.length)throw new Error('ARXIV_QUERY_UNSUPPORTED');
    return `(${positive.map(render).join(' AND ')}${negative.map(child=>` ANDNOT ${render(child.child)}`).join('')})`;
  };
  return {query:render(intent.expression),warnings:[...(intent.intentWarnings || []),...(intent.publicationTypes?.length?['publication_type_filter_not_mapped_arxiv_preprints_only']:[])]};
}
export async function fetchArxiv(intent,config={}, {root='',profile='weekly',stateRoot='',rateRoot=stateRoot || (root?path.join(root,'review_results','source_state'):''),fetchImpl=globalThis.fetch,now=new Date(),signal=workflowCancellationSignal(),probeOnly=false,wait=ms=>sleep(ms,undefined,{signal}),clock=Date.now}={}) {
  const source='arxiv',items=[],failed=[],audit=[],metrics={source,requestCount:0,totalReported:0,normalized:0,errorCount:0,'429Count':0,degraded:false,zeroReason:''};
  if(config.enabled!==true)return {items,failed,config,audit,stateUpdates:[],metrics:{...metrics,zeroReason:'disabled'}};
  const checkedAt=new Date(now).toISOString(),pageSize=arxivLimit(config.per_page,25,100),budget=arxivLimit(config.request_budget,5,100),maxPages=arxivLimit(config.max_pages,6,100),maxResults=arxivLimit(config.max_results,500,10000);
  let previous=null,stateFile='',queryHash='',compiled,pages=0,submissionComplete=false,knownIdsChecked=0,updateHeadChecked=false;
  const versionObservations=[];
  try {
    compiled=compileArxivIntent(intent);
    queryHash=canonicalQueryHash({adapterVersion:VERSION,query:compiled.query});stateFile=probeOnly?'':sourceStatePath({stateRoot,profile,source,queryHash});previous=stateFile?await loadSourceState(stateFile):null;
    const lower=previous?.committed?.watermark?new Date(previous.committed.watermark).getTime()-arxivLimit(config.overlap_days,2,30)*86400000:sourceInitialWindowAnchor(previous, now)-arxivLimit(config.days_back,10,366)*86400000;
    const minute=ms=>new Date(ms).toISOString().slice(0,16).replace(/[-:T]/g,'');
    const window={from:minute(lower),to:minute(new Date(now).getTime())};if(window.from>window.to)throw new Error('ARXIV_WINDOW_INVALID');
    const controller=arxivRequestController({rateRoot,signal,wait,clock});
    const request=async(params,phase)=>{
      if(pages>=maxPages)throw new Error('ARXIV_PAGE_LIMIT');
      const url=new URL('https://export.arxiv.org/api/query');for(const [key,value] of Object.entries(params))url.searchParams.set(key,String(value));
      const response=await fetchResponseWithRetry(url,{fetchImpl,signal,redirect:'error',headers:{'User-Agent':`PaperEcho/${projectVersion}`},timeoutMs:arxivLimit(config.timeout_ms,15000,30000),concurrencyController:controller,retrySleep:wait,retryDelayMs:3000,
        beforeAttempt:()=>{if(signal?.aborted)throw new Error('ARXIV_CANCELED');if(metrics.requestCount>=budget)throw new Error('ARXIV_REQUEST_BUDGET_EXHAUSTED');metrics.requestCount++;},
        shouldRetry:error=>!signal?.aborted&&metrics.requestCount<budget&&Number(error.retryAfterMs || 0)<=10000&&(error.status===429||error.status>=500||!error.status&&!/^ARXIV_/.test(error.message)),
        onAttemptFailure:({error})=>{metrics.errorCount++;if(error.status===429)metrics['429Count']++;},errorFromResponse:async response=>{try{await response.body?.cancel?.();}catch{}return new Error(response.status===429?'ARXIV_RATE_LIMITED':response.status===503?'ARXIV_UNAVAILABLE':response.status>=500?'ARXIV_SERVER':'ARXIV_HTTP');},
      },3);
      const feed=parseArxivAtom(await response.text());pages++;if(signal?.aborted)throw new Error('ARXIV_CANCELED');
      if(items.length+feed.items.length>maxResults)throw new Error('ARXIV_RESULT_LIMIT');items.push(...feed.items);
      audit.push({source,phase,complete:true,queryHash,pagesCompleted:pages,itemCount:feed.items.length,totalReported:feed.totalResults,...(phase==='submitted'?{submittedWindow:window}:{})});return feed;
    };
    let start=0;const seen=new Set();
    while(true){
      const feed=await request({search_query:`(${compiled.query}) AND submittedDate:[${window.from} TO ${window.to}]`,sortBy:'submittedDate',sortOrder:'ascending',start,max_results:pageSize},'submitted');
      metrics.totalReported=feed.totalResults;
      if(probeOnly){submissionComplete=true;break;}
      if(feed.totalResults===null||feed.startIndex!==start)throw new Error('ARXIV_PAGING_INVALID');
      const signature=canonicalQueryHash(feed.items.map(item=>[item.arxiv,item.arxiv_version]));if(feed.items.length&&seen.has(signature))throw new Error('ARXIV_PAGE_STALLED');seen.add(signature);
      start+=feed.items.length;
      if(start>=feed.totalResults){submissionComplete=true;break;}
      if(!feed.items.length||feed.items.length<pageSize)throw new Error('ARXIV_PAGING_INCOMPLETE');
    }
    if(!probeOnly&&config.update_checks_enabled!==false){
      const known=Object.keys(previous?.committed?.knownVersions || {}).sort(),limit=arxivLimit(config.update_id_limit,10,25),offset=Number(previous?.committed?.knownCheckOffset)||0;
      const chosen=known.length?Array.from({length:Math.min(limit,known.length)},(_,index)=>known[(offset+index)%known.length]):[];
      if(chosen.length){await request({id_list:chosen.join(','),start:0,max_results:chosen.length},'known_ids');knownIdsChecked=chosen.length;}
      await request({search_query:compiled.query,sortBy:'lastUpdatedDate',sortOrder:'descending',start:0,max_results:Math.min(pageSize,25)},'updated_head');updateHeadChecked=true;
    }
  } catch(error){failed.push({source,stage:'retrieval',error:arxivFailure(error,signal)});}
  const knownVersions={...(previous?.committed?.knownVersions || {})};
  for(const item of items){const prior=previous?.committed?.knownVersions?.[item.arxiv],fingerprint=canonicalQueryHash(item.arxiv_versions[0]);const existing=knownVersions[item.arxiv];if(!existing||(item.arxiv_version || 0)>=(existing.version || 0))knownVersions[item.arxiv]={version:item.arxiv_version,updated:item.updated,fingerprint,lastSeen:checkedAt};if(prior&&((item.arxiv_version || 0)>(prior.version || 0)||fingerprint!==prior.fingerprint))versionObservations.push({arxiv:item.arxiv,previousVersion:prior.version,version:item.arxiv_version,versionUpdated:(item.arxiv_version || 0)>(prior.version || 0),metadataChanged:fingerprint!==prior.fingerprint});}
  const boundedKnown=Object.fromEntries(Object.entries(knownVersions).sort((a,b)=>String(b[1].lastSeen).localeCompare(String(a[1].lastSeen))).slice(0,1000));
  items.sort((a,b)=>(b.arxiv_version || 0)-(a.arxiv_version || 0));const normalized=dedupWithDiagnostics(items).items,complete=!failed.length&&submissionComplete;
  Object.assign(metrics,{queryCompilerDegraded:Boolean(compiled?.warnings?.length),normalized:normalized.length,errorCount:Math.max(metrics.errorCount,failed.length),degraded:!complete,zeroReason:normalized.length?'':complete?'healthy_zero':'source_failure'});
  audit.push({source,queryHash,complete,itemCount:normalized.length,submissionComplete,updateHeadChecked,knownIdsChecked,updateCoverageComplete:false,versionObservations,warnings:compiled?.warnings || [],coverage:'submitted_window_plus_bounded_known_ids_and_updated_head'});
  const stateUpdates=stateFile?[{path:stateFile,state:buildSourceState({previous,profile,source,queryHash,adapterVersion:VERSION,checkedAt,proposal:{complete,itemCount:normalized.length,...(complete?{committed:{watermark:checkedAt,knownVersions:boundedKnown,knownCheckOffset:(Number(previous?.committed?.knownCheckOffset)||0)+knownIdsChecked}}:{failureStage:'retrieval',error:failed[0]?.error})}})}]:[];
  return {items:normalized,failed,config,audit,stateUpdates,metrics};
}
export async function testArxivConnection({root,stateRoot,fetchImpl=globalThis.fetch,signal}={}) {
  const result=await fetchArxiv(buildSearchIntent({query:'electron'}),{enabled:true,per_page:1,request_budget:1,max_pages:1},{root,stateRoot,fetchImpl,signal,probeOnly:true});const code=result.failed[0]?.error || '';
  return {ok:!code,status:code || 'ARXIV_OK',message:arxivMessage(code),requestCount:result.metrics.requestCount,checkedAt:new Date().toISOString()};
}
