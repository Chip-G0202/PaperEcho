import { RATING_STANDARD_VERSION } from "../lib/grade_primitives.mjs";
import fs from "node:fs/promises";
import path from "node:path";

import { withAtomicJsonLock, writeAtomicJson } from "../lib/atomic_json.mjs";
import { getLiteratureIdentityKeys, normalizeTitleForExistingDedupe } from "../lib/literature_identity.mjs";
import { normalizeDoi } from "../lib/doi_normalization.mjs";
import { canonicalQueryHash } from "../stage1/source_state.mjs";
import {
  findLiteratureRecord,
  readZoteroLibraryIndex,
  updateSharedLiteratureRecordState,
} from "../lib/zotero_library_index_store.mjs";
import {
  buildClassificationFingerprintRecord,
  buildClassificationSnapshot,
} from "../stage1/classification_fingerprint.mjs";

export const RADAR_STATE_SCHEMA_VERSION = 1;
export const RADAR_QUEUE_STATES = new Set(["queued", "claimed", "consumed", "conflict"]);

function nowIso(clock) { return (clock ? clock() : new Date()).toISOString(); }
function clean(value) { return String(value || "").trim(); }

export function radarStatePaths(projectRoot = process.cwd()) {
  const root = path.join(path.resolve(projectRoot), "review_results", "radar");
  return {
    root,
    backlog: path.join(root, "review_backlog.json"),
    urgentQueue: path.join(root, "urgent_queue.json"),
    scheduleDecisions: path.join(root, "schedule_decisions"),
  };
}

export function canonicalRadarIdentity(item = {}) {
  const identity = getLiteratureIdentityKeys(item)[0];
  if (!identity) throw new Error("RADAR_CANONICAL_IDENTITY_MISSING");
  return identity;
}

export function radarCoreMetadata(item = {}) {
  return {
    title: clean(item.title),
    journal: clean(item.journal || item.publicationTitle || item.source_title),
    doi: clean(item.doi || item.DOI).toLowerCase(),
    pmid: clean(item.pmid),
    pmcid: clean(item.pmcid),
    arxiv: clean(item.arxiv || item.arxiv_id),
    openalex: clean(item.openalex || item.openalex_id),
    url: clean(item.url || item.URL),
    source: clean(item.source || item.source_channel),
  };
}

export function radarReviewMetadata(item = {}) {
  return {
    authors: Array.isArray(item.authors || item.creators) ? (item.authors || item.creators) : clean(item.author),
    abstract: clean(item.abstract || item.abstractNote || item.summary),
    publication_type: clean(item.publication_type || item.publicationType || item.itemType),
    source_channel: clean(item.source_channel),
    source_platform: clean(item.source_platform),
    pubdate: clean(item.pubdate || item.date),
  };
}

export function radarMetadataFingerprint(item = {}) {
  return canonicalQueryHash(radarCoreMetadata(item));
}

export function radarClassificationFingerprint(item = {}) {
  return canonicalQueryHash({
    canonicalIdentity: canonicalRadarIdentity(item),
    finalGrade: clean(item.final_grade || item.finalGrade || item.grade).toUpperCase(),
    ruleGrade: clean(item.rule_grade || item.ruleGrade || item.grade).toUpperCase(),
    llmGrade: clean(item.llm_review_grade || item.llmGrade || item.semantic_grade).toUpperCase(),
    ruleEvidence: item.matched_signals || item.matched_standard_rules || item.grade_reason || "",
    llmEvidence: item.llm_review || { reason: item.semantic_reason || "", confidence: item.semantic_confidence ?? null },
    metadataFingerprint: radarMetadataFingerprint(item),
  });
}

