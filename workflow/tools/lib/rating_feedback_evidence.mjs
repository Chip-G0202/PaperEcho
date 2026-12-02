import { createHash } from 'node:crypto';
import { currentPaperFeedback, readCanonicalFeedback } from './control_feedback_service.mjs';

const SCORES = { A: 4, B: 3, C: 2, D: 1 };
const grade = value => Object.hasOwn(SCORES, value) ? value : null;
const text = (value, max) => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
export const ratingEvidenceKey = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function buildRatingFeedbackEvidence(state) {
  return currentPaperFeedback(state).filter(entry => entry.kind === 'manual_grade' && grade(entry.manual_grade)).map(entry => {
    const basis = entry.rating_evidence || {};
    const snapshot = entry.automatic_rating;
    const verified = snapshot?.standard_version && /^[a-f0-9]{64}$/.test(snapshot.rules_fingerprint || '')
      && basis.automatic_completed !== false;
    const automatic = verified ? grade(snapshot.grade) : null;
    const human = grade(entry.manual_grade);
    const paperId = ratingEvidenceKey(entry.identity);
    return {
      eligible_for_learning: entry.rating_action === 'set' || Boolean(verified),
      id: `${paperId}:${entry.revision}:${entry.decisionRevision}`,
      paper_id: paperId,
      identity_keys: entry.keys,
      revision: entry.revision,
      decision_revision: entry.decisionRevision,
      title: text(entry.title, 1000),
      abstract: text(entry.abstract, 1400),
      automatic_grade: automatic,
      automatic_completed: basis.automatic_completed ?? (automatic ? true : null),
      human_grade: human,
      delta: automatic ? SCORES[human] - SCORES[automatic] : null,
      rule_grade: grade(basis.rule_grade),
      semantic_grade: grade(basis.semantic_grade),
      provisional_grade: grade(basis.provisional_grade),
      rating_reason: text(basis.reason, 240),
      semantic_reason: text(entry.rating_basis?.semantic_reason || entry.rating_basis?.semantic_review?.reason, 500),
      standard_version: snapshot?.standard_version || basis.standard_version || null,
      rules_fingerprint: (automatic ? snapshot.rules_fingerprint : basis.rules_fingerprint) || null,
      user_reason: text(entry.reason, 80),
      user_comment: text(entry.comment, 700),
      source: text(entry.source, 40),
      recorded_at: text(entry.created_at, 48),
    };
  });
}

export async function readRatingEvidence(reviewRoot) {
  const state = await readCanonicalFeedback(reviewRoot);
  return { rows: buildRatingFeedbackEvidence(state), undoCount: state.history.filter(entry => entry.kind === 'manual_grade_undo').length };
}

export const requestsHardExclusion = value => /严格排除|硬排除|一律排除|禁止纳入|永久排除|自动排除|^\s*排除|\b(?:always exclude|hard exclusion|never include|must exclude|exclude all)\b/i.test(value);

export function ratingSuggestionIssue(item, fingerprint, activeIds) {
  if (!item.rating_learning) return '';
  if (item.rating_learning.rules_fingerprint !== fingerprint) return 'rating_rules_changed';
  const refs = [...(item.rating_learning.support || []), ...(item.rating_learning.counterexamples || [])];
  if (!item.rating_learning.support?.length || refs.some(ref => !activeIds.has(ref.id))) return 'rating_feedback_changed';
  return '';
}
