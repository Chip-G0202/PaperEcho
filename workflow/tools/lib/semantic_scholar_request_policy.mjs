// All Semantic Scholar endpoints/callers in this process share one serial slot.
import {createServiceConcurrencyController} from './adaptive_concurrency.mjs';
const queue=createServiceConcurrencyController('retrieval_semantic_scholar',{minConcurrency:1,initialConcurrency:1,maxConcurrency:1});
let nextAllowedAt=0,cooldownUntil=0,queued=0;
export function semanticScholarController({signal,wait}) {
  return {
    run:fn=>{
      if(signal?.aborted)return Promise.reject(new Error('SEMANTIC_SCHOLAR_CANCELED'));
      if(queued>=4)return Promise.reject(new Error('SEMANTIC_SCHOLAR_BUSY'));
      queued++;
      const task=queue.run(async()=>{
        if(signal?.aborted)throw new Error('SEMANTIC_SCHOLAR_CANCELED');
        const delay=Math.max(nextAllowedAt,cooldownUntil)-Date.now();
        if(delay>10000)throw new Error('SEMANTIC_SCHOLAR_COOLDOWN');
        if(delay>0)await wait(delay);
        if(signal?.aborted)throw new Error('SEMANTIC_SCHOLAR_CANCELED');
        let failure;try{return await fn();}catch(error){failure=error;throw error;}
        finally{nextAllowedAt=Date.now()+1000;cooldownUntil=Math.max(cooldownUntil,Date.now()+Math.max(0,Number(failure?.retryAfterMs)||0));}
      },{observe:false}).finally(()=>{queued--;});
      if(!signal)return task;
      return new Promise((resolve,reject)=>{const cancel=()=>reject(new Error('SEMANTIC_SCHOLAR_CANCELED'));signal.addEventListener('abort',cancel,{once:true});if(signal.aborted)cancel();task.then(resolve,reject).finally(()=>signal.removeEventListener('abort',cancel));});
    },recordSuccess(){},recordFailure(){},recordServerDirective(){},
  };
}
const safe=new Set(['SEMANTIC_SCHOLAR_AUTHENTICATION','SEMANTIC_SCHOLAR_FORBIDDEN','SEMANTIC_SCHOLAR_RATE_LIMITED','SEMANTIC_SCHOLAR_SERVER','SEMANTIC_SCHOLAR_HTTP','SEMANTIC_SCHOLAR_CANCELED','SEMANTIC_SCHOLAR_BUSY','SEMANTIC_SCHOLAR_COOLDOWN','SEMANTIC_SCHOLAR_QUERY_UNSUPPORTED','SEMANTIC_SCHOLAR_QUERY_INVALID','SEMANTIC_SCHOLAR_MODE_INVALID','SEMANTIC_SCHOLAR_WINDOW_INVALID','SEMANTIC_SCHOLAR_PAGE_LIMIT','SEMANTIC_SCHOLAR_RESULT_LIMIT','SEMANTIC_SCHOLAR_RESULTS_INVALID','SEMANTIC_SCHOLAR_NO_PROGRESS','SEMANTIC_SCHOLAR_TOKEN_STALLED','SEMANTIC_SCHOLAR_PAGINATION_TOKEN_MISSING','SEMANTIC_SCHOLAR_OFFSET_INVALID','SEMANTIC_SCHOLAR_PAGINATION_OFFSET_MISSING','SEMANTIC_SCHOLAR_SEARCH_WINDOW_LIMIT','SEMANTIC_SCHOLAR_REQUEST_BUDGET_EXCEEDED']);
export function semanticScholarFailure(error,signal){if(signal?.aborted)return 'SEMANTIC_SCHOLAR_CANCELED';if(['AbortError','TimeoutError'].includes(error?.name))return 'SEMANTIC_SCHOLAR_TIMEOUT';return safe.has(error?.message)?error.message:'SEMANTIC_SCHOLAR_NETWORK';}
export const semanticScholarLimit=(value,fallback,max)=>Number.isInteger(Number(value))&&Number(value)>0?Math.min(Number(value),max):fallback;
export function semanticScholarMessage(code){return ({SEMANTIC_SCHOLAR_AUTHENTICATION:'Semantic Scholar 认证失败（401），请检查或更换 Key。',SEMANTIC_SCHOLAR_FORBIDDEN:'Semantic Scholar 拒绝访问（403），请检查 Key 权限或服务限制。',SEMANTIC_SCHOLAR_RATE_LIMITED:'Semantic Scholar 限流（429），已按 Retry-After 有界退避。',SEMANTIC_SCHOLAR_COOLDOWN:'Semantic Scholar 仍处于服务端冷却期，请稍后重试。',SEMANTIC_SCHOLAR_TIMEOUT:'Semantic Scholar 请求超时。',SEMANTIC_SCHOLAR_CREDENTIAL_UNAVAILABLE:'无法安全读取 Semantic Scholar 凭据状态，请检查现有凭据入口。',SEMANTIC_SCHOLAR_QUERY_UNSUPPORTED:'相关性 search 不支持布尔/字段/短语语法，请改用 bulk 或普通检索词。'})[code] || (code?'Semantic Scholar 请求未完整完成，请检查查询、网络、分页及请求上限。':'Semantic Scholar 连接成功。');}
