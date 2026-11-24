import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildStage4StandaloneExportSource, buildProspectiveStage4ExportSource, buildFinalExportPayload, buildFinalReviewMembership, isManualReviewReachable, buildReviewProjectionContext } from '../stage4/finalize_exports_support.mjs';
import { buildRunSummary } from './run_summary.mjs';
import { feedbackIdentity } from './control_feedback_service.mjs';
import { loadSourceSelectionConfig } from './literature_config.mjs';
import { buildRuntimeConfig } from './runtime_config.mjs';
import { buildLocalStage4ExportSource } from '../stage4/export_source_step.mjs';
import { getWeeklyReviewEvidence } from '../stage4/spreadsheet_adapter.mjs';
import { readPendingPaperReview, matchPendingPaperRecord } from './pending_paper_review.mjs';
import { isActiveRuleSuggestion } from './unified_pending_rule_suggestions.mjs';
import { ConfigService } from './control_config_service.mjs';
import { getReviewDisplayMetadata, buildRssPublicationLookup } from './review_display_metadata.mjs';
import { normalizeTitleCacheKey } from './title_translation_support.mjs';
import { readBoundedJson, boundedDirectory } from './atomic_json.mjs';
import { validateOperationLedger, inspectWorkflowLease } from '../recovery/operation_ledger.mjs';
import { inspectRecoveryLedger } from '../recovery/run_recovery.mjs';
import { validateNotificationReceipt } from '../stage5/email_receipt.mjs';

const inside = (root, candidate) => { const rel = path.relative(root, candidate); return rel && !rel.startsWith('..') && !path.isAbsolute(rel); };
const paperId = (runId, item, index, keys = []) => createHash('sha256').update(item._reviewScopeRunId ? `${runId}:scope:${item._reviewScopeRunId}:${keys[0] || ''}` : `${runId}:${index}:${keys[0] || ''}`).digest('hex');
const identityKeys = (item) => { try { return feedbackIdentity(item); } catch { return []; } };

// Current artifact evidence owns actionability; durable pending status alone
// never makes a historical record a current task. Canonical decisions win.
export function isActiveManualReview(item, current = []) {
  return isManualReviewReachable(item, { current });
}

