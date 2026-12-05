import { configurationContract } from '../lib/control_config_service.mjs';
import { testArxivConnection } from '../stage1/arxiv_source.mjs';
import { applicationConfigPath } from '../lib/application_config.mjs';
import { testCrossrefConnection, testEuropePmcConnection, testSemanticScholarConnection } from '../stage1/retrieval_sources.mjs';
import { testOpenAlexConnection } from '../stage1/retrieval_step.mjs';
import { testModelConnection } from '../lib/model_transport.mjs';
import http from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { createUpdateChecker, readUpdateBuild } from './update_check.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes, timingSafeEqual, createHash, sign } from 'node:crypto';
import { createControlServices } from '../lib/control_application_services.mjs';
import { loadDotEnv } from '../lib/env_file_bootstrap.mjs';
import { copyEnvironment } from '../lib/credential_registry.mjs';
import { resolveApplicationRuntimeContext, assertRuntimeDataPath, workbenchLeaseRoot } from '../lib/runtime_config.mjs';
import { assertActiveCore, inspectCoreFiles } from '../lib/active_core.mjs';
import { createEmbedOwner } from './workbench_embed.mjs';
import { createWorkbenchPairing, WORKBENCH_PAIR_ROUTE } from './workbench_pairing.mjs';
import { workbenchReadIdentity } from './read_identity.mjs';
import { readBoundedJson } from '../lib/atomic_json.mjs';
import { acquireWorkflowLease, inspectWorkflowLease, releaseRunLease } from '../recovery/operation_ledger.mjs';
import { assertRestoreWritable, restoreIdentity, inspectRestoreTransaction, restoreTransactionRoot } from '../recovery/restore_transaction_status.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const CONTROL_CENTER_HOST = '127.0.0.1';
export const CONTROL_CENTER_PORT = 8765;
export const CONTROL_CENTER_PRODUCT = 'PaperEcho Control Center';
export const CONTROL_CENTER_ROOT = path.resolve(here, '../../..');
export function controlCenterInstance(root, context = {}) {
  if (context.layout && context.layout !== 'dev') root = context.userDataRoot;
  return createHash('sha256').update(JSON.stringify([path.resolve(root), context.configPath, context.mode, context.reviewRoot, context.researchRoot, context.localRepository?.root])).digest('hex');
}
export function controlCenterWorkspace(root, context = {}) {
  return createHash('sha256').update(path.resolve(context.userDataRoot || root)).digest('hex');
}
export async function resolveControlCenterStartup({ root = CONTROL_CENTER_ROOT, env = process.env, argv = [], readOnly = false } = {}) {
  // These environment roots are selected before any command imports its services.
  if (['installed', 'portable'].includes(env.PAPERECHO_LAYOUT)) {
    env = copyEnvironment(env);
    loadDotEnv({ env });
  }
  const context = await resolveApplicationRuntimeContext({ cwd: root, env, argv, readOnly });
  return { root, env: context.layout !== 'dev' ? context.env : env, argv, context };
}
const assets = new Map([['/ai-capabilities.js', ['../lib/ai_capabilities.cjs', 'text/javascript; charset=utf-8']],['/', ['index.html', 'text/html; charset=utf-8']], ['/app.js', ['app.js', 'text/javascript; charset=utf-8']], ['/styles.css', ['styles.css', 'text/css; charset=utf-8']], ['/paperecho-mark.svg', ['paperecho-mark.svg', 'image/svg+xml']]]);
// A browser may outlive its backend. Pin assets and identity to the process
// that loaded the API so an in-place core update cannot mix two builds.
let buildSnapshot;
export const CONTROL_CENTER_BRIDGE_PROTOCOL = 1;
async function snapshotWorkbench() {
  const loaded = await inspectCoreFiles(CONTROL_CENTER_ROOT);
  const files = new Map(await Promise.all([...assets].map(async ([route, [name, type]]) => [
    route, [await fs.readFile(path.resolve(here, name.startsWith('../') ? name : 'static/' + name)), type],
  ])));
  const hash = createHash('sha256');
  for (const [route, [bytes]] of files) hash.update(route).update(':' + bytes.length + ':').update(bytes);
  const assetBuild = hash.digest('hex');
  const api = createHash('sha256');
  async function hashCode(directory) {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await hashCode(file);
      else if (entry.isFile() && /\.(mjs|cjs|py|ps1)$/.test(entry.name)) {
        const bytes = await fs.readFile(file);
        api.update(path.relative(CONTROL_CENTER_ROOT, file).split(path.sep).join('/')).update(':' + bytes.length + ':').update(bytes);
      }
    }
  }
  await hashCode(path.resolve(here, '..'));
  const packageBytes = await fs.readFile(path.join(CONTROL_CENTER_ROOT, 'package.json'));
  const current = await readUpdateBuild();
  const apiBuild = api.digest('hex');
  const coreBuild = createHash('sha256').update(apiBuild).update(assetBuild).update(packageBytes).update(current.commit || '').digest('hex');
  const identity = Object.freeze({ coreBuild, apiBuild, assetBuild, bridgeProtocol: CONTROL_CENTER_BRIDGE_PROTOCOL });
  const [app, type] = files.get('/app.js');
  files.set('/app.js', [Buffer.concat([Buffer.from(`const paperechoAssetBuild = "${coreBuild}";\n`), app]), type]);
  if ((await inspectCoreFiles(CONTROL_CENTER_ROOT)).build !== loaded.build) throw new Error('CORE_PROCESS_RESTART_REQUIRED');
  return { identity, files, current, loadedBuild:loaded.build };
}
function workbenchSnapshot() { return buildSnapshot ||= snapshotWorkbench(); }
export async function controlCenterBuild() { return (await workbenchSnapshot()).identity; }

