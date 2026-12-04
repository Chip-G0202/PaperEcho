import fs from 'node:fs/promises';
import path from 'node:path';
import { canonicalFeedbackPath, currentPaperFeedback, feedbackIdentity, publicZoteroSync, readCanonicalFeedback } from './control_feedback_service.mjs';
import { withAtomicJsonLock, writeAtomicJson } from './atomic_json.mjs';
import { ZoteroCliBackend } from './zotero_cli_backend.mjs';
import { ZoteroWebApiBackend, ZOTERO_WEB_API_BASE } from './zotero_web_api_backend.mjs';
import { planRatingCollections, ratingBinding, sharesZoteroIdentity, verifyRatingSubject, zoteroKey } from './zotero_rating_binding.mjs';

const runnable = new Set(['pending', 'syncing']);
const terminal = (status, reason) => ({ status, ...(reason && { reason }) });

export function withZoteroRatingMutation(reviewRoot, work, timeoutMs = 0) {
  return withAtomicJsonLock(path.join(reviewRoot, '.zotero-rating-mutation'), work, {
    timeoutMs, staleMs:3000,
    async canBreakStaleLock(file) {
      try {
        const { pid } = JSON.parse(await fs.readFile(file, 'utf8'));
        if (!Number.isSafeInteger(pid) || pid <= 1) return false;
        process.kill(pid, 0);
      } catch (error) { return error.code === 'ESRCH'; }
      return false;
    },
  });
}

export function ratingSyncStatus(entry) {
  const intent = entry?.zotero_sync;
  return publicZoteroSync(intent);
}

export async function protectsDirectRating(reviewRoot, action) {
  const entries = currentPaperFeedback(await readCanonicalFeedback(reviewRoot));
  const keys = [
    action.doi && `doi:${String(action.doi).trim().toLowerCase()}`,
    action.pmid && `pmid:${action.pmid}`,
    action.pmcid && `pmcid:${String(action.pmcid).toLowerCase()}`,
    ...(action.identity_keys || []),
  ].filter(Boolean);
  return entries.some(entry => entry.directRating && (entry.identity === action.canonical_identity
    || action.itemKey && entry.zotero_sync?.binding?.itemKey === action.itemKey
    || sharesZoteroIdentity(entry.keys, keys)));
}

export async function recoverRatingBindings(reviewRoot, summary) {
  const file = canonicalFeedbackPath(reviewRoot);
  return withAtomicJsonLock(file, async () => {
    const state = await readCanonicalFeedback(reviewRoot);
    let changed = false;
    for (const entry of currentPaperFeedback(state)) {
      const intent = entry.zotero_sync;
      if (intent?.reason !== 'not_written' || !['A','B','C','D'].includes(intent.grade)) continue;
      const identities = new Map(entry.keys.map(key => {
        const separator = key.indexOf(':');
        return [key.slice(0, separator), key.slice(separator + 1)];
      }));
      const binding = ratingBinding(summary, Object.fromEntries(identities), summary.rating_sync_library.backend);
      if (!binding) continue;
      state.history[entry.decisionRevision - 1].zotero_sync = { status:'pending', grade:intent.grade, binding };
      changed = true;
    }
    if (changed) await writeAtomicJson(file, state);
  });
}

export class ZoteroRatingSync {
  constructor({ reviewRoot, backendFactory, backend, libraryId, recoveryBlocked, authorize, defer = (fn, ms) => setTimeout(fn, ms).unref() }) {
    Object.assign(this, { reviewRoot, backendFactory, backend, libraryId, recoveryBlocked, authorize, defer });
  }

  async current() { return currentPaperFeedback(await readCanonicalFeedback(this.reviewRoot)); }

  async findMany(papers) {
    const paperKeys = papers.map(feedbackIdentity);
    const byKey = new Map(paperKeys.flat().map(key => [key, []]));
    for (const entry of await this.current()) {
      for (const key of entry.keys) byKey.get(key)?.push(entry);
    }
    return paperKeys.map(keys => {
      const matches = new Set(keys.flatMap(key => byKey.get(key)));
      return matches.size === 1 ? matches.values().next().value : null;
    });
  }

  async statuses(papers) {
    return (await this.findMany(papers)).map(entry => ({
      zoteroSync:ratingSyncStatus(entry), decisionRevision:entry?.decisionRevision ?? null,
    }));
  }

  async update(entry, result) {
    const file = canonicalFeedbackPath(this.reviewRoot);
    return withAtomicJsonLock(file, async () => {
      const state = await readCanonicalFeedback(this.reviewRoot);
      const latest = currentPaperFeedback(state).find(current => current.identity === entry.identity);
      if (latest?.decisionRevision !== entry.decisionRevision || !latest.zotero_sync) return false;
      const event = state.history[entry.decisionRevision - 1];
      event.zotero_sync = { ...event.zotero_sync, ...result, reason:result.reason ?? null };
      await writeAtomicJson(file, state);
      return true;
    });
  }

