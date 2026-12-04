import { RATING_STANDARD_VERSION } from "./grade_primitives.mjs";
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { getLiteratureIdentityKeys } from './literature_identity.mjs';
import { classifyLiterature, semanticEvidenceGrade } from '../stage1/semantic_grade_synthesis.mjs';
import { writeAtomicJson, withAtomicJsonLock } from './atomic_json.mjs';

export const PAPER_FEEDBACK = Object.freeze({
  highly_relevant: 'upgrade', relevant: 'keep', maybe: 'downgrade',
  irrelevant: 'drop', do_not_recommend_similar: 'drop',
});
export const FEEDBACK_REASONS = new Set(['topic_mismatch', 'exposure_mismatch', 'population_mismatch', 'model_mismatch', 'method_mismatch', 'publication_type_mismatch', 'too_broad', 'too_peripheral', 'other']);
const GRADE_ORDER = ['A', 'B', 'C', 'D'];
const RATING_BASIS_FIELDS = ['rule_grade', 'ruleGrade', 'semantic_grade', 'llm_review_grade', 'llm_review',
  'semantic_stage_status', 'semantic_source', 'semantic_review', 'semantic_reason', 'review_consensus_required',
  'review_required', 'reviewRequired', 'needs_human_review', 'manual_review_state',
  'automatic_grade', 'automatic_rating_rules_fingerprint', 'rating_standard_version', 'rating_rules_fingerprint'];

export function manualGradeFeedback(originalGrade, manualGrade) {
  const original = String(originalGrade || '').trim().toUpperCase();
  const manual = String(manualGrade || '').trim().toUpperCase();
  if (!GRADE_ORDER.includes(original) || !GRADE_ORDER.includes(manual)) throw new Error('MANUAL_GRADE_INVALID');
  if (manual === 'D') return 'drop';
  if (manual === original) return 'keep';
  return GRADE_ORDER.indexOf(manual) < GRADE_ORDER.indexOf(original) ? 'upgrade' : 'downgrade';
}
const feedbackValue = (feedback) => ({ upgrade: 'highly_relevant', keep: 'relevant', downgrade: 'maybe', drop: 'irrelevant' }[feedback]);
export function publicZoteroSync(intent) {
  if (!intent) return undefined;
  const { status, reason } = intent;
  return { status, ...(reason && { reason }),
    ...(status === 'blocked' && intent.binding && { retryable:true }) };
}
export const canonicalFeedbackPath = (reviewRoot) => path.join(reviewRoot, 'paper_feedback.json');
export function feedbackIdentity(item) {
  const keys = getLiteratureIdentityKeys(item).filter((key) => !key.startsWith('title:'));
  const valid = keys.filter((key) => /^(doi:10\.\d{4,9}\/\S+|pmid:\d+|pmcid:pmc\d+|arxiv:\d{4}\.\d{4,5}(v\d+)?|openalex:w\d+|url:https?:\/\/[^\s]+)$/i.test(key));
  if (item?.pending_review_id) {
    if (!/^[0-9a-f-]{36}$/i.test(item.pending_review_id)) throw new Error('FEEDBACK_IDENTITY_REQUIRED');
    valid.unshift(`review:${item.pending_review_id}`);
  }
  if (!valid.length) throw new Error('FEEDBACK_IDENTITY_REQUIRED');
  return valid;
}
export async function readCanonicalFeedback(reviewRoot) {
  try {
    const state = JSON.parse(await fs.readFile(canonicalFeedbackPath(reviewRoot), 'utf8'));
    if (state.schemaVersion !== 1 || !Array.isArray(state.history)) throw new Error('FEEDBACK_STATE_INVALID');
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return { schemaVersion: 1, history: [] };
    throw error;
  }
}
function recordPaperFeedback(papers, entry) {
  if (!papers.has(entry.identity)) papers.set(entry.identity, { keys: new Set(), decisions: [], latest: null, revision: null, direct: false });
  const paper = papers.get(entry.identity);
  for (const key of entry.keys) paper.keys.add(key);
  paper.latest = entry;
  if (entry.kind === 'manual_grade' || entry.kind === 'manual_grade_undo') {
    paper.revision = entry.revision;
    paper.latestDecision = entry;
    if (entry.kind === 'manual_grade_undo') {
      paper.undone = paper.decisions.pop();
      // Unmarked and historical 'undo' events still replay one revision at a time.
      if (entry.rating_action === 'clear') paper.decisions.length = 0;
    } else paper.decisions.push(entry);
    paper.direct ||= Boolean(entry.rating_action);
  }
}