function workbenchLeaseDirectories(dataRoot) {
  // A blocked restore already places the GUI profile in this sibling cache.
  // The recovery viewer can claim it without writing under the protected root.
  return [workbenchLeaseRoot(dataRoot), path.join(restoreTransactionRoot(dataRoot), 'gui-cache', 'workbench')];
}

async function readWorkbenchOwner(directory) {
  const lease = await readBoundedJson(directory, path.join(directory, '.workflow.lease.json'), { maxBytes: 8192 });
  if (inspectWorkflowLease(lease) !== 'running' || lease.runId !== 'http-workbench') return null;
  const match = /^workbench:(127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/.exec(lease.profile);
  if (!match || Number(match[2]) > 65535) return null;
  return { url: `http://${match[1]}:${match[2]}`, pid: lease.pid, generation: lease.ownerId };
}

export async function controlCenterOwner(root, context = {}) {
  const [normal, recovery] = workbenchLeaseDirectories(context.userDataRoot || root);
  return await readWorkbenchOwner(normal) || await readWorkbenchOwner(recovery);
}
const signedReads = new Set(['/api/ready', '/api/session', '/api/run', '/api/status']);
export const MAX_BODY_BYTES = 65536;
export function safeLink(value) {
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null; } catch { return null; }
}
const equal = (a, b) => typeof a === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
async function body(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new Error('CONTENT_TYPE_INVALID');
  if (Number(req.headers['content-length'] || 0) > MAX_BODY_BYTES) throw new Error('BODY_TOO_LARGE');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new Error('BODY_INVALID'); }
}
export async function startControlCenter({ root = CONTROL_CENTER_ROOT, host = CONTROL_CENTER_HOST, port = CONTROL_CENTER_PORT, services, env = process.env, argv = [], context, sourceFetchImpl = globalThis.fetch, updateFetchImpl = globalThis.fetch, allowShutdown = true, embedParents = [], pairOrigin } = {}) {
  if (!['127.0.0.1', '::1'].includes(host)) throw new Error('LOOPBACK_BIND_REQUIRED');
  if (!services) {
    context ||= (await resolveControlCenterStartup({ root, env, argv })).context;
    services = createControlServices({ root, env, context });
  }
  const instance = controlCenterInstance(root, context);
  const workspace = controlCenterWorkspace(root, context);
  const snapshot = await workbenchSnapshot();
  const identity = { ...snapshot.identity, product: CONTROL_CENTER_PRODUCT, protocol: 1, instance, workspace, pid: process.pid,
    generation: randomBytes(16).toString('hex') };
  let ready = false;
  let readIdentity = null;
  const { current } = snapshot;
  const { version, commit, development, license, sourceUrl } = current;
  const checkUpdates = createUpdateChecker({ current, fetchImpl: updateFetchImpl });
  const dataRoot = context?.userDataRoot || root;
  const [normalLease, recoveryLease] = workbenchLeaseDirectories(dataRoot);
  const startupIdentity = await fs.lstat(dataRoot).then(restoreIdentity, error => { if (error.code === 'ENOENT') return null; throw error; });
  const session = randomBytes(32).toString('hex');
  const readSession = randomBytes(32).toString('hex');
  const embed = createEmbedOwner(pairOrigin ? [...embedParents,pairOrigin] : embedParents);
  const pairing = pairOrigin && createWorkbenchPairing({ origin:pairOrigin,generation:identity.generation,embed });
  const token = randomBytes(32).toString('hex');
  const requests = new Set();
  let draining = false;
  const handle = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const csp = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
    res.setHeader('Content-Security-Policy', csp);
    let proofRoute;
    const challenge = req.headers['x-paperecho-read-challenge'];
    const send = (status, value, credentialReceipt = false) => {
      // Only fixed, confirmed credential outcome metadata is independent of secret fingerprints.
      const safeStatus = credentialReceipt && value?.savedToFile === true && value.currentServiceUpdated === true
        && ['replaced', 'cleared'].includes(value.status) ? value.status : null;
      const filtered = services.secrets.redact(JSON.stringify(safeStatus ? { ...value, status: undefined } : value));
      const text = safeStatus ? JSON.stringify({ ...JSON.parse(filtered), status: safeStatus }) : filtered;
      if (proofRoute && readIdentity) {
        const cookie = res.getHeader('Set-Cookie') || '';
        const payload = JSON.stringify([challenge, proofRoute, status, identity.generation, cookie, text]);
        res.setHeader('X-PaperEcho-Read-Generation', identity.generation);
        res.setHeader('X-PaperEcho-Read-Signature', sign(null, Buffer.from(payload), readIdentity.privateKey).toString('base64url'));
      }
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(text);
    };
    try {
      const actualPort = server.address().port;
      const allowedHosts = new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`, `[::1]:${actualPort}`]);
      if (!allowedHosts.has(req.headers.host)) return send(403, { error: 'HOST_REJECTED' });
      if (req.url === WORKBENCH_PAIR_ROUTE) {
        if (!pairing || !ready || draining || host !== CONTROL_CENTER_HOST
          || req.method !== 'POST' || req.headers.origin !== undefined
          || req.headers['x-paperecho-owner-bridge'] !== '1'
          || inspectRestoreTransaction(dataRoot).blocking) return send(403,{error:'WORKBENCH_PAIR_REJECTED'});
        const request = await body(req);
        if (context) await assertActiveCore(context, env, CONTROL_CENTER_ROOT, snapshot.loadedBuild);
        if (draining || inspectRestoreTransaction(dataRoot).blocking
          || (startupIdentity && restoreIdentity(await fs.lstat(dataRoot)) !== startupIdentity)) {
          return send(403,{error:'WORKBENCH_PAIR_REJECTED'});
        }
        const result = pairing.request(request);
        return send(result ? 200 : 403,result || {error:'WORKBENCH_PAIR_REJECTED'});
      }
      const scope = req.headers['x-paperecho-embed-session'];
      if (scope !== undefined || req.url.startsWith('/__dsh-workbench/')) pairing?.prune();
      const frame = embed.session(scope);
      const embedding = req.url.startsWith('/__dsh-workbench/');
      if (embedding) {
        const grant = ready && challenge === undefined && scope === undefined && req.method === 'GET' && embed.redeem(req.url.slice('/__dsh-workbench/'.length),req.headers);
        if (!grant) return send(403,{error:'WORKBENCH_EMBED_REJECTED'});
        res.setHeader('Content-Security-Policy',csp.replace("frame-ancestors 'none'",'frame-ancestors '+grant.origin));
        const [html,type]=snapshot.files.get('/');
        res.writeHead(200,{'Content-Type':type});
        return res.end(html.toString('utf8').replace('<head>','<head><meta name="paperecho-embed-session" content="'+grant.session+'">'));
      }
      if (scope !== undefined && (!frame || challenge !== undefined || !req.url.startsWith('/api/'))) return send(403,{error:'WORKBENCH_EMBED_REJECTED'});
      if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) return send(403, { error: 'CROSS_SITE_REJECTED' });
      const rawPath = req.url.split('?')[0];
      const decoded = decodeURIComponent(rawPath);
      if (decoded.includes('..') || decoded.includes('\\') || decoded.includes('\0')) return send(404, { error: 'NOT_FOUND' });
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (challenge !== undefined) {
        if (req.method !== 'GET' || !signedReads.has(decoded) || req.url !== decoded || !/^[a-f0-9]{64}$/.test(challenge)) {
          return send(400, { error: 'READ_PROOF_REQUEST_INVALID' });
        }
        if (!readIdentity) return send(503, { error: 'READ_IDENTITY_UNAVAILABLE' });
        proofRoute = decoded;
      }
      const cookieName = `paperecho_${actualPort}`;
      if (req.method === 'GET' && decoded === '/api/ready') return send(ready ? 200 : 503, { ...identity, ready });
      if (!ready) return send(503, { error: 'WORKBENCH_STARTING' });
      const resourceBuild = req.headers['x-paperecho-resource-build'];
      if (decoded.startsWith('/api/') && resourceBuild !== undefined && resourceBuild !== identity.coreBuild) {
        return send(409, { error: 'WORKBENCH_RESOURCE_CHANGED' });
      }
      if (req.method === 'GET' && decoded === '/api/session') {
        if (frame) return send(200,{token:frame.csrf});
        res.setHeader('Set-Cookie', `${cookieName}=${proofRoute ? readSession : session}; HttpOnly; SameSite=Strict; Path=/`);
        return send(200, proofRoute ? { scope: 'read' } : { token });
      }
      if (req.method === 'GET' && snapshot.files.has(decoded)) {
        const [bytes, type] = snapshot.files.get(decoded);
        res.writeHead(200, { 'Content-Type': type });
        return res.end(bytes);
      }
      if (!decoded.startsWith('/api/')) return send(404, { error: 'NOT_FOUND' });
      const cookie = String(req.headers.cookie || '').split(';').map((part) => part.trim()).find((part) => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
      if (!frame && !equal(cookie, proofRoute ? readSession : session)) return send(403, { error: 'SESSION_REQUIRED' });
      if (req.method === 'GET') {
        if (decoded === '/api/run') return send(200, await services.manualRun.status());
        if (decoded === '/api/version') return send(200, { version, commit, development, license, sourceUrl });
        if (decoded === '/api/doctor/configuration') return send(200, await services.doctor.configuration());
        if (decoded === '/api/doctor') return send(200, await services.doctor.status());
        if (decoded === '/api/setup') return send(200, await services.setup.status());
        if (decoded === '/api/schedule-status') return send(200, { ...await services.schedule.status(), registration: await services.automation?.status() || { state: 'unknown' } });
        if (decoded === '/api/status') return send(200, await services.review.status());
        if (decoded === '/api/weekly') return send(200, await services.review.weekly({
          offset: Number(url.searchParams.get('offset') || 0),
          limit: Number(url.searchParams.get('limit') || 50),
          view: url.searchParams.get('view') ?? 'weekly',
          focus: url.searchParams.get('focus'),
          orderAt: url.searchParams.get('orderAt'),
          query: url.searchParams.get('query') ?? '',
          grade: url.searchParams.get('grade') ?? 'all',
        }));
        if (decoded === '/api/feedback/zotero/batch') return send(200, await services.zoteroSync?.batchStatus() || { available:false });
        if (decoded === '/api/pending-summary') return send(200, await services.review.pendingSummary());
        if (decoded === '/api/settings/contract') return send(200, configurationContract());
        if (decoded === '/api/settings') {
          const snapshot = await services.config.listSnapshot();
          res.setHeader('ETag', `"${snapshot.revision}"`);
          return send(200, snapshot.entries);
        }
        if (decoded === '/api/credentials') return send(200, await services.secrets.list());
        if (decoded === '/api/notifications') return send(200, await services.notifications.settings());
        if (decoded === '/api/suggestions') {
          const list = await services.rules.listPending();
          return send(200, list.map((entry) => Object.fromEntries(['id', 'suggestion_id', 'target', 'change_type', 'rule_text', 'suggested_rule', 'rationale', 'evidence_titles', 'evidence_text_excerpt', 'risk_level', 'status', 'content_issue', 'revision', 'can_apply', 'decision_receipt', 'search_change', 'feedback_event_ids', 'rating_learning', 'stale_reason', 'application_boundary', 'risk'].map((key) => [key, entry[key]]))));
        }
      }
      if (req.method !== 'POST') return send(405, { error: 'METHOD_NOT_ALLOWED' });
      if (req.headers.origin !== `http://${req.headers.host}`) return send(403, { error: 'ORIGIN_REJECTED' });
      if (!equal(req.headers['x-csrf-token'], frame?.csrf || token)) return send(403, { error: 'CSRF_REQUIRED' });
        assertRestoreWritable(dataRoot);
        if (startupIdentity ? restoreIdentity(await fs.lstat(dataRoot)) !== startupIdentity : inspectRestoreTransaction(dataRoot).state !== 'ABSENT') return send(409, { error: 'WORKSPACE_CHANGED' });
      const input = await body(req);
      if (draining) return send(503, { error: 'WORKBENCH_CLOSING' });
      if (decoded === '/api/update-check') {
        if (url.search || Object.keys(input).length) return send(400, { error: 'UPDATE_CHECK_INPUT_INVALID' });
        return send(200, await checkUpdates());
      }
      if (decoded === '/api/support-bundle') {
        if (url.search || Object.keys(input).length) return send(400, { error: 'SUPPORT_INPUT_INVALID' });
        const controller = new AbortController();
        const cancel = () => { if (!res.writableFinished) controller.abort(); };
        res.once('close', cancel); req.once('aborted', cancel);
        try {
          const zip = await services.supportBundle.export({ signal: controller.signal });
          if (controller.signal.aborted || res.destroyed) return;
          res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="paperecho-support.zip"', 'Content-Length': zip.length });
          return res.end(zip);
        } finally { res.off('close', cancel); req.off('aborted', cancel); }
      }
      if (decoded === '/api/run') {
        if (Object.keys(input).length) return send(400, { error: 'RUN_INPUT_INVALID' });
        return send(202, await services.manualRun.start());
      }
      if (decoded === '/api/sources/openalex/test' || decoded === '/api/sources/crossref/test' || decoded === '/api/sources/europe-pmc/test' || decoded === '/api/sources/arxiv/test' || decoded === '/api/sources/semantic-scholar/test') {
        if (url.search || Object.keys(input).length) return send(400, { error:'SOURCE_TEST_INPUT_INVALID' });
        const controller = new AbortController();
        const cancel = () => { if (!res.writableFinished) controller.abort(); };
        res.once('close', cancel); req.once('aborted', cancel);
        try {
          let arxivStateRoot;
          if(decoded.includes('/arxiv/')) {
            const owner=await services.config?.readOwnerOrTemplate('paperecho.config.json');const configured=owner?.value?.common?.sourceState?.root;
            arxivStateRoot=env.PAPERECHO_SOURCE_STATE_ROOT || (configured?path.resolve(path.dirname(applicationConfigPath({root:services.config?.root || dataRoot,env,configPath:services.config?.configPath})),configured):path.join(dataRoot,'review_results','source_state'));
          }
          const result = decoded.includes('/semantic-scholar/') ? await testSemanticScholarConnection({secrets:services.secrets,fetchImpl:sourceFetchImpl,signal:controller.signal}) : decoded.includes('/arxiv/') ? await testArxivConnection({root:dataRoot,stateRoot:arxivStateRoot,fetchImpl:sourceFetchImpl,signal:controller.signal}) : decoded.includes('/europe-pmc/') ? await testEuropePmcConnection({fetchImpl:sourceFetchImpl,signal:controller.signal}) : decoded.includes('/crossref/') ? await testCrossrefConnection({config:(await services.config.readOwner('source_selection.json')).retrieval?.crossref || {},fetchImpl:sourceFetchImpl,signal:controller.signal}) : await testOpenAlexConnection({ secrets:services.secrets, fetchImpl:sourceFetchImpl, signal:controller.signal });
          if (!controller.signal.aborted && !res.destroyed) return send(200, result);
          return;
        } finally { res.off('close', cancel); req.off('aborted', cancel); }
      }
      if (decoded === '/api/ai/test') return send(200, await testModelConnection(input, { secrets: services.secrets }));
      if (decoded === '/api/notifications/test') return send(200, await services.notifications.test(input));
      if (decoded === '/api/shutdown') {
        if (frame) return send(403,{error:'WORKBENCH_NOT_OWNED'});
        if (!allowShutdown) return send(403, { error: 'WORKBENCH_NOT_OWNED' });
        res.once('finish', () => {
          const timer = setTimeout(() => server.closeAllConnections(), 2000); timer.unref();
          server.close(() => clearTimeout(timer)); server.closeIdleConnections?.();
        });
        return send(202, { status: 'stopping' });
      }
      if (decoded === '/api/credentials') {
        if (['replace', 'clear'].includes(input.action)) {
          const result = await services.secrets[input.action](input.id, ...(input.action === 'replace' ? [input.value] : []));
          if (!recovering && host === CONTROL_CENTER_HOST) {
      // A cache or platform permission error only disables the optional bridge.
      readIdentity = await workbenchReadIdentity(dataRoot, { create: true }).catch(() => null);
    }
    await services.automation?.reconcile();
          return send(200, result, true);
        }
        return send(400, { error: 'CREDENTIAL_ACTION_NOT_SUPPORTED' });
      }
      if (decoded === '/api/feedback/zotero/batch') {
        if (url.search || Object.keys(input).length) return send(400, { error:'ZOTERO_SYNC_INPUT_INVALID' });
        return send(200, await services.zoteroSync?.startBatch() || { available:false });
      }
      if (decoded === '/api/feedback/zotero') {
        if (!services.zoteroSync) return send(200, {});
        if (input.action === 'statuses') {
          const { runId, paperIds } = input;
          if (url.search || Object.keys(input).length !== 3 || typeof runId !== 'string'
            || !Array.isArray(paperIds) || !paperIds.length || paperIds.length > 25
            || new Set(paperIds).size !== paperIds.length
            || !paperIds.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id))) {
            return send(400, { error:'ZOTERO_SYNC_INPUT_INVALID' });
          }
          const papers = await services.review.resolvePapers(runId, paperIds);
          const statuses = await services.zoteroSync.statuses(papers);
          return send(200, { items:statuses.map((status, index) => ({ paperId:paperIds[index], ...status })) });
        }
        if (!['status', 'retry'].includes(input.action)) return send(400, { error:'ZOTERO_SYNC_ACTION_INVALID' });
        const paper = await services.review.resolvePaper(input.runId, input.paperId);
        return send(200, await services.zoteroSync.status(paper, input.action === 'retry'));
      }
      if (decoded === '/api/feedback') {
        const undo = input.undo === true;
        if (undo && !Object.hasOwn(input, 'expectedRevision')) throw new Error('RATING_REVISION_INVALID');
        if (!Object.hasOwn(input, 'expectedRevision') || (!undo && !Object.hasOwn(input, 'manualGrade')) || Object.hasOwn(input, 'value')) {
          throw new Error('RATING_VERSIONED_DECISION_REQUIRED');
        }
        const kind = undo ? 'manual_grade_undo' : 'manual_grade';
        const resolution = services.zoteroSync
          ? await services.review.resolvePaper(input.runId, input.paperId, { forRating:true })
          : { paper:await services.review.resolvePaper(input.runId, input.paperId) };
        const result = await services.feedback.submit({ kind, ...resolution, runId:input.runId, requestId:input.requestId,
          manualGrade:input.manualGrade, reason:input.reason, expectedRevision:input.expectedRevision });
        if (services.zoteroSync && result.zoteroSync?.status === 'pending') services.zoteroSync.request();
        if (!services.zoteroSync) delete result.zoteroSync;
        return send(200, result);
      }
      if (decoded === '/api/research') return send(200, await services.feedback.submit({ kind: 'research_evaluation', text: input.text, requestId: input.requestId }));
      if (decoded === '/api/decision') return send(200, await services.feedback.submit({ kind: 'rule_decision', id: input.id, decision: input.decision, revisedRule: input.revisedRule, humanApproval: input.humanApproval }));
      if (decoded === '/api/settings' || decoded === '/api/settings/preview') {
        const baseRevision = /^"([a-f0-9]{64})"$/.exec(req.headers['if-match'] || '')?.[1];
        if (!baseRevision) return send(428, { error:'SETTING_REVISION_REQUIRED' });
        const options = { baseRevision, confirmed:input.confirmed === true };
        if (decoded === '/api/settings/preview') return send(200,await services.config.previewMany(input.updates,{ baseRevision }));
        return send(200, Array.isArray(input.updates) ? await services.config.updateMany(input.updates, options) : await services.config.update(input.id, input.value, options));
      }
      return send(404, { error: 'NOT_FOUND' });
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      const diagnostic = error.code || error.message;
      const code = /^[A-Z][A-Z_]{1,80}$/.test(diagnostic || '') ? diagnostic : 'REQUEST_FAILED';
      if (['SETTING_REVISION_CONFLICT', 'CORE_WORKSPACE_BUSY'].includes(code)) return send(409, { error:code });
      if (code === 'RATING_REVISION_CONFLICT') {
        if (!services.zoteroSync && error.rating) delete error.rating.zoteroSync;
        return send(409, { error:code, rating:error.rating });
      }
      send(code === 'BODY_TOO_LARGE' ? 413 : 400, { error: code });
    }
  };
  const server = http.createServer((req, res) => {
    const request = handle(req,res);
    requests.add(request);
    void request.finally(() => requests.delete(request)).catch(() => res.destroy());
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.maxHeadersCount = 40;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const address = host === '::1' ? '[::1]' : host;
  const activePort = server.address().port;
  let lease;
  let release = Promise.resolve();
  const stopBackgroundSync = async () => {
    services.zoteroSync?.stop?.();
    while (services.zoteroSync?.active) await wait(25);
  };
  server.once('close', () => {
    pairing?.close();
    if (!lease?.acquired) return;
    const sync = stopBackgroundSync();
    release = Promise.allSettled([sync, ...requests, services.manualRun?.job]).then(() => releaseRunLease(lease))
      .catch(() => { /* Stale leases are recovered by the next owner. */ });
  });
  const close = async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await release;
  };
  let finishing;
  const finish = () => finishing ||= (async () => {
    draining = true;
    services.zoteroSync?.stop?.();
    await new Promise(resolve => server.close(resolve));
    await release;
  })();
  // The separate workspace lease arbitrates launches even on different ports.
  try {
    const recovering = inspectRestoreTransaction(dataRoot).blocking;
    const runRoot = recovering ? recoveryLease : normalLease;
    const other = recovering ? normalLease : recoveryLease;
    // Never create a restore transaction when only a damaged marker exists.
    if (recovering && !(await fs.lstat(restoreTransactionRoot(dataRoot))).isDirectory()) throw new Error('RESTORE_RECOVERY_REQUIRED');
    assertRuntimeDataPath({ layout: 'installed', userDataRoot: recovering ? restoreTransactionRoot(dataRoot) : path.resolve(dataRoot) },
      path.join(runRoot, '.workflow.lease.json'));
    lease = await acquireWorkflowLease({ runRoot, runId: 'http-workbench',
      profile: `workbench:${address}:${activePort}`, ownerId: identity.generation, ttlMs: 3000 });
    if (!lease.acquired || await readWorkbenchOwner(other)) throw new Error('WORKBENCH_ALREADY_RUNNING');
    if (context) await assertActiveCore(context, env, CONTROL_CENTER_ROOT, snapshot.loadedBuild);
    if (inspectRestoreTransaction(dataRoot).blocking !== recovering) throw new Error('RESTORE_RECOVERY_REQUIRED');
    if (!recovering && host === CONTROL_CENTER_HOST) {
      // A cache or platform permission error only disables the optional bridge.
      readIdentity = await workbenchReadIdentity(dataRoot, { create: true }).catch(() => null);
    }
    await services.automation?.reconcile();
    services.zoteroSync?.request();
    ready = true;
  } catch (error) {
    await close();
    throw error;
  }
  const url = `http://${address}:${activePort}`;
  return { server, identity, close, finish, url, ...(pairing && { invitePairing: () => pairing.invite() }), ...(embedParents.length && {
    issueEmbed(origin) {
      if (draining || !server.listening || inspectRestoreTransaction(dataRoot).blocking || host !== CONTROL_CENTER_HOST) {
        throw new Error('WORKBENCH_EMBED_UNAVAILABLE');
      }
      const grant = embed.issue(origin);
      return { url: url + grant.path, revoke: grant.revoke };
    },
  }) };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  startControlCenter({ argv: process.argv.slice(2) }).then(({ url }) => { console.log(`PaperEcho Control Center: ${url}`); }).catch(() => { console.error('CONTROL_CENTER_START_FAILED'); process.exitCode = 1; });
}
