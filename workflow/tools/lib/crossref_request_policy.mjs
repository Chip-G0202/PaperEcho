// Crossref free list requests: serial execution; live headers may lower the rate.
import { createServiceConcurrencyController } from './adaptive_concurrency.mjs';
export const crossrefController = createServiceConcurrencyController('retrieval_crossref', {minConcurrency:1,initialConcurrency:1,maxConcurrency:1});
export const crossrefContactValid = value => value === '' || typeof value === 'string' && value.length <= 254 && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value);
export const crossrefLimit = (value, fallback, max) => Number.isInteger(Number(value)) && Number(value)>0 ? Math.min(Number(value),max) : fallback;
export function crossrefRate(response, polite) {
  const get = name => response.headers?.get?.(name) || '';
  const limit=Number(get('x-rate-limit-limit')), interval=String(get('x-rate-limit-interval')).match(/^(\d+(?:\.\d+)?)s$/);
  const gap = limit>0 && interval ? Math.ceil(Number(interval[1])*1000/limit) : polite ? 334 : 1000;
  const type=String(get('x-rate-limit-type'));
  return {gap:Math.max(polite?334:1000,gap),limits:{rateLimit:Number.isFinite(limit)&&limit>0?limit:null,intervalSeconds:interval?Number(interval[1]):null,concurrencyLimit:Number(get('x-concurrency-limit'))||null,requestType:/^[a-z_-]{1,32}$/i.test(type)?type:''}};
}
export function crossrefFailure(error, signal) {
  if (signal?.aborted) return 'CROSSREF_CANCELED';
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return 'CROSSREF_TIMEOUT';
  if (/^CROSSREF_[A-Z_]+$/.test(error?.message || '')) return error.message;
  return 'CROSSREF_NETWORK';
}
export function crossrefMessage(code) {
  return ({CROSSREF_FORBIDDEN:'Crossref 限制了访问（403），请稍后检查或联系官方支持。',CROSSREF_RATE_LIMITED:'Crossref 限流（429），已按响应头有界退避。',CROSSREF_CONTACT_INVALID:'联系邮箱格式无效；清除后可使用 Public 模式。',CROSSREF_TIMEOUT:'Crossref 请求超时。',CROSSREF_CANCELED:'Crossref 请求已取消。'})[code] || (code ? 'Crossref 请求未完整完成，请检查网络、分页或请求上限。' : 'Crossref 连接成功。');
}