  async status(paper, retry = false) {
    const [entry] = await this.findMany([paper]);
    const intent = entry?.zotero_sync;
    if (retry && intent?.binding && ['A','B','C','D'].includes(intent.grade)) {
      if (await this.recoveryBlocked?.()) return { zoteroSync:{status:'blocked',reason:'historical_recovery'}, decisionRevision:entry.decisionRevision };
      if (intent.status !== 'syncing') await this.update(entry, { status:'pending' });
      this.request();
      return { zoteroSync:{status:intent.status === 'syncing' ? 'syncing' : 'pending'}, decisionRevision:entry.decisionRevision };
    }
    return { zoteroSync:ratingSyncStatus(entry), decisionRevision:entry?.decisionRevision ?? null };
  }

  inScope(intent, libraryId = this.libraryId) {
    const library = intent?.binding?.library;
    return Boolean(library && (!this.backend || library.backend === this.backend)
      && (!libraryId || library.id === libraryId));
  }

  canBatch(intent, libraryId = this.libraryId) {
    return this.inScope(intent, libraryId) && ['A','B','C','D'].includes(intent.grade)
      && (runnable.has(intent.status) || intent.status === 'failed'
        || intent.status === 'blocked' && ['collection','library'].includes(intent.reason));
  }

  async batchStatus(entries = null) {
    const current = entries || await this.current();
    const libraryId = this.batch?.libraryId || this.libraryId;
    const outstanding = current.filter(entry => this.canBatch(entry.zotero_sync, libraryId)).length;
    const pending = current.filter(entry => this.inScope(entry.zotero_sync, libraryId) && runnable.has(entry.zotero_sync.status)).length;
    const response = { available:true, outstanding, pending };
    if (outstanding && await this.recoveryBlocked?.()) return { ...response, recoveryBlocked:true };
    if (!this.batch) return response;
    if (this.batch.result) return { ...response, batch:this.batch.result };
    const statuses = new Map(current.map(entry => [entry.identity, entry.zotero_sync]));
    let synced = 0, remaining = 0;
    for (const identity of this.batch.identities) {
      const intent = statuses.get(identity);
      if (!this.inScope(intent, this.batch.libraryId)) continue;
      if (['synced','unchanged'].includes(intent.status)) synced++;
      else if (runnable.has(intent.status) && !this.batch.deferred) remaining++;
    }
    const total = this.batch.identities.length;
    const batch = { total, synced, remaining, unfinished:total - synced - remaining, running:remaining > 0 };
    if (!batch.running) this.batch.result = batch;
    return { ...response, batch };
  }

  async startBatch() {
    if (this.batchStarting) return this.batchStarting;
    this.batchStarting = this.prepareBatch();
    try { return await this.batchStarting; }
    finally { this.batchStarting = null; }
  }

  async prepareBatch() {
    const entries = await this.current();
    const status = await this.batchStatus(entries);
    if (status.recoveryBlocked || status.batch?.running) return status;
    let libraryId = this.libraryId;
    const libraries = new Set(entries.filter(row => this.canBatch(row.zotero_sync)).map(row => row.zotero_sync.binding.library.id));
    if (this.backend === 'cli' && libraries.size > 1) {
      try {
        const adapter = await this.backendFactory(this.backend);
        libraryId = (await adapter.ratingSyncLibrary()).id;
        if (!libraryId) throw new Error('ZOTERO_LIBRARY_UNVERIFIED');
      } catch { return { ...status, unavailable:true }; }
    }
    const file = canonicalFeedbackPath(this.reviewRoot);
    await withAtomicJsonLock(file, async () => {
      const state = await readCanonicalFeedback(this.reviewRoot);
      const chosen = currentPaperFeedback(state).filter(row => this.canBatch(row.zotero_sync, libraryId));
      const requeue = chosen.filter(row => !runnable.has(row.zotero_sync.status));
      for (const row of requeue) {
        const event = state.history[row.decisionRevision - 1];
        event.zotero_sync = { ...event.zotero_sync, status:'pending', reason:null };
      }
      if (requeue.length) await writeAtomicJson(file, state);
      this.batch = { identities:chosen.map(row => row.identity), libraryId, deferred:false };
    });
    this.lockRetries = 0;
    if (this.batch.identities.length) this.request();
    return this.batchStatus();
  }

  stop() { this.stopped = true; }