// Notification-only v2; the queue's existing classification contract stays unchanged.
export function radarNotificationFingerprint(item = {}) {
  const doi = normalizeDoi(item.doi || item.DOI);
  const title = normalizeTitleForExistingDedupe(item.title);
  if (!doi && !title) throw new Error("RADAR_NOTIFICATION_IDENTITY_MISSING");
  const grade = value => /^[ABCD]$/.test(clean(value).toUpperCase()) ? clean(value).toUpperCase() : null;
  const confidence = clean(item.llm_review?.confidence).toLowerCase();
  return 'v2:' + canonicalQueryHash({
    identity: doi ? `doi:${doi}` : `title:${title}`,
    ruleGrade: grade(item.rule_grade || item.ruleGrade || item.grade),
    llmGrade: grade(item.llm_review_grade || item.llmGrade || item.semantic_grade),
    finalGrade: grade(item.final_grade || item.finalGrade || item.grade),
    confidence: ['low', 'medium', 'high'].includes(confidence) ? ({ low: 0.3, medium: 0.65, high: 0.9 })[confidence]
      : typeof item.semantic_confidence === 'number' && Number.isFinite(item.semantic_confidence) && item.semantic_confidence >= 0 && item.semantic_confidence <= 1 ? item.semantic_confidence : null,
  });
}

export function isUrgentA(item = {}) {
  const finalGrade = clean(item.final_grade || item.finalGrade || item.grade).toUpperCase();
  const ruleGrade = clean(item.rating_standard_version === RATING_STANDARD_VERSION ? item.rule_grade : item.rule_grade || item.ruleGrade || item.grade).toUpperCase();
  const llmGrade = clean(item.llm_review_grade || item.llmGrade || item.semantic_grade).toUpperCase();
  return finalGrade === "A" && ruleGrade === "A" && llmGrade === "A";
}

export function minimalRadarCandidate(item = {}, { sourceRunId = "", observedAt = new Date().toISOString() } = {}) {
  const aliases = getLiteratureIdentityKeys(item);
  const canonicalIdentity = aliases[0];
  if (!canonicalIdentity) throw new Error("RADAR_CANONICAL_IDENTITY_MISSING");
  const metadata = radarCoreMetadata(item);
  return {
    canonicalIdentity,
    aliases,
    metadata,
    metadataFingerprint: canonicalQueryHash(metadata),
    sourceRunId: clean(sourceRunId),
    observedAt,
  };
}

function mergeMetadata(left = {}, right = {}) {
  const merged = { ...left };
  for (const [key, value] of Object.entries(right)) if (clean(value)) merged[key] = value;
  return merged;
}

export function mergeRadarCandidates(items = []) {
  const groups = [];
  const aliasToGroup = new Map();
  for (const raw of items) {
    const candidate = raw?.canonicalIdentity ? raw : minimalRadarCandidate(raw);
    const aliases = [...new Set([candidate.canonicalIdentity, ...(candidate.aliases || [])].filter(Boolean))];
    const matches = [...new Set(aliases.map((alias) => aliasToGroup.get(alias)).filter((index) => index !== undefined))];
    let index = matches.shift();
    if (index === undefined) {
      index = groups.length;
      groups.push({ ...candidate, aliases });
    } else {
      const target = groups[index];
      target.aliases = [...new Set([...(target.aliases || []), ...aliases])];
      target.metadata = mergeMetadata(target.metadata, candidate.metadata);
      target.metadataFingerprint = canonicalQueryHash(target.metadata);
      target.observedAt = candidate.observedAt || target.observedAt;
      for (const otherIndex of matches) {
        const other = groups[otherIndex];
        if (!other) continue;
        target.aliases = [...new Set([...target.aliases, ...(other.aliases || [])])];
        target.metadata = mergeMetadata(target.metadata, other.metadata);
        groups[otherIndex] = null;
      }
      target.aliases.sort((left, right) => {
        const order = { doi: 0, pmid: 1, pmcid: 2, arxiv: 3, openalex: 4, url: 5, title: 6 };
        return (order[left.split(":", 1)[0]] ?? 99) - (order[right.split(":", 1)[0]] ?? 99);
      });
      target.canonicalIdentity = target.aliases[0];
      target.metadataFingerprint = canonicalQueryHash(target.metadata);
    }
    for (const alias of groups[index].aliases) aliasToGroup.set(alias, index);
  }
  return groups.filter(Boolean);
}

