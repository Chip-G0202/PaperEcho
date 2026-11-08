// OpenAlex-specific policy; transport and retry execution remain with retrieval_step.
export function openAlexLimit(value, fallback, maximum) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? Math.min(number, maximum) : fallback;
}
export function openAlexError(code) {
  const error = new Error(`OPENALEX_${code.toUpperCase()}`);
  error.code = error.message;
  return error;
}

export async function openAlexResponseError(response) {
  let detail = '';
  try { detail = (await response.text()).slice(0, 8192).toLowerCase(); } catch {}
  const status = response.status;
  const code = /key_not_activated|key not activated/.test(detail) ? 'key_not_activated'
    : /plan upgrade|required.*plan|member\+|sync filter/.test(detail) ? 'plan_required'
    : status === 401 ? 'key_invalid'
    : status === 403 ? 'permission_denied'
    : status === 429 && /daily|budget|credit|balance|quota/.test(detail) ? 'budget_exhausted'
    : status === 429 ? 'rate_limited'
    : status >= 500 ? 'server_error' : 'request_rejected';
  return openAlexError(code); // Never propagate provider text, URLs or headers.
}

export function openAlexStatus(error, signal) {
  if (signal?.aborted) return 'OPENALEX_CANCELED';
  if (error instanceof SyntaxError) return 'OPENALEX_RESULTS_INVALID';
  if (/^(TimeoutError|AbortError)$/.test(error?.name || '')) return 'OPENALEX_TIMEOUT';
  return /^OPENALEX_[A-Z_]+$/.test(error?.code || error?.message || '') ? error.code || error.message : 'OPENALEX_NETWORK_ERROR';
}

export function openAlexMessage(status) {
  return ({ OPENALEX_KEY_INVALID:'API Key 无效或已撤销，请更换后重试。', OPENALEX_KEY_NOT_ACTIVATED:'请先验证 OpenAlex 账户邮箱以激活 Key。',
    OPENALEX_PERMISSION_DENIED:'当前 Key 无权访问该资源。', OPENALEX_PLAN_REQUIRED:'此操作需要付费同步权限；免费来源不使用该功能。',
    OPENALEX_BUDGET_EXHAUSTED:'OpenAlex 使用预算已耗尽，请等待官方重置。', OPENALEX_RATE_LIMITED:'OpenAlex 请求过于频繁，请按 Retry-After 稍后重试。',
    OPENALEX_KEY_REQUIRED_FOR_CURSOR:'匿名结果仅含第一页；请配置有效的免费 Key 以继续分页。', OPENALEX_REQUEST_BUDGET_EXCEEDED:'已达到本次请求上限，结果不完整，成功水位未推进。',
    OPENALEX_RESULT_LIMIT_REACHED:'已达到本次结果上限，成功水位未推进。', OPENALEX_CANCELED:'请求已取消。', OPENALEX_TIMEOUT:'OpenAlex 请求超时，请稍后重试。',
    OPENALEX_PAGE_LIMIT_REACHED:'已达到分页上限，结果不完整，成功水位未推进。', OPENALEX_RESULTS_INVALID:'返回数据格式异常，成功水位未推进。',
    OPENALEX_CREDENTIAL_UNAVAILABLE:'本地凭据无法安全读取，请检查凭据设置。' })[status] || 'OpenAlex 请求未完成，请检查网络、查询条件或来源状态。';
}

export function openAlexQuota(headers) {
  const result = {};
  for (const [name, header] of Object.entries({limit:'X-RateLimit-Limit', remaining:'X-RateLimit-Remaining', creditsUsed:'X-RateLimit-Credits-Used', reset:'X-RateLimit-Reset'})) {
    const raw = headers?.get?.(header);
    if (raw != null && raw !== '' && Number.isFinite(Number(raw)) && Number(raw) >= 0) result[name] = Number(raw);
  }
  return result;
}