// Artifact scope owns visibility for both queues. Canonical decisions overlay
// progress immediately; they never remove an item from that selected scope.
export function getCurrentReviewLifecycle(item, current = []) {
  const keys = identityKeys(item);
  const decision = current.find(entry => entry.keys.some(key => keys.includes(key)));
  const manualVisible = Boolean(item._activeManualItem && isActiveManualReview(item._activeManualItem));
  const reviewScopeBucket = manualVisible ? 'manual' : getWeeklyReviewEvidence(item).reviewBucket === 'feedback' ? 'feedback' : null;
  const manualReviewPending = manualVisible && isActiveManualReview(item._activeManualItem, current);
  return {
    reviewScopeBucket,
    reviewPending: keys.length > 0 && (manualVisible ? manualReviewPending : reviewScopeBucket === 'feedback' && !decision?.value),
    manualReviewPending,
    feedback: decision?.value || null,
    manualGrade: decision?.manual_grade || null,
  };
}
export class ReviewQueryService {
  constructor({ root, context = buildRuntimeConfig({ cwd: root, env: {}, argv: [] }), reviewRoot = context.reviewRoot, feedback, rules, config }) {
    Object.assign(this, { root: path.resolve(root), reviewRoot, feedback, rules });
    this.config = config || new ConfigService({root:this.root, env:context.env || {}, configPath:context.configPath});
    this.researchRoot = path.resolve(context.researchRoot);
    this.localRepository = context.localRepository;
    this.runRoot = context.runRoot || path.join(reviewRoot, 'runs');
    this.allowedRoots = [reviewRoot, this.researchRoot, this.localRepository?.root].filter(Boolean).map((entry) => path.resolve(entry));
  }
  async read(file) {
    const allowed = this.allowedRoots.filter((root) => inside(root, path.resolve(file)));
    if (!allowed.length) throw new Error('ARTIFACT_PATH_BLOCKED');
    try {
      const real = await fs.realpath(file);
      const roots = await Promise.all(allowed.map((root) => fs.realpath(root).catch(() => null)));
      if (!roots.some((root) => root && inside(root, real))) throw new Error('ARTIFACT_PATH_BLOCKED');
      return JSON.parse(await fs.readFile(real, 'utf8'));
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async runs() {
    const runRoot = this.runRoot;
    let dirs;
    try { dirs = await fs.readdir(runRoot, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const runs = [];
    for (const dir of dirs.filter((entry) => entry.isDirectory())) {
      const manifest = await this.read(path.join(runRoot, dir.name, 'run_group.json'));
      if (manifest?.schemaVersion === 1 && manifest.runId === dir.name && Number.isFinite(Date.parse(manifest.startedAt))) runs.push(manifest);
    }
    return runs.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  }
  async health() {
    const lease = await readBoundedJson(this.runRoot, path.join(this.runRoot, '.workflow.lease.json'));
    const claim = inspectWorkflowLease(lease);
    const runs = [];
    for (const entry of await boundedDirectory(this.runRoot)) {
      if (!entry.isDirectory()) continue;
      const manifest = await readBoundedJson(this.runRoot, path.join(this.runRoot, entry.name, 'run_group.json'));
      if (!manifest || manifest.schemaVersion !== 1 || manifest.runId !== entry.name || !Number.isFinite(Date.parse(manifest.startedAt))) throw new Error('RUN_MANIFEST_UNCONFIRMED');
      runs.push(manifest);
    }
    const latest = runs.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0];
    if (!latest) return { claim, lastRun: 'none', ledger: 'absent', receipts: [] };
    const directory = path.join(this.runRoot, latest.runId);
    const ledger = await readBoundedJson(this.runRoot, path.join(directory, 'operation_ledger.json'));
    const lastRun = ['completed', 'running', 'failed', 'incomplete', 'interrupted', 'timed_out'].includes(latest.status) ? latest.status : 'unknown';
    if (!ledger) return { claim, lastRun, ledger: 'absent', receipts: [] };
    validateOperationLedger(ledger, { expectedRunId: latest.runId });
    const notifications = ledger.operations.filter(op => op.type === 'notification');
    if (notifications.length > 8) throw new Error('INSPECTION_LIMIT');
    const receipts = [];
    for (const operation of notifications) {
      const file = operation.target?.receiptPath || operation.target?.path;
      if (!file || !path.isAbsolute(file)) throw new Error('RECEIPT_PATH_UNCONFIRMED');
      const receipt = await readBoundedJson(directory, file);
      if (!receipt) { receipts.push('missing'); continue; }
      validateNotificationReceipt(receipt);
      if (receipt.runId !== latest.runId) throw new Error('RECEIPT_RUN_MISMATCH');
      receipts.push(receipt.status);
    }
    const runner = await readBoundedJson(directory, path.join(directory, 'runner_report.json'));
    return { claim, lastRun, ledger: 'readable', ...inspectRecoveryLedger(ledger), receipts,
      runner: runner ? (['timed_out', 'interrupted', 'completed', 'failed'].includes(runner.status) ? runner.status : 'unknown') : 'absent' };
  }
  pipeline(run) {
    const base = this.localRepository?.root || this.researchRoot;
    const artifact = run.artifacts?.find((entry) => entry.kind === 'pipeline' && entry.rootKey === (this.localRepository ? 'local' : 'research'));
    if (!artifact || typeof artifact.path !== 'string') return null;
    const file = path.resolve(base, artifact.path);
    return inside(base, file) ? file : null;
  }
  async latestWeeklyData() {
    for (const run of await this.runs()) {
      if (!run.artifacts?.some((artifact) => artifact.kind === 'weekly_export')) continue;
      if (this.localRepository) {
        if (run.pipelineMode !== 'local' || run.status !== 'completed') continue;
        const snapshot = await this.read(this.localRepository.papersPath);
        if (!snapshot) continue;
        if (snapshot.schema_version !== 1 || !Array.isArray(snapshot.papers)) throw new Error('LOCAL_PAPERS_SCHEMA_UNSUPPORTED');
        const pipeline = this.pipeline(run);
        const report = pipeline ? await this.read(path.join(pipeline, 'run_report.json')) : null;
        const source = buildLocalStage4ExportSource({ papers: snapshot.papers, runReport: report || {}, runId: run.runId });
        return { run, report: report || {}, writeback: null, items: source.finalPayload.triaged };
      }
      const pipeline = this.pipeline(run);
      if (!pipeline) continue;
      const report = await this.read(path.join(pipeline, 'run_report.json'));
      if (report?.steps?.med_weekly_synthesis?.completed !== true) continue;
      if (report.skipped || report.profile === 'radar' || report.runtime_profile === 'radar'
        || (report.run_id && report.run_id !== run.runId)
        || (report.started_at && Date.parse(report.started_at) < Date.parse(run.startedAt))) continue;
      const source = await this.read(path.join(pipeline, 'desktop_daily_review_source.json'));
      const writeback = await this.read(path.join(pipeline, 'zotero_writeback_summary.json'));
      const filtered = buildStage4StandaloneExportSource({ desktopSource: source, writebackSummary: writeback });
      if (!['ok', 'no_new_writeback_items'].includes(filtered.filter.status)) continue;
      return { run, report, writeback, items: buildFinalExportPayload({ allAbcItems: filtered.allAbcItems, writebackSummary: writeback, reviewContext: buildReviewProjectionContext(report) }).triaged };
    }
    return null;
  }
  async currentReviewScope(weekly, { pendingRecords = [] } = {}) {
    const seen = new Set();
    const runs = await this.runs();
    if (!this.localRepository) for (const run of runs) {
      const pipeline = this.pipeline(run);
      if (!pipeline || !['desktop', 'web'].includes(run.pipelineMode)) continue;
      if (seen.has(pipeline)) continue;
      seen.add(pipeline);
      const report = await this.read(path.join(pipeline, 'run_report.json'));
      if (!report || report.profile === 'radar' || report.runtime_profile === 'radar') continue;
      // A date pipeline can be reused: do not attach a different run's output.
      if (report.skipped || (report.run_id && report.run_id !== run.runId)
        || (report.started_at && Date.parse(report.started_at) < Date.parse(run.startedAt))) continue;
      const candidates = await this.read(path.join(pipeline, 'triaged_items.json'));
      if (candidates !== null && !Array.isArray(candidates)) throw new Error('REVIEW_SCOPE_INVALID');
      const reviewContext = buildReviewProjectionContext(report, { pendingRecords });
      const manualCandidates = candidates || [];
      // Both completed and prospective views use the same current-run Manual
      // reachability owner; durable historical pending records are not a source.
      if (weekly?.run.runId === run.runId) return { run, type: 'weekly', items: buildFinalExportPayload({ allAbcItems: weekly.items, writebackSummary: weekly.writeback || {}, manualCandidates, reviewContext }).triaged };
      if (report.steps?.stage4_export_audit?.stage4_export_status === 'success'
        || report.steps?.med_weekly_synthesis?.completed === true) {
        const desktopSource = await this.read(path.join(pipeline, 'desktop_daily_review_source.json'));
        const writebackSummary = await this.read(path.join(pipeline, 'zotero_writeback_summary.json'));
        const source = buildStage4StandaloneExportSource({ desktopSource, writebackSummary });
        return { run, type: 'stage4', items: buildFinalExportPayload({ allAbcItems: source.allAbcItems, writebackSummary: writebackSummary || {}, manualCandidates, reviewContext }).triaged };
      }
      if (candidates === null) {
        continue;
      }
      return { run, type: 'prospective_stage4', items: buildProspectiveStage4ExportSource(candidates, reviewContext) };
    }
    return weekly && (this.localRepository || !runs.length) ? { run: weekly.run, type: 'weekly', items: weekly.items } : null;
  }
  async reviewData() {
    const weekly = await this.latestWeeklyData();
    const state = this.localRepository ? { records: [] } : await readPendingPaperReview(this.reviewRoot);
    const scope = await this.currentReviewScope(weekly, { pendingRecords: state.records });
    if (!scope && !weekly) return null;
    const seen = new Set();
    const scopeItems = [];
    for (const item of scope?.items || []) {
      const record = matchPendingPaperRecord(item, state.records);
      const scoped = { ...item, ...(record ? { pending_review_id: record.id } : {}), _reviewScopeRunId: scope.run.runId };
      const keys = identityKeys(scoped);
      if (!keys.length || keys.some((key) => seen.has(key))) continue;
      keys.forEach((key) => seen.add(key)); scopeItems.push(scoped);
    }
    const active = scopeItems.filter((item) => isActiveManualReview(item));
    const activeByIdentity = new Map();
    for (const item of active) {
      for (const key of identityKeys(item)) activeByIdentity.set(key, item);
    }
    const admittedKeys = new Set((weekly?.items || []).flatMap(identityKeys));
    const admittedReviews = new Set();
    const weeklyMembership = buildFinalReviewMembership(weekly?.items || []);
    const admittedMembership = new Set([...weeklyMembership.feedback, ...weeklyMembership.manual]);
    const weeklyItems = (weekly?.items || []).filter(item => admittedMembership.has(item)).map((item) => {
      const keys = identityKeys(item);
      const matches = new Set(keys.map((key) => activeByIdentity.get(key)).filter(Boolean));
      if (matches.size > 1) throw new Error('FEEDBACK_IDENTITY_AMBIGUOUS');
      const [match] = matches;
      if (!match || admittedReviews.has(match)) return item;
      admittedReviews.add(match);
      return { ...item, _activeManualItem: match };
    });
    const held = active.filter((item) => !identityKeys(item).some((key) => admittedKeys.has(key))).map((item) => ({ ...item, _heldReview: item['写回状态'] !== '已写回', _activeManualItem: item }));
    return {
      ...(weekly || { run: scope.run, report: {}, writeback: null }),
      reviewScope: scope, scopeItems, items: [...weeklyItems, ...held],
    };
  }
  async weekly({ offset = 0, limit = 50 } = {}) {
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('PAGINATION_INVALID');
    const data = await this.reviewData();
    if (!data) return { runId: null, total: 0, items: [] };
    const current = await this.feedback.current();
    const rawCache = await this.read(path.join(this.researchRoot,'translation_cache.json'));
    const translationCache = new Map(Object.entries(rawCache || {}).filter(([,entry]) => entry?.ok === true).map(([title,entry]) => [normalizeTitleCacheKey(title),entry]));
    let rss;
    try { rss = await this.config.readOwner('rss_sources.json'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const rssPublicationLookup = buildRssPublicationLookup(Array.isArray(rss) ? rss : rss?.sources || []);
    const items = data.items.slice(offset, offset + limit).map((item, index) => {
      let keys = [];
      try { keys = feedbackIdentity(item); } catch {}
      const id = paperId(data.run.runId, item, offset + index, keys);
      const evidence = getWeeklyReviewEvidence(item);
      const pendingReview = item._heldReview === true;
      return {
        id, feedbackAllowed: keys.length > 0 && ['feedback', 'manual'].includes(evidence.reviewBucket),
        ...getReviewDisplayMetadata(item._activeManualItem ? {...item,...item._activeManualItem} : item,{translationCache,rssPublicationLookup}),
        authors: (Array.isArray(item.authors) ? item.authors : [item.authors || '']).map((author) => typeof author === 'string' ? author : [author?.firstName, author?.lastName].filter(Boolean).join(' ')),
        doi: String(item.doi || item.DOI || ''), pmid: String(item.pmid || ''), url: String(item.url || item.URL || ''),
        ...evidence,
        grade: evidence.finalGrade, zotero: pendingReview ? 'not_written' : this.localRepository ? 'not_used_local' : 'admitted',
        pendingReview, ...getCurrentReviewLifecycle(item, current),
        abstract: typeof item.abstract === 'string' ? item.abstract : '',
        integrity: item.integrity_status || null,
      };
    });
    return { runId: data.run.runId, total: data.items.length, items };
  }
  async resolvePaper(runId, id) {
    const data = await this.reviewData();
    if (!data || data.run.runId !== runId) throw new Error('WEEKLY_CHANGED_RELOAD');
    const matches = (data?.items || []).filter((item, index) => {
      let keys = []; try { keys = feedbackIdentity(item); } catch {}
      return paperId(runId, item, index, keys) === id;
    });
    // Resolve this scope's just-decided items for retries/revisions, never all history.
    if (!matches.length) matches.push(...data.scopeItems.filter((item) => isActiveManualReview(item) && paperId(runId, item, 0, identityKeys(item)) === id));
    if (matches.length !== 1) throw new Error('PAPER_NOT_FOUND');
    feedbackIdentity(matches[0]);
    return matches[0];
  }
  async pendingSummary() {
    let offset = 0; let total = 0; const items = [];
    do {
      const page = await this.weekly({ offset, limit: 200 });
      total = page.total; items.push(...page.items); offset += page.items.length;
      if (!page.items.length) break;
    } while (offset < total);
    return {
      normal: items.filter((item) => item.reviewScopeBucket === 'feedback' && !item.pendingReview && item.feedbackAllowed && item.reviewPending).length,
      manual: items.filter((item) => item.reviewScopeBucket === 'manual' && item.feedbackAllowed && item.reviewPending).length,
      rules: (await this.rules.list()).filter(isActiveRuleSuggestion).length,
    };
  }
  async status() {
    const runs = await this.runs();
    const weekly = await this.latestWeeklyData();
    const summary = weekly ? buildRunSummary({ runId: weekly.run.runId, pipelineMode: weekly.run.pipelineMode, status: weekly.run.status, runReport: weekly.report, writebackSummary: weekly.writeback }) : null;
    let radar = null;
    for (const run of runs) {
      const pipeline = this.pipeline(run);
      if (!pipeline) continue;
      const report = await this.read(path.join(pipeline, 'run_report.json'));
      if (report?.profile === 'radar' || report?.runtime_profile === 'radar') { radar = run; break; }
    }
    return { lastWeekly: weekly?.run.startedAt || null, lastRadar: radar?.startedAt || null,
      lastRun: runs[0] ? { at: runs[0].startedAt, status: runs[0].status } : null,
      nextScheduledRun: null, zotero: weekly ? 'last_writeback_available_not_live_probe' : 'unknown',
      sources: loadSourceSelectionConfig({ root: this.root }).enabled_sources,
      counts: summary?.counts || null, integrity: summary?.integrity || null,
      needsReview: (await this.pendingSummary()).manual,
      pendingSuggestions: (await this.rules.list()).filter(isActiveRuleSuggestion).length,
    };
  }
}