  wake() {
    if (this.stopped || this.active || this.queued) return;
    this.queued = true;
    this.defer(async () => {
      this.queued = false;
      if (this.stopped || this.active) return;
      this.active = true;
      let more = false;
      try {
        if (!(await this.current()).some(row => runnable.has(row.zotero_sync?.status))) return;
        await withZoteroRatingMutation(this.reviewRoot, async () => {
          await this.authorize?.();
          for (let round = 0; !this.stopped && round < 8; round++) {
            const entry = (await this.current()).find(row => runnable.has(row.zotero_sync?.status));
            if (!entry || await this.recoveryBlocked?.()) return;
            if (!await this.update(entry, { status:'syncing' })) continue;
            let result;
            try { result = await this.execute(entry); }
            catch (error) { result = terminal('failed', failureReason(error)); }
            await this.update(entry, result);
          }
          more = true;
        });
        this.lockRetries = 0;
      } catch (error) {
        // Runner may own the write lock. Keep the intent durable and try a bounded number of times.
        if (String(error.message).startsWith('ATOMIC_JSON_LOCK_TIMEOUT:') && (this.lockRetries || 0) < 4) {
          this.lockRetries = (this.lockRetries || 0) + 1;
          this.defer(() => this.wake(), 1500 * 2 ** (this.lockRetries - 1));
        } else {
          this.lockRetries = 0;
          if (this.batch) this.batch.deferred = true;
        }
      } finally {
        // Record the completed batch once. A later rating must not reopen its counters.
        if (this.batch && !this.batch.result) await this.batchStatus().catch(() => {});
        this.active = false;
        if (more) this.wake();
        // Catch submissions that arrived just after the last empty read without
        // scheduling retries for failed or lock-blocked intents.
        else if (this.requested) { this.requested = false; this.wake(); }
      }
    }, 0);
  }

  request() {
    if (this.stopped) return;
    if (this.active) this.requested = true;
    this.wake();
  }

  async execute(entry) {
    const { binding, grade } = entry.zotero_sync;
    if (!binding || !zoteroKey(binding.itemKey)) return terminal('blocked','identity');
    const adapter = await this.backendFactory(binding.library.backend);
    const library = await adapter.ratingSyncLibrary();
    const matchesLibrary = candidate => candidate.backend === binding.library.backend && candidate.id === binding.library.id;
    if (!matchesLibrary(library)) return terminal('blocked','library');
    const read = () => adapter.getItemDetails(binding.itemKey, 'complete');
    const fresh = async () => (await this.current()).find(row => row.identity === entry.identity)?.decisionRevision === entry.decisionRevision;
    for (let attempt = 0; attempt < 2; attempt++) {
      const remote = await read();
      if (!verifyRatingSubject(binding, remote)) return terminal('blocked','identity');
      const collections = await adapter.getCollections({ retries:1, timeoutMs:7000 });
      const plan = planRatingCollections(binding, grade, collections, remote.data.collections);
      if (!plan) return terminal('blocked','collection');
      if (!await fresh()) return terminal('superseded');
      if (!plan.remove.length && remote.data.collections.includes(plan.target)) {
        return matchesLibrary(await adapter.ratingSyncLibrary()) ? terminal('unchanged') : terminal('blocked','library');
      }
      const state = await adapter.writeRatingCollections({ library, itemKey:binding.itemKey, version:remote.version,
        expected:remote.data.collections, expectedData:remote.data, next:plan.next, checks:plan.checks });
      if (state === 'conflict') continue;
      if (state === 'identity') return terminal('blocked','library');
      if (state !== 'written') return terminal('failed','unverified');
      let confirmed;
      try { confirmed = await read(); } catch { return terminal('failed','unverified'); }
      if (!verifyRatingSubject(binding, confirmed) || !plan.next.every(key => confirmed.data.collections.includes(key))
        || plan.remove.some(key => confirmed.data.collections.includes(key))) return terminal('failed','unverified');
      if (!matchesLibrary(await adapter.ratingSyncLibrary())) return terminal('blocked','library');
      const confirmedPlan = planRatingCollections(binding, grade, collections, confirmed.data.collections);
      if (!confirmedPlan || confirmedPlan.remove.length) return terminal('failed','unverified');
      return terminal('synced');
    }
    return terminal('failed','conflict');
  }
}

function failureReason(error) {
  if (error?.message === 'ZOTERO_LIBRARY_UNVERIFIED') return 'library';
  if ([401,403].includes(error?.status)) return 'auth';
  if (error?.status === 404) return 'identity';
  if (error?.status === 429) return 'busy';
  if (/timeout|abort/i.test(error?.message || '')) return 'timeout';
  return 'unavailable';
}

export function createRatingBackend(mode, env, apiKey = '') {
  if (mode === 'desktop') return new ZoteroCliBackend({ launchDesktop:false, retries:1, timeoutMs:7000 });
  if (mode === 'web' && (!env.ZOTERO_API_BASE || env.ZOTERO_API_BASE === ZOTERO_WEB_API_BASE)) {
    if (!apiKey.trim()) throw Object.assign(new Error('ZOTERO_CREDENTIAL_REQUIRED'), { status:401 });
    return new ZoteroWebApiBackend({ userId:String(env.ZOTERO_USER_ID || ''), apiKey, apiBase:ZOTERO_WEB_API_BASE, retries:1, timeoutMs:7000 });
  }
  throw new Error('ZOTERO_LIBRARY_UNVERIFIED');
}
