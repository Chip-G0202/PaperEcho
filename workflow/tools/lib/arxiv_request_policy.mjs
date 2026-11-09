import fs from 'node:fs/promises';
import path from 'node:path';
import {createServiceConcurrencyController} from './adaptive_concurrency.mjs';
import {withAtomicJsonLock,writeAtomicJson} from './atomic_json.mjs';
const queue=createServiceConcurrencyController('retrieval_arxiv',{minConcurrency:1,initialConcurrency:1,maxConcurrency:1});
let queued=0;
const canceled=signal=>{if(signal?.aborted)throw new Error('ARXIV_CANCELED');};
export function arxivRequestController({rateRoot,signal,wait,clock=Date.now}) {
  if(!rateRoot)throw new Error('ARXIV_REQUEST_OWNER_REQUIRED');
  const file=path.join(rateRoot,'request-control','arxiv.json');
  const deadOwner=async lock=>{
    try{const owner=JSON.parse(await fs.readFile(lock,'utf8'));if(!Number.isInteger(owner.pid)||owner.pid<1)return false;try{process.kill(owner.pid,0);return false;}catch(error){return error.code==='ESRCH';}}catch{return false;}
  };
  const submit=fn=>queue.run(()=>withAtomicJsonLock(file,async()=>{
      canceled(signal);let previous={};try{previous=JSON.parse(await fs.readFile(file,'utf8'));}catch(error){if(error.code!=='ENOENT')throw new Error('ARXIV_RATE_STATE_INVALID');}
      const remaining=Math.max(Number(previous.nextAllowedAt)||0,Number(previous.cooldownUntil)||0)-clock();
      if(remaining>10000)throw new Error('ARXIV_COOLDOWN');
      if(remaining>0)await wait(remaining);canceled(signal);
      await writeAtomicJson(file,{nextAllowedAt:clock()+33000,cooldownUntil:Number(previous.cooldownUntil)||0});
      let failure;
      try{return await fn();}catch(error){failure=error;throw error;}
      finally{const finished=clock();await writeAtomicJson(file,{nextAllowedAt:finished+3000,cooldownUntil:finished+Math.max(0,Number(failure?.retryAfterMs)||0)});}
    },{timeoutMs:5000,staleMs:120000,canBreakStaleLock:deadOwner}),{observe:false});
  return {
    run:fn=>{
      if(signal?.aborted)return Promise.reject(new Error('ARXIV_CANCELED'));
      if(queued>=4)return Promise.reject(new Error('ARXIV_REQUEST_BUSY'));
      queued++;
      const owned=submit(fn).finally(()=>{queued--;});
      if(!signal)return owned;
      return new Promise((resolve,reject)=>{
        const cancel=()=>reject(new Error('ARXIV_CANCELED'));
        signal.addEventListener('abort',cancel,{once:true});if(signal.aborted)cancel();
        owned.then(resolve,reject).finally(()=>signal.removeEventListener('abort',cancel));
      });
    },
    recordSuccess(){},recordFailure(){},recordServerDirective(){},
  };
}
export const arxivLimit=(value,fallback,max)=>Number.isInteger(Number(value))&&Number(value)>0?Math.min(Number(value),max):fallback;
export function arxivFailure(error,signal) {
  if(signal?.aborted)return 'ARXIV_CANCELED';
  if(['AbortError','TimeoutError'].includes(error?.name))return 'ARXIV_TIMEOUT';
  if(String(error?.message).startsWith('ATOMIC_JSON_LOCK_TIMEOUT:'))return 'ARXIV_REQUEST_BUSY';
  return /^ARXIV_[A-Z_]+$/.test(error?.message || '')?error.message:'ARXIV_NETWORK';
}
export function arxivMessage(code) {
  return ({ARXIV_RATE_LIMITED:'arXiv 限流（429），已按至少三秒间隔及 Retry-After 有界退避。',ARXIV_UNAVAILABLE:'arXiv 暂不可用（503），请稍后重试。',ARXIV_TIMEOUT:'arXiv 请求超时。',ARXIV_CANCELED:'arXiv 请求已取消。',ARXIV_COOLDOWN:'arXiv 仍处于服务端冷却期，请稍后重试。',ARXIV_REQUEST_BUSY:'arXiv 请求队列繁忙，请稍后重试。',ARXIV_QUERY_UNSUPPORTED:'arXiv 无法等价映射此字段/通配符或否定表达式，请使用普通研究词和 AND/OR/NOT 分组。'})[code] || (code?'arXiv 检索未完整完成，请检查查询、网络或任务上限。':'arXiv 连接成功。');
}
