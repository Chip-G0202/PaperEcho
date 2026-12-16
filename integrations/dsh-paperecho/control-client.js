import http from 'node:http';
import { createPublicKey, randomBytes, verify } from 'node:crypto';

const PRODUCT = 'PaperEcho Control Center';
const ACTIONS = new Set(['availability', 'status', 'summary']);
const STATES = new Set(['idle', 'running', 'completed', 'failed', 'interrupted', 'timed_out', 'blocked', 'unknown']);
const digest = /^[a-f0-9]{64}$/;
const generationId = /^[a-f0-9]{32}$/;
const MAX_BYTES = 65536;
const failure = code => Object.assign(new Error(code), { code });
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

export function validateConfig(config = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)
    || Object.keys(config).some(key => !['endpoint', 'allowReadAccess', 'timeoutMs', 'workspace', 'publicKey'].includes(key))) throw failure('CONFIG_INVALID');
  const endpoint = config.endpoint ?? 'http://127.0.0.1:8765';
  // A literal IPv4 loopback origin only: no DNS, credentials, path, query, or fragment.
  if (typeof endpoint !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(endpoint)) throw failure('CONFIG_INVALID');
  const port = Number(endpoint.split(':').at(-1));
  if (port > 65535) throw failure('CONFIG_INVALID');
  if (config.allowReadAccess !== undefined && typeof config.allowReadAccess !== 'boolean') throw failure('CONFIG_INVALID');
  const timeoutMs = config.timeoutMs ?? 5000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 10000) throw failure('CONFIG_INVALID');
  const { workspace, publicKey } = config;
  if (workspace !== undefined && (typeof workspace !== 'string' || !digest.test(workspace))) throw failure('CONFIG_INVALID');
  let verifiedKey;
  if (publicKey !== undefined) {
    try {
      if (typeof publicKey !== 'string' || !/^[a-zA-Z0-9_-]{59}$/.test(publicKey)) throw new Error();
      verifiedKey = createPublicKey({ key: Buffer.from(publicKey, 'base64url'), type: 'spki', format: 'der' });
      if (verifiedKey.asymmetricKeyType !== 'ed25519') throw new Error();
    } catch { throw failure('CONFIG_INVALID'); }
  }
  return Object.freeze({ endpoint, port, allowReadAccess: config.allowReadAccess === true, timeoutMs, workspace, verifiedKey });
}

function readJson(config, route, signal, { cookie, coreBuild, generation } = {}) {
  const challenge = randomBytes(32).toString('hex');
  return new Promise((resolve, reject) => {
    const request = http.request(config.endpoint + route, {
      method: 'GET', agent: false, signal,
      headers: { Accept: 'application/json', 'X-PaperEcho-Read-Challenge': challenge,
        ...(coreBuild && { 'X-PaperEcho-Resource-Build': coreBuild }), ...(cookie && { Cookie: cookie }) },
    }, response => {
      if (![200, 400, 401, 403, 409, 503].includes(response.statusCode)) {
        response.destroy(); reject(failure('CONTROL_API_ERROR')); return;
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
          const text = Buffer.concat(chunks).toString('utf8');
          const cookies = response.headers['set-cookie'] || [];
          const signedGeneration = response.headers['x-paperecho-read-generation'];
          const signature = response.headers['x-paperecho-read-signature'];
          if (cookies.length > 1 || !generationId.test(signedGeneration || '')
            || typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature)) throw failure('IDENTITY_UNVERIFIED');
          const payload = JSON.stringify([challenge, route, response.statusCode, signedGeneration, cookies[0] || '', text]);
          if (!verify(null, Buffer.from(payload), config.verifiedKey, Buffer.from(signature, 'base64url'))) throw failure('IDENTITY_UNVERIFIED');
          if ((generation && generation !== signedGeneration) || response.statusCode === 409) throw failure('SERVICE_CHANGED');
          if (response.statusCode === 503) throw failure('NOT_READY');
          if ([401, 403].includes(response.statusCode)) throw failure('SESSION_REJECTED');
          if (response.statusCode !== 200) throw failure('CONTROL_API_ERROR');
          const value = JSON.parse(text);
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw failure('RESPONSE_INVALID');
          resolve({ value, cookies, signedGeneration });
        } catch (error) { reject(error.code ? error : failure('RESPONSE_INVALID')); }
      });
    });
    request.on('error', reject);request.end();
  });
}

// Calls existing PaperEcho HTTP owners only. No process, filesystem, scheduler or workflow execution.
export function createReader(config, discover) {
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
      let connection = config;
      let owner;
      if (!connection.workspace || !connection.verifiedKey) {
        if (connection.workspace || connection.verifiedKey || typeof discover !== 'function') throw failure('IDENTITY_REQUIRED');
        owner = await discover();
        if (controller.signal.aborted) throw failure('CANCELED');
        if (!owner) throw failure('IDENTITY_REQUIRED');
        connection = validateConfig({
          endpoint:owner.endpoint, workspace:owner.workspace, publicKey:owner.publicKey,
          timeoutMs:config.timeoutMs,
        });
        if (!connection.workspace || !connection.verifiedKey) throw failure('IDENTITY_REQUIRED');
      }
      const { value: ready, signedGeneration } = await readJson(connection, '/api/ready', controller.signal);
      if (ready.product !== PRODUCT || ready.protocol !== 1 || ready.bridgeProtocol !== 1) throw failure('PROTOCOL_UNSUPPORTED');
      if (ready.workspace !== connection.workspace) throw failure('WORKSPACE_MISMATCH');
      const { coreBuild, generation } = ready;
      if (owner && (owner.pid !== ready.pid || owner.generation !== generation)) throw failure('SERVICE_CHANGED');
      if (ready.ready !== true || generation !== signedGeneration || !Number.isSafeInteger(ready.pid) || ready.pid <= 0
        || ![ready.instance, coreBuild, ready.apiBuild, ready.assetBuild].every(value => typeof value === 'string' && digest.test(value))) throw failure('RESPONSE_INVALID');
      const identity = { coreBuild, generation };
      const session = await readJson(connection, '/api/session', controller.signal, identity);
      const cookie = session.cookies[0]?.split(';')[0];
      if (session.value.scope !== 'read' || !cookie
        || !new RegExp(`^paperecho_${connection.port}=[a-f0-9]{64}$`).test(cookie)) throw failure('SESSION_REJECTED');
      if (args.action === 'availability') return { available: true, protocol: 1, workspace: ready.workspace, coreBuild, apiBuild: ready.apiBuild };
      const value = (await readJson(connection, args.action === 'status' ? '/api/run' : '/api/status', controller.signal, { ...identity, cookie })).value;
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
      const allowed = ['IDENTITY_REQUIRED','SESSION_REJECTED','CONTROL_API_ERROR','RESPONSE_INVALID','RESPONSE_TOO_LARGE','PROTOCOL_UNSUPPORTED', 'IDENTITY_UNVERIFIED', 'WORKSPACE_MISMATCH', 'SERVICE_CHANGED', 'NOT_READY'];
      throw failure(allowed.includes(error.code) ? error.code : 'UNAVAILABLE');
    } finally {
      clearTimeout(timer);externalSignal?.removeEventListener('abort', cancel);active.delete(controller);
    }
  }
  return { inspect, dispose() { if (disposed) return;disposed = true;for (const controller of active) controller.abort('PLUGIN_DISABLED'); } };
}