function indexPaperFeedback(state) {
  const papers = new Map();
  for (const entry of state.history) recordPaperFeedback(papers, entry);
  return papers;
}

export function currentPaperFeedback(state) {
  return [...indexPaperFeedback(state).values()].map(paper => {
    const decision = paper.decisions.at(-1);
    const entry = decision || paper.latest;
    return { ...entry, keys: [...paper.keys], decisionRevision: paper.revision,
      zotero_sync: paper.latestDecision?.zotero_sync,
      directRating: paper.direct, manual_grade: decision?.manual_grade ?? null,
      rating_action: paper.latestDecision?.rating_action,
      rating_basis: decision?.rating_basis ?? paper.undone?.rating_basis };
  });
}

export function currentLegacyPaperFeedback(state) {
  return [...indexPaperFeedback(state).values()]
    .filter(paper => !paper.direct && paper.latest.feedback)
    .map(paper => paper.latest);
}

export function projectPaperRating(item, entry) {
  if (!entry?.decisionRevision) return item;
  const paper = { ...item };
  if (entry.manual_grade) {
    paper.manual_confirmed_grade = entry.manual_grade;
    paper.manual_rating_revision = entry.decisionRevision;
  } else if (paper.manual_rating_revision || entry.rating_action === 'clear' &&
    (paper.manual_confirmed_grade || ['manual_abc', 'manual_d'].includes(paper.manual_review_state))) {
    if (entry.rating_basis) {
      const explicitReview = paper.review_required === true || paper.reviewRequired === true || paper.semantic_review?.review_required === true;
      for (const key of RATING_BASIS_FIELDS) paper[key] = entry.rating_basis[key] ?? null;
      if (explicitReview) paper.review_required = true;
    }
    paper.manual_confirmed_grade = null;
    paper.manual_rating_revision = null;
    if (['manual_abc', 'manual_d'].includes(paper.manual_review_state)) paper.manual_review_state = null;
    paper.final_grade = paper.automatic_grade || '';
    paper.grade = paper.final_grade;
  }
  return paper;
}
export function canonicalFeedbackActionRows(state, reviewRoot) {
  return currentLegacyPaperFeedback(state).map((entry) => {
    const value = (kind) => entry.keys.find((key) => key.startsWith(`${kind}:`))?.slice(kind.length + 1) || '';
    return {
      feedback_source: canonicalFeedbackPath(reviewRoot), row_number: entry.revision,
      date: entry.created_at.slice(0, 10), feedback: entry.feedback,
      doi: value('doi'), pmid: value('pmid'), pmcid: value('pmcid'),
      // Deliberately omit title match keys. An unresolved canonical identifier
      // must stay unresolved rather than becoming a legacy title search.
      title: '', english_title: '', translated_title: '',
      title_key: '', english_title_key: '', translated_title_key: '',
      comment: entry.comment, canonical_identity: entry.identity,
    };
  });
}
export class FeedbackService {
  constructor({ reviewRoot, researchEvaluation, ruleDecision, atomicOptions, requireVersionedRatings = false } = {}) {
    Object.assign(this, { reviewRoot, researchEvaluation, ruleDecision, atomicOptions, requireVersionedRatings });
  }
  async submit(input) {
    if (input.kind === 'research_evaluation') {
      if (!this.researchEvaluation) throw new Error('RESEARCH_EVALUATION_UNAVAILABLE');
      return this.researchEvaluation(input);
    }
    if (input.kind === 'rule_decision') {
      if (!this.ruleDecision) throw new Error('RULE_DECISION_UNAVAILABLE');
      return this.ruleDecision(input);
    }
    return (await this.submitPaperBatch([input]))[0];
  }
  async submitPaperBatch(inputs) {
    if (!Array.isArray(inputs) || inputs.length > 10000) throw new Error('FEEDBACK_BATCH_INVALID');
    return withAtomicJsonLock(canonicalFeedbackPath(this.reviewRoot), async () => {
      const state = await readCanonicalFeedback(this.reviewRoot);
      const receipts = [];
      const current = indexPaperFeedback(state);
      const requests = new Map(state.history.map(entry => [entry.requestId, entry]));
      for (const input of inputs) {
        const { kind, paper, requestId } = input;
        if (!['paper_feedback', 'manual_grade', 'manual_grade_undo'].includes(kind)) throw new Error('FEEDBACK_KIND_INVALID');
        const keys = feedbackIdentity(paper);
        const undo = kind === 'manual_grade_undo';
        const manual = kind === 'manual_grade';
        const direct = undo || (manual && Object.hasOwn(input, 'expectedRevision'));
        if (this.requireVersionedRatings && (!direct || !Object.hasOwn(input, 'expectedRevision'))) {
          throw new Error('RATING_VERSIONED_DECISION_REQUIRED');
        }
        const manualGrade = manual ? String(input.manualGrade || '').trim().toUpperCase() : '';
        if (manual && !GRADE_ORDER.includes(manualGrade)) throw new Error('MANUAL_GRADE_INVALID');
        if (direct && input.expectedRevision !== null && !(Number.isSafeInteger(input.expectedRevision) && input.expectedRevision > 0)) throw new Error('RATING_REVISION_INVALID');
        if (input.reason && !FEEDBACK_REASONS.has(input.reason)) throw new Error('FEEDBACK_REASON_INVALID');
        if (typeof requestId !== 'string' || !/^[a-zA-Z0-9:_-]{1,160}$/.test(requestId)) throw new Error('FEEDBACK_REQUEST_ID_REQUIRED');

        const classification = classifyLiterature(paper);
        const versioned = paper.rating_standard_version === RATING_STANDARD_VERSION;
        const originalFinalGrade = String((versioned ? paper.automatic_grade : paper.final_grade || paper.finalGrade || paper.grade) || '').trim().charAt(0).toUpperCase();
        const withoutBaseline = manual && versioned && !originalFinalGrade;
        const feedback = direct || withoutBaseline ? null : manual ? manualGradeFeedback(originalFinalGrade, manualGrade) : PAPER_FEEDBACK[input.value];
        const value = direct || withoutBaseline ? null : manual ? feedbackValue(feedback) : input.value;
        if (!direct && !withoutBaseline && !Object.hasOwn(PAPER_FEEDBACK, value)) throw new Error('FEEDBACK_VALUE_INVALID');
        const payload = { keys, value, reason: input.reason || '', comment: String(input.comment || '').slice(0, 4000) };
        if (manualGrade) Object.assign(payload, { manual_grade: manualGrade, original_final_grade: direct ? '' : originalFinalGrade });
        const fingerprint = paper.automatic_rating_rules_fingerprint;
        if (manual && versioned && GRADE_ORDER.includes(originalFinalGrade) && /^[a-f0-9]{64}$/.test(fingerprint || '')
          && (!direct || (classification.automaticGrade === originalFinalGrade))) {
          payload.automatic_rating = { grade: originalFinalGrade, standard_version: RATING_STANDARD_VERSION, rules_fingerprint: fingerprint };
        }
        if (direct) {
          Object.assign(payload, {
            rating_action: undo ? 'clear' : 'set', expected_revision: input.expectedRevision,
            delta: payload.automatic_rating ? GRADE_ORDER.indexOf(payload.automatic_rating.grade) - GRADE_ORDER.indexOf(manualGrade) : null,
            rating_evidence: {
              rule_grade: paper.rule_grade || paper.ruleGrade || null,
              semantic_grade: semanticEvidenceGrade(paper) || null,
              provisional_grade: classification.provisionalGrade || null,
              reason: classification.classificationReason,
              standard_version: paper.rating_standard_version || null,
              rules_fingerprint: paper.rating_rules_fingerprint || null,
              automatic_completed: Boolean(classification.automaticGrade),
            },
          });
        }
        const digestPayload = direct ? { kind, manualGrade, expectedRevision: input.expectedRevision, reason: payload.reason, comment: payload.comment } : payload;
        const digest = createHash('sha256').update(JSON.stringify(digestPayload)).digest('hex');
        const duplicate = requests.get(requestId);
        const keySet = new Set(keys);
        const matches = [...current].filter(([, item]) => [...item.keys].some(key => keySet.has(key)));
        if (matches.length > 1) throw new Error('FEEDBACK_IDENTITY_AMBIGUOUS');
        const [identity, previous] = matches[0] || [keys[0], null];
        const receipt = (revision, duplicate = false) => {
          const latest = current.get(identity);
          const decision = latest?.decisions.at(-1);
          const projected = projectPaperRating(paper, { decisionRevision: latest?.revision, manual_grade: decision?.manual_grade,
            rating_basis: latest?.undone?.rating_basis, rating_action: latest?.latestDecision?.rating_action });
          const rating = classifyLiterature(projected);
          return { saved: true, revision, duplicate, decisionRevision: latest?.revision ?? null,
            manualGrade: decision?.manual_grade ?? projected.manual_confirmed_grade ?? null, canUndoRating: Boolean(decision),
            effectiveGrade: rating.needsHumanReview ? null : rating.finalGrade || null, manualReviewPending: rating.needsHumanReview,
            reviewBucket: rating.reviewBucket,
            ...(latest?.latestDecision?.zotero_sync && { zoteroSync:publicZoteroSync(latest.latestDecision.zotero_sync) }) };
        };
        if (duplicate) {
          if (duplicate.digest !== digest || duplicate.identity !== identity) throw new Error('FEEDBACK_REQUEST_CONFLICT');
          receipts.push(receipt(duplicate.revision, true));
          continue;
        }
        if ((direct && input.expectedRevision !== (previous?.revision ?? null)) || (manual && !direct && previous?.direct)) {
          const error = new Error('RATING_REVISION_CONFLICT');
          error.rating = { ...receipt(null), saved: false };
          throw error;
        }
        if (undo && !previous?.decisions.length) {
          if (previous?.latestDecision?.rating_action !== 'clear') throw new Error('RATING_DECISION_NOT_FOUND');
          receipts.push(receipt(previous.revision, true));
          continue;
        }
        if (manual && direct) {
          const previousDecision = previous?.decisions.at(-1);
          const basis = Object.fromEntries(RATING_BASIS_FIELDS.filter(key => paper[key] != null).map(key => [key, paper[key]]));
          if (basis.llm_review) {
            const { llm_review_grade, confidence, needs_human_review, review_reason } = basis.llm_review;
            basis.llm_review = { llm_review_grade, confidence, needs_human_review, review_reason };
          }
          if (basis.semantic_review) {
            const { grade, reason, review_required } = basis.semantic_review;
            basis.semantic_review = { grade, reason, review_required };
          }
          payload.rating_basis = previousDecision?.rating_basis || basis;
          const abstract = typeof paper.abstract === 'string' && paper.abstract.trim() || previousDecision?.abstract;
          if (abstract) payload.abstract = abstract.slice(0, 1400);
          if (previousDecision?.rating_action === 'set') {
            payload.rating_evidence = previousDecision.rating_evidence;
            payload.automatic_rating = previousDecision.automatic_rating;
            payload.delta = payload.automatic_rating
              ? GRADE_ORDER.indexOf(payload.automatic_rating.grade) - GRADE_ORDER.indexOf(manualGrade) : null;
          }
        }
        const entry = {
          ...payload, identity, requestId, digest, revision: state.history.length + 1,
          created_at: new Date().toISOString(), kind, feedback, title: String(paper.title || ''),
          doi: String(paper.doi || paper.DOI || ''), pmid: String(paper.pmid || ''), pmcid: String(paper.pmcid || ''),
          source: input.source === 'legacy_xlsx' ? 'legacy_xlsx' : 'control_center',
          source_row: input.sourceRow || null, ...(input.runId ? { run_id: input.runId } : {}),
        };
        if (direct && input.zoteroSync) {
          const older = previous?.latestDecision?.zotero_sync;
          if (['pending','syncing'].includes(older?.status)) older.status = 'superseded';
          const projected = projectPaperRating(paper, { decisionRevision:entry.revision,
            manual_grade:undo ? null : manualGrade, rating_action:entry.rating_action,
            rating_basis:previous?.decisions.at(-1)?.rating_basis });
          const result = classifyLiterature(projected);
          const grade = result.needsHumanReview ? null : result.finalGrade || null;
          const blocked = result.reviewBucket === 'blocked' || result.classificationReason === 'strict_exclusion'
            || undo && result.classificationReason === 'semantic_stage_failure';
          const { binding, reason } = input.zoteroSync;
          const stop = blocked ? 'delivery_hold' : !grade ? 'no_grade' : !binding ? reason : null;
          entry.zotero_sync = stop ? { status:'blocked', reason:stop, ...(stop === 'not_written' && { grade }) } : { status:'pending', binding, grade };
        }
        state.history.push(entry);
        recordPaperFeedback(current, entry);
        requests.set(requestId, entry);
        receipts.push(direct ? receipt(entry.revision) : { revision: entry.revision, duplicate: false });
      }
      if (receipts.some((receipt) => !receipt.duplicate)) await writeAtomicJson(canonicalFeedbackPath(this.reviewRoot), state, this.atomicOptions);
      return receipts;
    });
  }
  async current() { return currentPaperFeedback(await readCanonicalFeedback(this.reviewRoot)); }
  async reviewOrder(at) {
    const state = await readCanonicalFeedback(this.reviewRoot);
    const current = currentPaperFeedback(state);
    const revision = at ?? state.history.length;
    if (!Number.isInteger(revision) || revision < 0 || revision > state.history.length) throw new Error('REVIEW_ORDER_CHANGED');
    return {
      revision,
      current,
      ordered: revision === state.history.length ? current : currentPaperFeedback({ history: state.history.slice(0, revision) }),
    };
  }
}