function emptyState(kind) {
  return { schemaVersion: RADAR_STATE_SCHEMA_VERSION, kind, items: {}, resolved: {}, updatedAt: null };
}

async function readState(filePath, kind, fsApi = fs) {
  try {
    const value = JSON.parse(await fsApi.readFile(filePath, "utf8"));
    if (value?.schemaVersion !== RADAR_STATE_SCHEMA_VERSION || value?.kind !== kind || !value.items || typeof value.items !== "object") {
      throw new Error(`RADAR_${kind.toUpperCase()}_STATE_INVALID`);
    }
    return value;
  } catch (error) {
    if (error?.code === "ENOENT") return emptyState(kind);
    throw error;
  }
}

async function mutateState(filePath, kind, mutator, { fsApi = fs, atomicWriter = writeAtomicJson, clock = () => new Date() } = {}) {
  return withAtomicJsonLock(filePath, async () => {
    const state = await readState(filePath, kind, fsApi);
    const result = await mutator(state);
    state.updatedAt = nowIso(clock);
    await atomicWriter(filePath, state, { fsApi });
    return { state, result };
  }, { fsApi, clock });
}

export async function loadRadarBacklog(filePath, options = {}) {
  return readState(filePath, "review_backlog", options.fsApi || fs);
}

export async function loadRadarUrgentQueue(filePath, options = {}) {
  return readState(filePath, "urgent_queue", options.fsApi || fs);
}

function findByAliases(items, aliases) {
  const wanted = new Set(aliases || []);
  return Object.entries(items).find(([, item]) => (item.aliases || []).some((alias) => wanted.has(alias)));
}

export function findRadarQueueStateItem(state = {}, identity = "") {
  const found = findByAliases(state.items || {}, [identity]);
  return found ? { key: found[0], item: found[1] } : null;
}

export async function persistRadarCandidates(filePath, candidates, { runId = "", generatedAt = new Date().toISOString(), atomicWriter = writeAtomicJson, fsApi = fs } = {}) {
  const normalized = mergeRadarCandidates(candidates).map((item) => minimalRadarCandidate(item.metadata || item, { sourceRunId: runId, observedAt: generatedAt }));
  const artifact = { schemaVersion: 1, profile: "radar", runId, generatedAt, candidateCount: normalized.length, candidates: normalized };
  await atomicWriter(filePath, artifact, { fsApi });
  return artifact;
}

export async function storeRadarBacklog(filePath, candidates, { runId = "", reason = "llm_unavailable", ...options } = {}) {
  return mutateState(filePath, "review_backlog", (state) => {
    const saved = [];
    for (const candidate of mergeRadarCandidates(candidates)) {
      const minimal = candidate.metadata ? candidate : minimalRadarCandidate(candidate, { sourceRunId: runId, observedAt: nowIso(options.clock) });
      const aliases = new Set(candidate.aliases || minimal.aliases || []);
      const sourceItems = candidates.filter((item) => getLiteratureIdentityKeys(item).some((alias) => aliases.has(alias)));
      const reviewMetadata = sourceItems.reduce((merged, item) => ({ ...merged, ...Object.fromEntries(Object.entries(radarReviewMetadata(item)).filter(([, value]) => value != null && value !== "")) }), {});
      const found = findByAliases(state.items, minimal.aliases);
      const key = found?.[0] || minimal.canonicalIdentity;
      state.items[key] = {
        ...(found?.[1] || {}),
        ...minimal,
        reviewMetadata,
        reason,
        sourceRunId: runId || minimal.sourceRunId,
        lastSeenAt: nowIso(options.clock),
      };
      saved.push(key);
    }
    return { saved };
  }, options);
}

