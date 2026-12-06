import { parseServerDelayMs } from "./adaptive_concurrency.mjs";

export function responseHeader(response, name) {
  return response?.headers?.get?.(name) || "";
}

async function fetchResponse(url, { timeoutMs = 15000, headers = {}, method = "GET", body, fetchImpl = globalThis.fetch, signal, redirect = 'follow', errorFromResponse } = {}) {
  const controller = new AbortController();
  const cancel = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', cancel, { once:true });
  if (signal?.aborted) cancel();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { signal: controller.signal, redirect, headers, method, ...(body === undefined ? {} : { body }) });
    if (!response.ok && response.status !== 304) {
      const error = errorFromResponse ? await errorFromResponse(response) : new Error(`HTTP_${response.status}`);
      error.status = response.status;
      error.retryAfterMs = parseServerDelayMs(responseHeader(response, "Retry-After"));
      error.backoffMs = parseServerDelayMs(responseHeader(response, "Backoff"));
      throw error;
    }
    const responseBody = response.status === 304 ? "" : await response.text();
    return { ok: response.ok, status: response.status, headers: response.headers, text: async () => responseBody };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

export async function fetchResponseWithRetry(url, options = {}, attempts = 3) {
  let lastError;
  const retryDelayMs = options.retryDelayMs ?? (options.fetchImpl === globalThis.fetch ? 600 : 0);
  const concurrencyController = options.concurrencyController || null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const startedAt = Date.now();
    try {
      await options.beforeAttempt?.();
      const execute = () => fetchResponse(url, options);
      const response = concurrencyController && options.controllerSlotOwned !== true
        ? await concurrencyController.run(execute, { observe: false })
        : await execute();
      const backoffMs = parseServerDelayMs(responseHeader(response, "Backoff"));
      if (backoffMs > 0) concurrencyController?.recordServerDirective({ backoffMs });
      concurrencyController?.recordSuccess(Date.now() - startedAt);
      return response;
    } catch (error) {
      lastError = error;
      options.onAttemptFailure?.({ attempt, error });
      if (options.shouldRetry && !options.shouldRetry(error, attempt)) throw error;
      const retryAfterMs = Math.max(0, Number(error?.retryAfterMs || 0));
      concurrencyController?.recordFailure(error);
      const delayMs = Math.max(retryAfterMs, retryDelayMs * attempt);
      if (attempt < attempts && delayMs > 0) await (options.retrySleep ? options.retrySleep(delayMs) : new Promise((resolve) => setTimeout(resolve, delayMs)));
    }
  }
  throw lastError || new Error("UNKNOWN_FETCH_ERROR");
}

export async function fetchTextWithRetry(url, attempts = 3, timeoutMs = 15000, fetchImpl = globalThis.fetch, concurrencyController = null) {
  const response = await fetchResponseWithRetry(url, { timeoutMs, fetchImpl, concurrencyController }, attempts);
  return response.text();
}
