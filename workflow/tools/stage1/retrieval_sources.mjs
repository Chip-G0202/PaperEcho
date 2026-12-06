import { projectVersion } from '../lib/project_version.mjs';
import { semanticScholarController, semanticScholarLimit, semanticScholarFailure, semanticScholarMessage } from '../lib/semantic_scholar_request_policy.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { workflowCancellationSignal } from '../lib/workflow_cancellation.mjs';
import { crossrefController, crossrefContactValid, crossrefLimit, crossrefRate, crossrefFailure, crossrefMessage } from '../lib/crossref_request_policy.mjs';
import { createServiceConcurrencyController } from "../lib/adaptive_concurrency.mjs";
import { normalizeDoi } from "../lib/doi_normalization.mjs";
import { getLiteratureIdentityKeys, normalizeLiteratureIdentifier } from "../lib/literature_identity.mjs";
import { normalizePublicationDate, publicationTypeMetadata } from "../lib/literature_metadata.mjs";
import { dedupWithDiagnostics } from "./dedupe_step.mjs";
import { fetchResponseWithRetry } from "../lib/retrieval_http.mjs";
import {
  buildSourceState,
  canonicalQueryHash,
  loadSourceState,
  sourceStatePath,
  sourceInitialWindowAnchor,
} from "./source_state.mjs";
import {
  buildSemanticRescueText,
  buildSemanticScholarQueryPlan,
  compileCrossrefRescueQueries,
  compileSearchIntent,
} from "./search_intent.mjs";

export const SEMANTIC_SCHOLAR_ADAPTER_VERSION = "semantic-scholar-bulk-v1";
let nextCrossrefRequestAt = 0;
export const CROSSREF_DISCOVERY_ADAPTER_VERSION = "crossref-bibliographic-v1";
let nextEuropePmcRequestAt = 0;
const europePmcController = adapterController('europe_pmc', 1);
export const EUROPE_PMC_ADAPTER_VERSION = "europe-pmc-cursor-v1";

function asArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function text(value) {
  if (value != null && !['string', 'number'].includes(typeof value)) return '';
  if (typeof value === 'number' && !Number.isFinite(value)) return '';
  return String(value || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function authors(values = []) {
  return asArray(values).slice(0, 10).map((entry) => text(typeof entry === 'string' ? entry : entry?.name || [entry?.given, entry?.family].filter(Boolean).join(" "))).filter(Boolean).join(", ");
}

function median(values = []) {
  if (!values.length) return null;
  const ordered = [...values].sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
}

function latencySummary(values = []) {
  return { count: values.length, minMs: values.length ? Math.min(...values) : null, medianMs: median(values), maxMs: values.length ? Math.max(...values) : null };
}

function emptyMetrics(source, queryVariantCount = 0) {
  return {
    source,
    queryVariantCount,
    requestCount: 0,
    totalReported: 0,
    fetched: 0,
    normalized: 0,
    uniqueAfterMerge: 0,
    duplicateCount: 0,
    errorCount: 0,
    "429Count": 0,
    zeroReason: "",
    degraded: false,
    latency: latencySummary(),
  };
}

function disabledResult(source, config, reason = "disabled") {
  return { items: [], failed: [], config, audit: [], stateUpdates: [], metrics: { ...emptyMetrics(source), zeroReason: reason }, skipped_reason: reason };
}

function stateEnvelope({ stateRoot, profile, source, adapterVersion, semanticConfig, itemCount, complete, checkedAt, error = "" }) {
  const queryHash = canonicalQueryHash({ adapterVersion, ...semanticConfig });
  const path = sourceStatePath({ stateRoot, profile, source, queryHash });
  return { queryHash, path, itemCount, complete, checkedAt, error };
}

async function finishState(envelope) {
  if (!envelope.path) return [];
  const previous = await loadSourceState(envelope.path);
  const proposal = envelope.complete
    ? { complete: true, itemCount: envelope.itemCount, committed: { completedAt: envelope.checkedAt } }
    : { complete: false, itemCount: envelope.itemCount, failureStage: "paging", error: envelope.error };
  return [{
    path: envelope.path,
    state: buildSourceState({
      previous,
      profile: envelope.profile,
      source: envelope.source,
      queryHash: envelope.queryHash,
      adapterVersion: envelope.adapterVersion,
      proposal,
      checkedAt: envelope.checkedAt,
    }),
  }];
}

function uniqueItems(items = []) { return dedupWithDiagnostics(items).items; }

function dateRangeParameter(intent = {}) {
  const from = String(intent.dateRange?.from || "");
  const to = String(intent.dateRange?.to || "");
  if (from && to) return `${from}:${to}`;
  if (from) return `${from}:`;
  if (to) return `:${to}`;
  return "";
}

function adapterController(source, maximum = 2) {
  return createServiceConcurrencyController(`retrieval_${source}`, { minConcurrency: 1, initialConcurrency: maximum, maxConcurrency: maximum });
}

function failureObserver(metrics) {
  return ({ error }) => {
    metrics.errorCount += 1;
    if (Number(error?.status || 0) === 429) metrics["429Count"] += 1;
  };
}

async function fetchJson(url, { fetchImpl, headers = {}, controller, metrics, attempts = 3, timeoutMs = 20000 } = {}) {
  const started = Date.now();
  metrics.requestCount += 1;
  try {
    const response = await fetchResponseWithRetry(url, { fetchImpl, headers, timeoutMs, concurrencyController: controller, onAttemptFailure: failureObserver(metrics) }, attempts);
    return JSON.parse(await response.text());
  } finally {
    metrics._latencies.push(Date.now() - started);
  }
}

export function normalizeSemanticScholarItem(paper = {}) {
  paper ||= {};
  const external = paper.externalIds || {};
  const doi = normalizeDoi(external.DOI || external.doi || "");
  const title = text(paper.title);
  const publicationDate = normalizePublicationDate(paper.publicationDate) || normalizePublicationDate([paper.year]);
  return {
    source: "semantic_scholar",
    source_channel: "semantic_scholar",
    source_platform: "semantic_scholar",
    ...publicationTypeMetadata(paper.publicationTypes),
    title,
    abstract: text(paper.abstract),
    url: text(paper.url) || (doi ? `https://doi.org/${doi}` : ""),
    doi,
    pmid: normalizeLiteratureIdentifier('pmid', external.PubMed || external.PMID),
    pmcid: normalizeLiteratureIdentifier('pmcid', external.PubMedCentral || external.PMC).toUpperCase(),
    arxiv: normalizeLiteratureIdentifier('arxiv', external.ArXiv),
    semantic_scholar_id: text(paper.paperId),
    corpus_id: text(paper.corpusId ?? paper.CorpusId ?? external.CorpusId),
    source_record_id: text(paper.paperId),
    is_open_access: typeof paper.isOpenAccess === "boolean" ? paper.isOpenAccess : null,
    open_access_url: text(paper.openAccessPdf?.url),
    open_access_license: text(paper.openAccessPdf?.license),
    authors: authors(paper.authors),
    publication_year: Number(normalizePublicationDate([paper.year]).slice(0, 4)) || null,
    publication_date: publicationDate,
    publication_date_precision: publicationDate ? ["year","month","day"][publicationDate.split("-").length-1] : "",
    journal: text(paper.venue),
    publicationTitle: text(paper.venue),
    retrieval_sources: ["semantic_scholar"],
  };
}

export function normalizeCrossrefDiscoveryItem(work = {}) {
  work ||= {};
  const doi = normalizeDoi(work.DOI || "");
  const title = text(asArray(work.title)[0]);
  const dateParts = [work.published, work["published-online"], work["published-print"], work.issued].map(date => asArray(date?.["date-parts"])[0]).find(parts => normalizePublicationDate(parts)) || [];
  const publicationDate = normalizePublicationDate(dateParts);
  return {
    source: "crossref",
    source_channel: "crossref",
    source_platform: "crossref",
    ...publicationTypeMetadata(work.type),
    title,
    abstract: text(work.abstract),
    url: text(work.URL) || (doi ? `https://doi.org/${doi}` : ""),
    doi,
    pmid: "",
    pmcid: "",
    authors: authors(work.author),
    publication_year: Number(normalizePublicationDate([dateParts[0]]).slice(0, 4)) || null,
    publication_date: publicationDate,
    journal: text(asArray(work["container-title"])[0]),
    publicationTitle: text(asArray(work["container-title"])[0]),
    retrieval_sources: ["crossref"],
    source_record_id: doi,
    source_identifiers: { crossref_doi: text(work.DOI) },
    publication_date_precision: publicationDate ? ['year','month','day'][publicationDate.split('-').length-1] : '',
    source_dates: Object.fromEntries(['published','published-online','published-print','created','deposited','indexed'].map(key => [key, normalizePublicationDate(asArray(work[key]?.['date-parts'])[0])])),
    licenses: asArray(work.license).map(row => text(row?.URL)).filter(Boolean),
    version_relations: Object.fromEntries(Object.entries(work.relation && typeof work.relation === 'object' ? work.relation : {}).map(([key, values]) => [key, asArray(values).map(row => ({id:row?.['id-type'] === 'doi' ? normalizeDoi(row.id) : text(row?.id),type:text(row?.['id-type'])})).filter(row=>row.id)])),
  };
}

export function normalizeEuropePmcItem(record = {}) {
  record ||= {};
  const doi = normalizeDoi(record.doi || "");
  const source = text(record.source).toUpperCase();
  const id = text(record.id);
  const publicationDate = normalizePublicationDate(record.firstPublicationDate) || normalizePublicationDate([record.pubYear]);
  return {
    source: "europe_pmc",
    source_channel: "europe_pmc",
    source_platform: "europe_pmc",
    ...publicationTypeMetadata(record.pubTypeList?.pubType, /PPR|PREPRINT/i.test(source)),
    title: text(record.title),
    abstract: text(record.abstractText),
    url: doi ? `https://doi.org/${doi}` : source && id ? `https://europepmc.org/article/${encodeURIComponent(source)}/${encodeURIComponent(id)}` : "",
    doi,
    pmid: normalizeLiteratureIdentifier('pmid', record.pmid || (source === "MED" ? id : "")),
    pmcid: normalizeLiteratureIdentifier('pmcid', record.pmcid || (source === "PMC" ? id : "")).toUpperCase(),
    authors: text(record.authorString) || authors(asArray(record.authorList?.author).map(row => row?.fullName || row?.collectiveName || [row?.firstName,row?.lastName].filter(Boolean).join(" "))),
    publication_year: Number(normalizePublicationDate([record.pubYear]).slice(0, 4)) || null,
    publication_date: publicationDate,
    publication_date_precision: publicationDate ? ['year','month','day'][publicationDate.split('-').length-1] : '',
    journal: text(record.journalTitle || record.journalInfo?.journal?.title),
    publicationTitle: text(record.journalTitle || record.journalInfo?.journal?.title),
    europe_pmc_source: source,
    europe_pmc_id: id,
    europe_pmc_identifiers: source && id ? [{source,id}] : [],
    version_number: text(record.versionNumber),
    version_metadata: record.versionList || null,
    is_preprint: /PPR|PREPRINT/i.test(source) || asArray(record.pubTypeList?.pubType).some((value) => /preprint/i.test(String(value))),
    retrieval_sources: ["europe_pmc"],
  };
}

function semanticScholarRelevanceQuery(intent) {
  if(intent.parseErrors?.length || /\b(?:AND|OR|NOT)\b|[()"\[\]:*?]/.test(intent.originalQuery || ''))throw new Error('SEMANTIC_SCHOLAR_QUERY_UNSUPPORTED');
  const terms=[];const visit=node=>{if(node?.type==='term'&&!node.exact){terms.push(node.value);return;}if(node?.type==='and'){node.children.forEach(visit);return;}throw new Error('SEMANTIC_SCHOLAR_QUERY_UNSUPPORTED');};visit(intent.expression);
  return terms.join(' ').replace(/([\p{L}\p{N}])-+(?=[\p{L}\p{N}])/gu,'$1 ');
}
export async function fetchSemanticScholar(intent, config = {}, { profile='weekly',stateRoot='',fetchImpl=globalThis.fetch,now=new Date(),apiKey='',signal=workflowCancellationSignal(),probeOnly=false,wait=ms=>sleep(ms,undefined,{signal}) }={}) {
  const source='semantic_scholar',publicConfig={...config};for(const key of Object.keys(publicConfig))if(/key|token|secret|credential|authorization|headers/i.test(key))delete publicConfig[key];
  if(config.enabled!==true)return disabledResult(source,publicConfig);
  const mode=config.search_mode || 'bulk',formal=config.formal_source===true;
  const requestBudget=semanticScholarLimit(config.request_budget,4,100),pageSize=semanticScholarLimit(config.per_page,25,100),maxPages=semanticScholarLimit(config.max_pages,8,100),maxResults=semanticScholarLimit(config.max_results,1000,10000);
  const checkedAt=new Date(now).toISOString(),adapterVersion=formal?'semantic-scholar-formal-v1':SEMANTIC_SCHOLAR_ADAPTER_VERSION;
  const metrics={...emptyMetrics(source),accessMode:apiKey?'key':'anonymous'},items=[],failed=[];
  let compiled,previous=null,envelope=null,pagesCompleted=0,totalReported=0,window={...(intent?.dateRange || {})},retryAfterMs=0;
  try {
    if(!['search','bulk'].includes(mode))throw new Error('SEMANTIC_SCHOLAR_MODE_INVALID');
    compiled=mode==='bulk'?buildSemanticScholarQueryPlan(intent,{maxEncodedUrlLength:Number(config.max_encoded_url_length || 3800),maxQueryCharacters:Number(config.max_query_characters || 3500),requestBudget}):{variants:[{query:semanticScholarRelevanceQuery(intent)}],errors:[],queryDegraded:false,degradedReasons:['relevance_plain_text_not_boolean',...(/[-]/.test(intent.originalQuery || '')?['relevance_hyphen_as_space']:[])]};
    if(!compiled.variants.length||compiled.errors.length||compiled.variants.some(row=>!row.query))throw new Error('SEMANTIC_SCHOLAR_QUERY_INVALID');
    envelope=stateEnvelope({stateRoot:probeOnly?'':stateRoot,profile,source,adapterVersion,semanticConfig:{queries:compiled.variants.map(row=>row.query),mode,dateRange:intent.dateRange},checkedAt});
    previous=envelope.path?await loadSourceState(envelope.path):null;
    if(formal&&!probeOnly){
      const since=previous?.committed?.watermark?new Date(previous.committed.watermark).getTime()-semanticScholarLimit(config.overlap_days,3,30)*86400000:null;
      const fallback=new Date(sourceInitialWindowAnchor(previous, now)-semanticScholarLimit(config.days_back,10,366)*86400000).toISOString().slice(0,10);
      const lower=since!==null?new Date(since).toISOString().slice(0,10):intent.dateRange?.from || fallback;
      window={from:intent.dateRange?.from&&intent.dateRange.from>lower?intent.dateRange.from:lower,to:intent.dateRange?.to || checkedAt.slice(0,10)};
      if(window.from>window.to)throw new Error('SEMANTIC_SCHOLAR_WINDOW_INVALID');
    }
    const limiter=semanticScholarController({signal,wait});
    for(const variant of compiled.variants){
      let token='',offset=0,fetched=0,variantTotal=0;const seenTokens=new Set(),seenPages=new Set();
      while(true){
        if(pagesCompleted>=maxPages)throw new Error('SEMANTIC_SCHOLAR_PAGE_LIMIT');
        if(items.length>=maxResults)throw new Error('SEMANTIC_SCHOLAR_RESULT_LIMIT');
        const url=new URL(`https://api.semanticscholar.org/graph/v1/paper/search${mode==='bulk'?'/bulk':''}`);url.searchParams.set('query',variant.query);
        url.searchParams.set('fields',probeOnly?'paperId,title':formal?'paperId,corpusId,externalIds,url,title,abstract,venue,year,publicationDate,authors,publicationTypes,isOpenAccess,openAccessPdf':'paperId,externalIds,url,title,abstract,venue,year,publicationDate,authors,publicationTypes');
        const range=dateRangeParameter({dateRange:window});if(range&&!probeOnly)url.searchParams.set('publicationDateOrYear',range);
        if(mode==='bulk'){if(token)url.searchParams.set('token',token);}else{url.searchParams.set('offset',String(offset));url.searchParams.set('limit',String(Math.min(pageSize,maxResults-items.length,1000-offset)));}
        const response=await fetchResponseWithRetry(url,{fetchImpl,signal,redirect:'error',headers:apiKey?{'x-api-key':apiKey}:{},timeoutMs:semanticScholarLimit(config.timeout_ms,15000,30000),concurrencyController:limiter,retrySleep:wait,retryDelayMs:1000,
          beforeAttempt:()=>{if(signal?.aborted)throw new Error('SEMANTIC_SCHOLAR_CANCELED');if(metrics.requestCount>=requestBudget)throw new Error('SEMANTIC_SCHOLAR_REQUEST_BUDGET_EXCEEDED');metrics.requestCount++;},
          shouldRetry:error=>!signal?.aborted&&metrics.requestCount<requestBudget&&Number(error.retryAfterMs || 0)<=10000&&(error.status===429||error.status>=500||!error.status&&!/^SEMANTIC_SCHOLAR_/.test(error.message)),
          onAttemptFailure:({error})=>{metrics.errorCount++;retryAfterMs=Math.max(retryAfterMs,Number(error.retryAfterMs)||0);if(error.status===429)metrics['429Count']++;},
          errorFromResponse:async response=>{try{await response.body?.cancel?.();}catch{}return new Error(response.status===401?'SEMANTIC_SCHOLAR_AUTHENTICATION':response.status===403?'SEMANTIC_SCHOLAR_FORBIDDEN':response.status===429?'SEMANTIC_SCHOLAR_RATE_LIMITED':response.status>=500?'SEMANTIC_SCHOLAR_SERVER':'SEMANTIC_SCHOLAR_HTTP');},
        },3);
        let json;try{json=JSON.parse(await response.text());}catch{throw new Error('SEMANTIC_SCHOLAR_RESULTS_INVALID');}
        if(!Array.isArray(json?.data))throw new Error('SEMANTIC_SCHOLAR_RESULTS_INVALID');
        const page=json.data,signature=canonicalQueryHash(page.map(row=>text(row?.paperId)?`paper:${text(row.paperId)}`:text(row?.corpusId)?`corpus:${text(row.corpusId)}`:text(row?.externalIds?.DOI)?`doi:${text(row.externalIds.DOI)}`:`title:${text(row?.title)}`).sort());
        if(page.length&&seenPages.has(signature))throw new Error('SEMANTIC_SCHOLAR_NO_PROGRESS');seenPages.add(signature);
        const remaining=maxResults-items.length;items.push(...page.map(normalizeSemanticScholarItem).filter(item=>item.title).slice(0,remaining));pagesCompleted++;fetched+=page.length;const reported=Math.max(variantTotal,Number(json.total)||0);totalReported+=reported-variantTotal;variantTotal=reported;
        if(signal?.aborted)throw new Error('SEMANTIC_SCHOLAR_CANCELED');if(probeOnly)break;
        if(page.length>remaining)throw new Error('SEMANTIC_SCHOLAR_RESULT_LIMIT');
        if(mode==='bulk'){
          const next=json.token;
          if(!next){if(fetched<variantTotal)throw new Error('SEMANTIC_SCHOLAR_PAGINATION_TOKEN_MISSING');break;}
          if(!page.length)throw new Error('SEMANTIC_SCHOLAR_NO_PROGRESS');
          if(typeof next!=='string'||next===token||seenTokens.has(next))throw new Error('SEMANTIC_SCHOLAR_TOKEN_STALLED');seenTokens.add(token);token=next;
        }else{
          if(json.offset!==undefined&&json.offset!==offset)throw new Error('SEMANTIC_SCHOLAR_OFFSET_INVALID');
          if(json.next==null){if(fetched<variantTotal)throw new Error('SEMANTIC_SCHOLAR_PAGINATION_OFFSET_MISSING');break;}
          if(!page.length)throw new Error('SEMANTIC_SCHOLAR_NO_PROGRESS');
          if(!Number.isInteger(json.next)||json.next!==offset+page.length)throw new Error('SEMANTIC_SCHOLAR_OFFSET_INVALID');
          if(json.next>=1000)throw new Error('SEMANTIC_SCHOLAR_SEARCH_WINDOW_LIMIT');offset=json.next;
        }
      }
    }
    if(compiled.degradedReasons.includes('semantic_scholar_request_budget_truncated'))throw new Error('SEMANTIC_SCHOLAR_REQUEST_BUDGET_EXCEEDED');
  }catch(error){failed.push({source,stage:'retrieval',error:semanticScholarFailure(error,signal)});}
  const normalized=uniqueItems(items),complete=!failed.length;
  Object.assign(metrics,{totalReported,fetched:items.length,normalized:normalized.length,duplicateCount:items.length-normalized.length,errorCount:Math.max(metrics.errorCount,failed.length),degraded:!complete||Boolean(compiled?.queryDegraded),queryCompilerDegraded:Boolean(compiled?.queryDegraded),queryVariantCount:compiled?.variants?.length || 0,zeroReason:normalized.length?'':complete?'healthy_zero':'source_failure'});
  const audit=[{source,queryHash:envelope?.queryHash || '',complete,mode,accessMode:apiKey?'key':'anonymous',pagesCompleted,itemCount:normalized.length,totalReported,queryVariantCount:metrics.queryVariantCount,queryCompilerDegraded:metrics.queryCompilerDegraded,degradedReasons:compiled?.degradedReasons || [],publicationWindow:window,completeMetadataUpdateSync:false,retryAfterMs}];
  const stateUpdates=envelope?.path?[{path:envelope.path,state:buildSourceState({previous,profile,source,queryHash:envelope.queryHash,adapterVersion,checkedAt,proposal:{complete,itemCount:normalized.length,...(complete?{committed:{completedAt:checkedAt,...(formal?{watermark:window.to}:{})}}:{failureStage:'retrieval',error:failed[0]?.error})}})}]:[];
  return {items:normalized,failed,config:publicConfig,audit,stateUpdates,metrics};
}
export async function testSemanticScholarConnection({secrets,fetchImpl=globalThis.fetch,signal}={}) {
  const metadata=(await secrets.list()).find(row=>row.id==='SEMANTIC_SCHOLAR_API_KEY');
  if(!metadata||metadata.storageClass==='unknown')return {ok:false,status:'SEMANTIC_SCHOLAR_CREDENTIAL_UNAVAILABLE',message:semanticScholarMessage('SEMANTIC_SCHOLAR_CREDENTIAL_UNAVAILABLE')};
  return secrets.withCredential('SEMANTIC_SCHOLAR_API_KEY',async apiKey=>{
    const result=await fetchSemanticScholar({expression:{type:'term',value:'graphene'},dateRange:{}},{enabled:true,formal_source:true,search_mode:'search',per_page:1,max_pages:1,request_budget:1},{apiKey,fetchImpl,signal,probeOnly:true});const code=result.failed[0]?.error || '';
    return {ok:!code,status:code || 'SEMANTIC_SCHOLAR_OK',message:semanticScholarMessage(code),accessMode:apiKey?'key':'anonymous',requestCount:result.metrics.requestCount,retryAfterMs:result.audit[0]?.retryAfterMs || 0,checkedAt:new Date().toISOString()};
  });
}

export async function fetchCrossrefRescue(intent, config = {}, { profile = "weekly", stateRoot = "", fetchImpl = globalThis.fetch, now = new Date(), controller = null, signal = workflowCancellationSignal(), probeOnly = false, wait = ms => sleep(ms, undefined, {signal}) } = {}) {
  const source = 'crossref', publicConfig = {...config}; delete publicConfig.mailto;
  if (config.enabled !== true) return disabledResult(source, publicConfig);
  const formal = config.formal_source === true;
  const queries = compileCrossrefRescueQueries(intent || {}, {requestBudget:crossrefLimit(config.query_budget,3,10)});
  const metrics = {...emptyMetrics(source,queries.length), queryCompilerDegraded:true, degradedReasons:['bibliographic_relevance_not_boolean']};
  const requestBudget = crossrefLimit(config.request_budget,4,100), rows = crossrefLimit(config.per_page,50,100);
  const maxPages = crossrefLimit(config.max_pages,8,100), maxResults = crossrefLimit(config.max_results,1000,10000);
  const checkedAt = new Date(now).toISOString(), adapterVersion = formal ? 'crossref-index-v1' : CROSSREF_DISCOVERY_ADAPTER_VERSION;
  const envelope = stateEnvelope({stateRoot:probeOnly?'':stateRoot,profile,source,adapterVersion,semanticConfig:{queries,dateRange:intent?.dateRange || {},mode:formal?'index':'publication'},checkedAt});
  const previous = envelope.path ? await loadSourceState(envelope.path) : null;
  const overlap = crossrefLimit(config.overlap_days,2,30)*86400000;
  const lower = previous?.committed?.watermark ? new Date(previous.committed.watermark).getTime()-overlap : sourceInitialWindowAnchor(previous, now)-crossrefLimit(config.days_back,10,366)*86400000;
  const window = {from:new Date(lower).toISOString().slice(0,19),to:checkedAt.slice(0,19)};
  const items=[],failed=[]; let pagesCompleted=0,totalReported=0,limits={};
  try {
    if (!crossrefContactValid(config.mailto || '')) throw new Error('CROSSREF_CONTACT_INVALID');
    if (!queries.length) throw new Error('CROSSREF_QUERY_REQUIRED');
    if (window.from > window.to) throw new Error('CROSSREF_WINDOW_INVALID');
    for (const query of queries) {
      let cursor='*'; const seen=new Set();
      while (true) {
        if (pagesCompleted>=maxPages) throw new Error('CROSSREF_PAGE_LIMIT');
        const url=new URL('https://api.crossref.org/works');
        url.searchParams.set('query.bibliographic',query);url.searchParams.set('rows',String(rows));url.searchParams.set('cursor',cursor);
        const filters=[];
        if (formal) filters.push(`from-index-date:${window.from}`,`until-index-date:${window.to}`);
        if (intent.dateRange?.from) filters.push(`from-pub-date:${intent.dateRange.from}`);
        if (intent.dateRange?.to) filters.push(`until-pub-date:${intent.dateRange.to}`);
        if (filters.length) url.searchParams.set('filter',filters.join(','));
        const headers={'User-Agent':`PaperEcho/${projectVersion}`};
        if (config.mailto) headers['User-Agent'] += ` (mailto:${config.mailto})`;
        const response=await fetchResponseWithRetry(url,{
          fetchImpl:async (target,options) => {
            if (nextCrossrefRequestAt>Date.now()) { const delay=nextCrossrefRequestAt-Date.now(); if(delay>10000)throw new Error('CROSSREF_RATE_DEFERRED');await wait(delay); }
            if(signal?.aborted)throw new Error('CROSSREF_CANCELED');
            nextCrossrefRequestAt=Date.now()+(config.mailto?334:1000);
            const result=await fetchImpl(target,options);const rate=crossrefRate(result,Boolean(config.mailto));limits=rate.limits;nextCrossrefRequestAt=Date.now()+rate.gap;return result;
          },headers,signal,redirect:'error',timeoutMs:crossrefLimit(config.timeout_ms,15000,30000),concurrencyController:controller || crossrefController,
          retryDelayMs:600,retrySleep:wait,
          beforeAttempt:() => {if(signal?.aborted)throw new Error('CROSSREF_CANCELED');if(metrics.requestCount>=requestBudget)throw new Error('CROSSREF_REQUEST_BUDGET_EXHAUSTED');metrics.requestCount++;},
          shouldRetry:error => !signal?.aborted && metrics.requestCount<requestBudget && Number(error.retryAfterMs || 0)<=10000 && (error.status===429 || error.status>=500 || !error.status && !/^CROSSREF_/.test(error.message)),
          onAttemptFailure:failureObserver(metrics),
          errorFromResponse:response => new Error(response.status===403?'CROSSREF_FORBIDDEN':response.status===429?'CROSSREF_RATE_LIMITED':response.status>=500?'CROSSREF_SERVER':'CROSSREF_HTTP'),
        },3);
        const json=JSON.parse(await response.text()),message=json?.message;
        if(!Array.isArray(message?.items))throw new Error('CROSSREF_RESULTS_INVALID');
        const page=message.items; totalReported=Math.max(totalReported,Number(message['total-results'])||0);pagesCompleted++;
        const remaining=maxResults-items.length;
        items.push(...page.map(normalizeCrossrefDiscoveryItem).filter(item=>item.title).slice(0,Math.max(0,maxResults-items.length)));
        if(signal?.aborted)throw new Error('CROSSREF_CANCELED');
        if(probeOnly)break;
        if(page.length>remaining)throw new Error('CROSSREF_RESULT_LIMIT');
        if(page.length<rows)break;
        if(items.length>=maxResults)throw new Error('CROSSREF_RESULT_LIMIT');
        const next=message['next-cursor'];
        if(typeof next!=='string' || !next || next===cursor || seen.has(next))throw new Error('CROSSREF_CURSOR_STALLED');
        seen.add(cursor);cursor=next;
      }
      if(probeOnly)break;
    }
  } catch(error) {failed.push({source,stage:'paging',error:crossrefFailure(error,signal)});}
  const normalized=uniqueItems(items),complete=failed.length===0;
  Object.assign(metrics,{totalReported,fetched:items.length,normalized:normalized.length,duplicateCount:items.length-normalized.length,errorCount:Math.max(metrics.errorCount,failed.length),degraded:!complete,zeroReason:normalized.length?'':complete?'healthy_zero':'source_failure',limits});
  const queryHash=envelope.queryHash;
  const audit=[{source,queryHash,complete,pagesCompleted,itemCount:normalized.length,totalReported,queryCompilerDegraded:true,degradedReasons:metrics.degradedReasons,dateMode:formal?'index':'publication',...(formal?{indexWindow:window}:{}),publicationWindow:intent?.dateRange || {}}];
  const stateUpdates=envelope.path?[{path:envelope.path,state:buildSourceState({previous,profile,source,queryHash,adapterVersion,checkedAt,proposal:{complete,itemCount:normalized.length,...(complete?{committed:{completedAt:checkedAt,...(formal?{watermark:checkedAt}:{})}}:{failureStage:'paging',error:failed[0]?.error})}})}]:[];
  return {items:normalized,failed,config:publicConfig,audit,stateUpdates,metrics};
}

// The formal source and legacy rescue path share one adapter and normalizer.
export const fetchCrossref = fetchCrossrefRescue;
export async function testCrossrefConnection({config={},fetchImpl=globalThis.fetch,signal}={}) {
  const intent={conceptGroups:[{terms:[{value:'graphene'}]}],dateRange:{}};
  const result=await fetchCrossref(intent,{enabled:true,formal_source:true,mailto:config.mailto || '',per_page:1,request_budget:1,max_pages:1,query_budget:1},{fetchImpl,signal,probeOnly:true});
  const code=result.failed[0]?.error || '';
  return {ok:!code,status:code || 'CROSSREF_OK',message:crossrefMessage(code),accessMode:config.mailto?'polite':'public',requestCount:result.metrics.requestCount,limits:result.metrics.limits,checkedAt:new Date().toISOString()};
}

function europePmcFailure(error, signal) {
  if (signal?.aborted) return 'EUROPE_PMC_CANCELED';
  if (['AbortError','TimeoutError'].includes(error?.name)) return 'EUROPE_PMC_TIMEOUT';
  return /^EUROPE_PMC_[A-Z_]+$/.test(error?.message || '') ? error.message : 'EUROPE_PMC_NETWORK';
}
const europePmcLimit = (value, fallback, max) => Number.isInteger(Number(value)) && Number(value)>0 ? Math.min(Number(value),max) : fallback;
export async function fetchEuropePmcRescue(intent, config = {}, {profile='weekly',stateRoot='',fetchImpl=globalThis.fetch,now=new Date(),controller=null,signal=workflowCancellationSignal(),probeOnly=false,wait=ms=>sleep(ms,undefined,{signal})}={}) {
  const source='europe_pmc';
  if(config.enabled!==true)return disabledResult(source,config);
  const compiled=compileSearchIntent(intent,source),formal=config.formal_source===true;
  const metrics={...emptyMetrics(source,compiled.query?1:0),queryCompilerDegraded:compiled.queryDegraded,degradedReasons:compiled.degradedReasons};
  const checkedAt=new Date(now).toISOString(),adapterVersion=formal?'europe-pmc-update-v1':EUROPE_PMC_ADAPTER_VERSION;
  const envelope=stateEnvelope({stateRoot:probeOnly?'':stateRoot,profile,source,adapterVersion,semanticConfig:{query:compiled.query,dateRange:intent.dateRange,includePreprints:config.include_preprints===true,synonym:config.synonym===true,mode:formal?'update_or_creation':'publication'},checkedAt});
  const previous=envelope.path?await loadSourceState(envelope.path):null;
  const since=previous?.committed?.watermark ? new Date(previous.committed.watermark).getTime()-europePmcLimit(config.overlap_days,2,30)*86400000 : sourceInitialWindowAnchor(previous, now)-europePmcLimit(config.days_back,10,366)*86400000;
  const window={from:new Date(since).toISOString().slice(0,10),to:checkedAt.slice(0,10)};
  const pageSize=europePmcLimit(config.per_page,50,100),requestBudget=europePmcLimit(config.request_budget,4,100),maxPages=europePmcLimit(config.max_pages,8,100),maxResults=europePmcLimit(config.max_results,1000,10000);
  let cursor='*',pagesCompleted=0,totalReported=0,rawCount=0;const items=[],failed=[],seen=new Set();
  try {
    if(!compiled.query || compiled.errors.length)throw new Error('EUROPE_PMC_QUERY_INVALID');
    if(window.from>window.to)throw new Error('EUROPE_PMC_WINDOW_INVALID');
    let query=`(${compiled.query})`;
    if(formal)query+=` AND (UPDATE_DATE:[${window.from} TO ${window.to}] OR CREATION_DATE:[${window.from} TO ${window.to}])`;
    if(intent.dateRange?.from || intent.dateRange?.to)query+=` AND FIRST_PDATE:[${intent.dateRange.from || '0001-01-01'} TO ${intent.dateRange.to || '9999-12-31'}]`;
    if(config.include_preprints!==true)query+=' NOT SRC:PPR';
    while(true) {
      if(pagesCompleted>=maxPages)throw new Error('EUROPE_PMC_PAGE_LIMIT');
      const url=new URL('https://www.ebi.ac.uk/europepmc/webservices/rest/search');
      for(const [name,value] of Object.entries({query,format:'json',resultType:formal?'core':'lite',pageSize:String(pageSize),cursorMark:cursor,synonym:config.synonym===true?'true':'false'}))url.searchParams.set(name,value);
      const response=await fetchResponseWithRetry(url,{
        fetchImpl:async(target,options)=>{
          if(nextEuropePmcRequestAt>Date.now())await wait(nextEuropePmcRequestAt-Date.now());
          if(signal?.aborted)throw new Error('EUROPE_PMC_CANCELED');
          nextEuropePmcRequestAt=Date.now()+1000; // Conservative client pacing, not an official service quota.
          return fetchImpl(target,options);
        },signal,redirect:'error',headers:{'User-Agent':`PaperEcho/${projectVersion}`},timeoutMs:europePmcLimit(config.timeout_ms,15000,30000),concurrencyController:controller || europePmcController,retrySleep:wait,retryDelayMs:600,
        beforeAttempt:()=>{if(signal?.aborted)throw new Error('EUROPE_PMC_CANCELED');if(metrics.requestCount>=requestBudget)throw new Error('EUROPE_PMC_REQUEST_BUDGET_EXCEEDED');metrics.requestCount++;},
        shouldRetry:error=>!signal?.aborted && metrics.requestCount<requestBudget && Number(error.retryAfterMs || 0)<=10000 && ([429,503].includes(error.status) || error.status>=500 || !error.status && !/^EUROPE_PMC_/.test(error.message)),
        onAttemptFailure:failureObserver(metrics),errorFromResponse:response=>new Error(response.status===429?'EUROPE_PMC_RATE_LIMITED':response.status===503?'EUROPE_PMC_UNAVAILABLE':response.status===403?'EUROPE_PMC_FORBIDDEN':'EUROPE_PMC_HTTP'),
      },3);
      let json;try{json=JSON.parse(await response.text());}catch{throw new Error('EUROPE_PMC_RESULTS_INVALID');}
      const page=json?.resultList?.result;
      if(!Array.isArray(page))throw new Error('EUROPE_PMC_RESULTS_INVALID');
      totalReported=Math.max(totalReported,Number(json.hitCount)||0);pagesCompleted++;rawCount+=page.length;
      const remaining=maxResults-items.length;
      items.push(...page.map(normalizeEuropePmcItem).filter(item=>item.title).slice(0,Math.max(remaining,0)));
      if(signal?.aborted)throw new Error('EUROPE_PMC_CANCELED');
      if(probeOnly)break;
      if(page.length>remaining)throw new Error('EUROPE_PMC_RESULT_LIMIT');
      if(!page.length || page.length<pageSize || Number.isFinite(Number(json.hitCount)) && rawCount>=Number(json.hitCount))break;
      if(items.length>=maxResults)throw new Error('EUROPE_PMC_RESULT_LIMIT');
      const next=json.nextCursorMark;
      if(typeof next!=='string' || !next || next===cursor || seen.has(next))throw new Error('EUROPE_PMC_CURSOR_STALLED');
      seen.add(cursor);cursor=next;
    }
  } catch(error) {failed.push({source,stage:'paging',error:europePmcFailure(error,signal)});}
  const normalized=uniqueItems(items),complete=failed.length===0;
  Object.assign(metrics,{totalReported,fetched:rawCount,normalized:normalized.length,duplicateCount:Math.max(0,items.length-normalized.length),degraded:!complete,errorCount:Math.max(metrics.errorCount,failed.length),zeroReason:normalized.length?'':complete?'healthy_zero':'source_failure'});
  const queryHash=envelope.queryHash;
  const audit=[{source,queryHash,complete,pagesCompleted,itemCount:normalized.length,totalReported,resultType:formal?'core':'lite',queryCompilerDegraded:compiled.queryDegraded,degradedReasons:compiled.degradedReasons,...(formal?{incrementalWindow:window,dateMode:'UPDATE_DATE_OR_CREATION_DATE'}:{}),publicationWindow:intent.dateRange || {}}];
  const stateUpdates=envelope.path?[{path:envelope.path,state:buildSourceState({previous,profile,source,queryHash,adapterVersion,checkedAt,proposal:{complete,itemCount:normalized.length,...(complete?{committed:{completedAt:checkedAt,...(formal?{watermark:checkedAt}:{})}}:{failureStage:'paging',error:failed[0]?.error})}})}]:[];
  return {items:normalized,failed,config,audit,stateUpdates,metrics};
}
export const fetchEuropePmc = fetchEuropePmcRescue;
export async function testEuropePmcConnection({fetchImpl=globalThis.fetch,signal}={}) {
  const result=await fetchEuropePmc({expression:{type:'term',value:'graphene'},dateRange:{}},{enabled:true,formal_source:true,per_page:1,request_budget:1,max_pages:1},{fetchImpl,signal,probeOnly:true});
  const code=result.failed[0]?.error || '';
  return {ok:!code,status:code || 'EUROPE_PMC_OK',message:!code?'Europe PMC 连接成功。':({'EUROPE_PMC_RATE_LIMITED':'Europe PMC 限流（429），已按 Retry-After 有界退避。','EUROPE_PMC_UNAVAILABLE':'Europe PMC 暂不可用（503），请稍后重试。','EUROPE_PMC_TIMEOUT':'Europe PMC 请求超时。','EUROPE_PMC_CANCELED':'Europe PMC 请求已取消。'})[code] || 'Europe PMC 请求未完成，请检查网络、服务状态或请求上限。',requestCount:result.metrics.requestCount,checkedAt:new Date().toISOString()};
}

export function buildRetrievalSufficiencySummary(results = {}, mergedItems = [], { primarySources = [], compilerDegraded = false, queryOverConstrained = false } = {}) {
  const sources = Object.entries(results).map(([source, result]) => ({ source, result }));
  const contribution = Object.fromEntries(sources.map(({ source }) => [source, 0]));
  const retained = Object.fromEntries(sources.map(({ source }) => [source, 0]));
  const mergedKeys = new Set(mergedItems.map((item) => getLiteratureIdentityKeys(item)[0]).filter(Boolean));
  for (const item of mergedItems) {
    const provenance = [...new Set(asArray(item.retrieval_sources?.length ? item.retrieval_sources : item.source || item.source_platform || item.source_channel).map(String))];
    for (const source of provenance) {
      if (Object.hasOwn(retained, source)) retained[source] += 1;
    }
    if (provenance.length === 1 && Object.hasOwn(contribution, provenance[0])) contribution[provenance[0]] += 1;
  }
  const perSource = sources.map(({ source, result }) => ({ ...emptyMetrics(source), ...(result.metrics || {}), uniqueAfterMerge: retained[source] || 0 }));
  const primary = perSource.filter((entry) => primarySources.includes(entry.source));
  const healthy = perSource.filter((entry) => !entry.degraded && !/disabled|not_enabled|not_triggered|not_applicable|validation_required/.test(entry.zeroReason));
  const primaryZero = primary.some((entry) => entry.normalized === 0 && !entry.degraded);
  const rescued = primaryZero && healthy.some((entry) => entry.normalized > 0);
  const multiSourceZero = healthy.length > 1 && healthy.every((entry) => entry.normalized === 0);
  return {
    perSource,
    unionCandidateCount: mergedKeys.size,
    uniqueContributionBySource: contribution,
    primaryZeroRescued: rescued,
    multiSourceZero,
    zeroReason: multiSourceZero ? "confirmed_multi_source_zero" : rescued ? "single_source_zero_rescued" : primaryZero ? "primary_zero_unresolved" : "",
    queryOverConstrained,
    queryCompilerDegraded: compilerDegraded,
  };
}

export function openAlexSemanticRescueConfig(intent, config = {}) {
  return {
    enabled: config.semantic_rescue_enabled === true,
    query: buildSemanticRescueText(intent, { maxChars: 2000 }),
    maxResults: Math.min(50, Math.max(1, Number(config.semantic_rescue_max_results || 25))),
  };
}