export async function resolveRadarBacklog(filePath, assessedItems, options = {}) {
  return mutateState(filePath, "review_backlog", (state) => {
    state.resolved ||= {};
    const removed = [];
    for (const item of assessedItems) {
      const aliases = getLiteratureIdentityKeys(item);
      const found = findByAliases(state.items, aliases);
      if (found) {
        const [key, entry] = found;
        state.resolved[key] = {
          canonicalIdentity: entry.canonicalIdentity || key,
          aliases: entry.aliases || aliases,
          resolvedAt: nowIso(options.clock),
          weeklyRunId: clean(options.weeklyRunId),
          outcome: clean(options.outcome || "review_completed"),
          finalGrade: clean(item.final_grade || item.grade).toUpperCase(),
        };
        delete state.items[key];
        removed.push(key);
      }
    }
    return { removed };
  }, options);
}

export async function enqueueRadarUrgent(filePath, items, { runId = "", classificationContext = {}, ...options } = {}) {
  return mutateState(filePath, "urgent_queue", (state) => {
    const queued = [];
    for (const item of items.filter(isUrgentA)) {
      const minimal = minimalRadarCandidate(item, { sourceRunId: runId, observedAt: nowIso(options.clock) });
      const classification = buildClassificationFingerprintRecord(item, classificationContext);
      const classificationFingerprint = classification.complete ? classification.fingerprint : radarClassificationFingerprint(item);
      const found = findByAliases(state.items, minimal.aliases);
      const key = found?.[0] || minimal.canonicalIdentity;
      const previous = found?.[1];
      if (previous?.classificationFingerprint === classificationFingerprint && ["queued", "claimed"].includes(previous.state)) {
        queued.push({ key, duplicate: true });
        continue;
      }
      state.items[key] = {
        canonicalIdentity: minimal.canonicalIdentity,
        aliases: minimal.aliases,
        metadata: minimal.metadata,
        reviewMetadata: radarReviewMetadata(item),
        classificationFingerprint,
        classificationFingerprintComplete: classification.complete,
        classificationContext: classification.complete ? classificationContext : null,
        classificationSnapshot: buildClassificationSnapshot(item),
        metadataFingerprint: minimal.metadataFingerprint,
        queuedAt: nowIso(options.clock),
        sourceRunId: runId,
        claimedByWeeklyRunId: "",
        verifiedWriteEvidence: null,
        state: "queued",
      };
      queued.push({ key, duplicate: false });
    }
    return { queued };
  }, options);
}

export async function transitionRadarQueueItem(filePath, identity, nextState, {
  weeklyRunId = "",
  verifiedWriteEvidence = null,
  ...options
} = {}) {
  if (!RADAR_QUEUE_STATES.has(nextState)) throw new Error("RADAR_QUEUE_STATE_INVALID");
  return mutateState(filePath, "urgent_queue", (state) => {
    const found = findByAliases(state.items, [identity]);
    if (!found) throw new Error("RADAR_QUEUE_ITEM_MISSING");
    const [key, item] = found;
    const allowed = { queued: new Set(["claimed", "conflict"]), claimed: new Set(["consumed", "conflict", "queued"]), conflict: new Set(["claimed"]), consumed: new Set() };
    if (nextState === "claimed" && item.state === "claimed" && item.claimedByWeeklyRunId !== clean(weeklyRunId)) throw new Error("RADAR_QUEUE_ITEM_ALREADY_CLAIMED");
    if (nextState === "consumed" && item.state === "consumed") {
      const priorOperation = clean(item.verifiedWriteEvidence?.ledgerOperationId);
      const nextOperation = clean(verifiedWriteEvidence?.ledgerOperationId);
      if (!priorOperation || priorOperation !== nextOperation) throw new Error("RADAR_QUEUE_ALREADY_CONSUMED");
    }
    if (item.state !== nextState && !allowed[item.state]?.has(nextState)) throw new Error(`RADAR_QUEUE_TRANSITION_INVALID_${item.state}_TO_${nextState}`);
    if (nextState === "consumed" && verifiedWriteEvidence?.verified !== true) throw new Error("RADAR_QUEUE_CONSUME_REQUIRES_VERIFIED_EVIDENCE");
    item.state = nextState;
    if (nextState === "claimed") {
      if (!clean(weeklyRunId)) throw new Error("RADAR_QUEUE_WEEKLY_RUN_ID_REQUIRED");
      item.claimedByWeeklyRunId = clean(weeklyRunId);
      item.claimedAt ||= nowIso(options.clock);
    }
    if (nextState === "consumed") item.verifiedWriteEvidence = verifiedWriteEvidence;
    if (nextState === "conflict") item.conflict = verifiedWriteEvidence || { reason: "unspecified_conflict" };
    item.updatedAt = nowIso(options.clock);
    return { key, item: structuredClone(item) };
  }, options);
}

