import http from 'node:http';

const PRODUCT = 'PaperEcho Control Center';
const ACTIONS = new Set(['availability', 'status', 'summary']);
const STATES = new Set(['idle', 'running', 'completed', 'failed', 'interrupted', 'timed_out', 'blocked', 'unknown']);
const MAX_BYTES = 65536;
const failure = code => Object.assign(new Error(code), { code });
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

export function validateConfig(config = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)
    || Object.keys(config).some(key => !['endpoint', 'allowReadAccess', 'timeoutMs'].includes(key))) throw failure('CONFIG_INVALID');
  const endpoint = config.endpoint ?? 'http://127.0.0.1:8765';
  // A literal IPv4 loopback origin only: no DNS, credentials, path, query, or fragment.
  if (typeof endpoint !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(endpoint)) throw failure('CONFIG_INVALID');
  const port = Number(endpoint.split(':').at(-1));
  if (port > 65535) throw failure('CONFIG_INVALID');
  if (config.allowReadAccess !== undefined && typeof config.allowReadAccess !== 'boolean') throw failure('CONFIG_INVALID');
  const timeoutMs = config.timeoutMs ?? 5000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 10000) throw failure('CONFIG_INVALID');
  return Object.freeze({ endpoint, port, allowReadAccess: config.allowReadAccess === true, timeoutMs });
}

function readJson(config, route, signal, cookie = '') {
  return new Promise((resolve, reject) => {
    const request = http.request(config.endpoint + route, {
      method: 'GET', agent: false, signal,
      headers: { Accept: 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    }, response => {
      if (response.statusCode !== 200) {
        response.destroy();reject(failure([401, 403].includes(response.statusCode) ? 'SESSION_REJECTED' : 'CONTROL_API_ERROR'));return;
      }
      if (!/^application\/json\b/i.test(response.headers['content-type'] || '')) {
        response.destroy();reject(failure('RESPONSE_INVALID'));return;
      }
      const chunks = [];let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > MAX_BYTES) { reject(failure('RESPONSE_TOO_LARGE'));response.destroy();request.destroy(); }
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw failure('RESPONSE_INVALID');
          resolve({ value, cookies: response.headers['set-cookie'] || [] });
        } catch { reject(failure('RESPONSE_INVALID')); }
      });
    });
    request.on('error', reject);request.end();
  });
}

// Calls existing PaperEcho HTTP owners only. No process, filesystem, scheduler or workflow execution.
export function createReader(config) {
  let disposed = false;
  const active = new Set();
  async function inspect(args, externalSignal) {
    if (!args || typeof args !== 'object' || Array.isArray(args)
      || Object.keys(args).length !== 1 || !ACTIONS.has(args.action)) throw failure('ARGUMENT_INVALID');
    if (disposed) throw failure('PLUGIN_DISABLED');
    if (!config.allowReadAccess) throw failure('READ_ACCESS_REQUIRED');
    if (externalSignal?.aborted) throw failure('CANCELED');
    if (active.size >= 4) throw failure('BUSY');
    const controller = new AbortController();active.add(controller);
    const cancel = () => controller.abort('CANCELED');
    externalSignal?.addEventListener('abort', cancel, { once: true });
    if (externalSignal?.aborted) cancel();
    const timer = setTimeout(() => controller.abort('TIMEOUT'), config.timeoutMs);
    try {
      const ready = (await readJson(config, '/api/ready', controller.signal)).value;
      if (ready.product !== PRODUCT || ready.protocol !== 1 || ready.ready !== true) throw failure('PROTOCOL_UNSUPPORTED');
      if (args.action === 'availability') return { available: true, protocol: 1 };
      const session = await readJson(config, '/api/session', controller.signal);
      const prefix = `paperecho_${config.port}=`;
      const cookie = session.cookies.map(value => value.split(';')[0]).find(value => value.startsWith(prefix));
      if (!cookie || !new RegExp(`^paperecho_${config.port}=[a-f0-9]{64}$`).test(cookie)) throw failure('SESSION_REJECTED');
      const value = (await readJson(config, args.action === 'status' ? '/api/run' : '/api/status', controller.signal, cookie)).value;
      if (args.action === 'status') return {
        state: STATES.has(value.status) ? value.status : 'unknown',
        hasRun: typeof value.runId === 'string' && value.runId.length > 0,
      };
      const totals = {};
      for (const key of ['retrieved', 'created', 'updated', 'deduped', 'feedback', 'translated']) totals[key] = count(value.counts?.[key]);
      return { counts: totals, grades: Object.fromEntries(['A','B','C','D'].map(grade => [grade, count(value.counts?.grades?.[grade])])) };
    } catch (error) {
      if (controller.signal.aborted) throw failure(controller.signal.reason === 'TIMEOUT' ? 'TIMEOUT' : disposed ? 'PLUGIN_DISABLED' : 'CANCELED');
      // Never forward transport errors, server bodies, session data, paths or environment values.
      const allowed = ['SESSION_REJECTED','CONTROL_API_ERROR','RESPONSE_INVALID','RESPONSE_TOO_LARGE','PROTOCOL_UNSUPPORTED'];
      throw failure(allowed.includes(error.code) ? error.code : 'UNAVAILABLE');
    } finally {
      clearTimeout(timer);externalSignal?.removeEventListener('abort', cancel);active.delete(controller);
    }
  }
  return { inspect, dispose() { if (disposed) return;disposed = true;for (const controller of active) controller.abort('PLUGIN_DISABLED'); } };
}