export async function claimRadarQueueItems(filePath, claims = [], { weeklyRunId = "", ...options } = {}) {
  const owner = clean(weeklyRunId);
  if (!owner) throw new Error("RADAR_QUEUE_WEEKLY_RUN_ID_REQUIRED");
  return mutateState(filePath, "urgent_queue", (state) => {
    const claimed = [];
    const conflicts = [];
    for (const claim of claims) {
      const aliases = [...new Set([claim.identity, ...(claim.aliases || [])].filter(Boolean))];
      const found = findByAliases(state.items, aliases);
      if (!found) { conflicts.push({ identity: claim.identity, reason: "queue_item_missing" }); continue; }
      const [key, item] = found;
      if (item.state === "claimed" && item.claimedByWeeklyRunId === owner) {
        claimed.push({ key, duplicate: true, item: structuredClone(item) });
        continue;
      }
      if (item.state !== "queued") {
        conflicts.push({ key, identity: claim.identity, reason: item.state === "claimed" ? "claimed_by_other_run" : `queue_state_${item.state}` });
        continue;
      }
      item.state = "claimed";
      item.claimedByWeeklyRunId = owner;
      item.claimedAt = nowIso(options.clock);
      item.claimClassificationFingerprint = clean(claim.classificationFingerprint);
      item.updatedAt = item.claimedAt;
      claimed.push({ key, duplicate: false, item: structuredClone(item) });
    }
    return { claimed, conflicts };
  }, options);
}

export async function settleRadarQueueClassification(filePath, identity, {
  weeklyRunId = "",
  finalGrade = "",
  reason = "weekly_regraded_not_admitted",
  classificationFingerprint = "",
  ...options
} = {}) {
  const owner = clean(weeklyRunId);
  if (!owner) throw new Error("RADAR_QUEUE_WEEKLY_RUN_ID_REQUIRED");
  return mutateState(filePath, "urgent_queue", (state) => {
    const found = findByAliases(state.items, [identity]);
    if (!found) throw new Error("RADAR_QUEUE_ITEM_MISSING");
    const [key, item] = found;
    if (item.state === "claimed" && item.claimedByWeeklyRunId !== owner) throw new Error("RADAR_QUEUE_ITEM_ALREADY_CLAIMED");
    if (!new Set(["queued", "claimed"]).has(item.state)) throw new Error(`RADAR_QUEUE_CLASSIFICATION_SETTLE_INVALID_${item.state}`);
    const resolvedAt = nowIso(options.clock);
    item.state = "consumed";
    item.claimedByWeeklyRunId = owner;
    item.claimedAt ||= resolvedAt;
    item.verifiedWriteEvidence = {
      verified: true,
      kind: "classification_resolution",
      reason,
      finalGrade: clean(finalGrade).toUpperCase(),
      classificationFingerprint: clean(classificationFingerprint),
      resolvedAt,
    };
    item.updatedAt = resolvedAt;
    return { key, item: structuredClone(item) };
  }, options);
}

export async function selectRadarNotificationCandidates(indexPath, items = [], { persist = updateSharedLiteratureRecordState } = {}) {
  const read = await readZoteroLibraryIndex(indexPath);
  if (!read.usable && read.reason !== 'index_missing') throw new Error('RADAR_NOTIFICATION_HISTORY_UNREADABLE');
  const index = read.usable ? read.index : { records: {} };
  const selected = [];
  const suppressed = [];
  const baselines = [];
  const compatibility = [];
  for (const item of items) {
    const stable = radarNotificationFingerprint(item);
    const legacy = radarClassificationFingerprint(item);
    const record = findLiteratureRecord(index, item);
    const notification = record?.radar_notification || {};
    if (typeof notification !== 'object' || Array.isArray(notification)) throw new Error('RADAR_NOTIFICATION_HISTORY_INCOMPLETE');
    const fields = ['deliveredFingerprint', 'unknownFingerprint'];
    const history = fields.map(field => notification[field]).filter(Boolean);
    if (!history.length && (['accepted', 'unknown'].includes(notification.lastOutcome) || notification.deliveredAt || notification.unknownAt)) throw new Error('RADAR_NOTIFICATION_HISTORY_INCOMPLETE');
    // Failed old attempts are not delivery evidence, but are not new history either.
    if (!history.length && notification.lastDecisionFingerprint) history.push(notification.lastDecisionFingerprint);
    if (history.some(value => typeof value !== 'string' || !/^(?:v2:)?[a-f0-9]{64}$/.test(value))) throw new Error('RADAR_NOTIFICATION_FINGERPRINT_UNSUPPORTED');
    const matched = fields.find(field => [stable, legacy].includes(notification[field]));
    if (matched) {
      suppressed.push({ identity: canonicalRadarIdentity(item), fingerprint: notification[matched], reason: matched === 'deliveredFingerprint' ? "already_delivered" : "unknown_held" });
      if (history.includes(legacy)) baselines.push({ item, patch: previous => {
        const current = previous.radar_notification || {};
        const upgrades = Object.fromEntries(fields.filter(field => current[field] === legacy).map(field => [field, stable]));
        return Object.keys(upgrades).length ? { radar_notification: { ...current, ...upgrades } } : null;
      } });
    } else {
      const unresolved = history.some(value => !value.startsWith('v2:'));
      if (unresolved) compatibility.push({ identity: canonicalRadarIdentity(item), status: 'legacy_unmatched' });
      selected.push({ item, fingerprint: unresolved ? legacy : stable });
    }
  }
  if (baselines.length && (await persist(indexPath, baselines))?.ok !== true) throw new Error('RADAR_NOTIFICATION_BASELINE_SAVE_FAILED');
  return { selected, suppressed, compatibility, indexUsable: read.usable, indexReason: read.reason || "" };
}

export async function recordRadarNotificationOutcome(indexPath, selected = [], outcome = {}, { generatedAt = new Date().toISOString() } = {}) {
  const status = String(outcome.status || "");
  if (!new Set(["accepted", "unknown", "failed"]).has(status)) return { ok: true, updated_count: 0, skipped: true };
  return updateSharedLiteratureRecordState(indexPath, selected.map(({ item, fingerprint }) => ({
    item,
    patch: previous => ({
      radar_notification: {
        ...(previous.radar_notification || {}),
        ...(status === "accepted" ? { deliveredFingerprint: fingerprint, deliveredAt: generatedAt } : {}),
        ...(status === "unknown" ? { unknownFingerprint: fingerprint, unknownAt: generatedAt } : {}),
        lastDecisionFingerprint: fingerprint,
        lastOutcome: status,
        lastOutcomeAt: generatedAt,
      },
    }),
  })), { generatedAt });
}
