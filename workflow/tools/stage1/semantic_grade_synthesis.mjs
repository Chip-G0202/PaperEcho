import { LABELS, RATING_STANDARD_VERSION } from "../lib/grade_primitives.mjs";

const GRADE_NUMERIC = { A: 1, B: 2, C: 3, D: 4 };

// D is an exclusion boundary. Classification does not grant writeback/export
// eligibility and never turns a raw Stage1 hold into a user-facing task.
function decisionGrade(value) {
  const raw = String(value ?? '').trim();
  if (/^[ABCD]$/i.test(raw)) return raw.toUpperCase();
  return Object.entries(LABELS).find(([, label]) => label === raw)?.[0] || '';
}
export function semanticEvidenceGrade(item = {}) {
  for (const value of [item.llm_review?.llm_review_grade, item.llm_review_grade, item.llmReviewGrade, item.semantic_grade, item.semanticGrade, item.semantic_review?.grade, item.semanticPreference?.grade]) {
    const grade = decisionGrade(value);
    if (grade) return grade;
  }
  return '';
}
function classifyCurrentLiterature(item, semanticStageStatus) {
  const rule = decisionGrade(item.rule_grade);
  const semantic = semanticEvidenceGrade(item);
  const human = decisionGrade(item.manual_confirmed_grade
    || (['manual_abc', 'manual_d'].includes(item.manual_review_state) ? item.final_grade || item.grade : ''));
  const status = item.semantic_stage_status || semanticStageStatus;
  const provisional = rule || semantic;
  const result = (reason, reviewBucket, finalGrade = '', automaticGrade = '', provisionalGrade = '') => ({
    classificationReason: reason, reviewBucket, finalGrade, automaticGrade, provisionalGrade,
    needsHumanReview: reviewBucket === 'manual',
    disagreementType: reviewBucket === 'manual' ? reason : '',
  });
  if (item.strict_exclusion_rule) return result('strict_exclusion', 'excluded', human, item.automatic_grade || '');
  if (item.rating_config_invalid || item.journal_quality_excluded || item.integrity_status === 'retraction') return result('independent_delivery_hold', 'blocked', human, item.automatic_grade || '');
  if (human) return result('canonical_manual', human === 'D' ? 'excluded' : 'feedback', human, item.automatic_grade || '');
  if (item.review_required === true || item.reviewRequired === true || item.semantic_review?.review_required === true)
    return result('explicit_manual_request', 'manual', '', '', provisional);
  if (status === 'failed') return result('semantic_stage_failure', 'blocked', '', '', rule);
  if (status === 'disabled' && rule)
    return result('rule_only', rule === 'D' ? 'excluded' : 'feedback', rule, rule);
  if (status === 'insufficient' || item.llm_review?.review_reason || item.llm_review?.needs_human_review === true)
    return result('semantic_evidence_insufficient', 'manual', '', '', provisional);
  if (status === 'missing') return result('semantic_unavailable', 'manual', '', '', rule);
  if (!semantic) return result(status || 'semantic_stage_unverified', 'blocked', '', '', rule);
  if (rule && semantic !== rule) return result('grade_disagreement', 'manual', '', '', rule);
  const confidence = item.llm_review?.confidence;
  if (confidence === 'low') return result('low_confidence_evidence', 'manual', '', '', provisional);
  return result(rule ? 'consensus' : 'semantic_only', semantic === 'D' ? 'excluded' : 'feedback', semantic, semantic);
}

export function classifyLiterature(item = {}, { semanticStageStatus } = {}) {
  item ||= {};
  if (item.rating_standard_version === RATING_STANDARD_VERSION) return classifyCurrentLiterature(item, semanticStageStatus);
  const rule = decisionGrade(item.rule_grade || item.ruleGrade || item.original_grade || item.initial_grade || item.grade || item.final_grade);
  const semantic = semanticEvidenceGrade(item);
  const confirmed = decisionGrade(item.manual_confirmed_grade || (['manual_abc','manual_d'].includes(item.manual_review_state) ? item.final_grade || item.grade : ''));
  const result = (finalGrade, reviewBucket, classificationReason, disagreementType = '') => ({ finalGrade, reviewBucket, classificationReason, needsHumanReview: reviewBucket === 'manual', disagreementType });
  if (item.manual_rating_revision && item.strict_exclusion_rule) return result(confirmed, 'excluded', 'strict_exclusion');
  if (item.manual_rating_revision && (item.rating_config_invalid || item.journal_quality_excluded || item.integrity_status === 'retraction')) {
    return result(confirmed, 'blocked', 'independent_delivery_hold');
  }
  if (confirmed) return result(confirmed, confirmed === 'D' ? 'excluded' : 'feedback', 'canonical_manual');
  const stageStatus = item.semantic_stage_status || semanticStageStatus;
  if (stageStatus === 'failed' || item.semantic_source === 'llm_title_review_failed') return result(rule, null, 'semantic_stage_failure');
  if (!rule) return result('', null, 'invalid_rule_grade');
  // review_required is an independent upstream hold. Derived queue/LLM booleans
  // cannot veto a complete consensus or an automatic semantic-D exclusion.
  const explicitRequest = item.review_required === true || item.reviewRequired === true || item.semantic_review?.review_required === true;
  if (explicitRequest) return result(rule, 'manual', 'explicit_manual_request', 'llm_requested_review');
  if (!semantic) {
    if (stageStatus === 'completed' || item.semantic_source === 'llm_title_review_missing') return result(rule, 'manual', 'semantic_unavailable', 'semantic_unavailable');
    if (!(item.review_consensus_required === true && item.manual_review_state === 'pending') && (item.needs_human_review === true || item.needsHumanReview === true)) return result(rule, 'manual', 'semantic_unavailable', 'semantic_unavailable');
    return result(rule, null, 'semantic_stage_unverified');
  }
  if (semantic === 'D') return result('D', 'excluded', rule === 'D' ? 'double_d' : 'semantic_d_exclusion');
  if (rule === semantic) return result(rule, 'feedback', 'consensus');
  if (item.llm_review?.confidence === 'low') return result(rule, 'manual', 'low_confidence_conflict', 'llm_low_confidence_conflict');
  if (rule === 'D') return result(rule, 'manual', 'exclusion_conflict', 'semantic_upgrade_review');
  if ((rule === 'A' && semantic === 'C') || (rule === 'C' && semantic === 'A')) return result(rule, 'manual', 'large_grade_gap', 'semantic_major_divergence');
  return result(rule, 'manual', 'grade_disagreement', `semantic_${GRADE_NUMERIC[semantic] < GRADE_NUMERIC[rule] ? 'upgrade' : 'downgrade'}_review`);
}

// Recompute derived fields on owned runtime objects or read-only copies, never
// rewrite historical artifacts just to update queue membership.
export function projectLiteratureClassification(item, context = {}) {
  const decision = classifyLiterature(item, context);
  const projected = { ...item, final_grade: decision.finalGrade, grade: decision.finalGrade,
    needs_human_review: decision.needsHumanReview, disagreement_type: decision.disagreementType,
    classification_reason: decision.classificationReason, review_consensus_required: false };
  if (item.rating_standard_version === RATING_STANDARD_VERSION) {
    projected.automatic_grade = decision.automaticGrade;
    projected.automatic_rating_rules_fingerprint = decision.automaticGrade
      ? item.automatic_rating_rules_fingerprint || (decision.classificationReason === 'canonical_manual' ? '' : item.rating_rules_fingerprint || '')
      : '';
    projected.provisional_grade = decision.provisionalGrade;
    projected.rating_status = decision.classificationReason;
    if (decision.classificationReason === 'canonical_manual') {
      projected.manual_confirmed_grade = decision.finalGrade;
      projected.manual_review_state = decision.finalGrade === 'D' ? 'manual_d' : 'manual_abc';
    } else if (decision.needsHumanReview) projected.manual_review_state = 'pending';
    else if (projected.manual_review_state === 'pending' || projected.manual_review_state === 'auto_d') delete projected.manual_review_state;
    return projected;
  }
  if (decision.classificationReason === 'canonical_manual') {
    projected.manual_confirmed_grade = decision.finalGrade;
    projected.manual_review_state = decision.finalGrade === 'D' ? 'manual_d' : 'manual_abc';
  } else if (decision.reviewBucket === 'manual') {
    projected.manual_review_state = 'pending'; projected.pre_llm_skip_writeback = true;
  } else if (decision.reviewBucket === 'excluded') {
    projected.manual_review_state = 'auto_d'; projected.pre_llm_skip_writeback = true;
  } else if (decision.reviewBucket === 'feedback' && ['pending','auto_d'].includes(item.manual_review_state)) {
    delete projected.manual_review_state;
    if (!item.pre_llm_zotero_existing_duplicate) delete projected.pre_llm_skip_writeback;
  }
  return projected;
}

export function synthesizeFinalGrade({ ruleGrade, semanticGrade, semanticStageStatus = 'completed' } = {}) {
  const { finalGrade, needsHumanReview, disagreementType } = classifyLiterature({ rule_grade: ruleGrade, semantic_grade: semanticGrade }, { semanticStageStatus });
  return { finalGrade, needsHumanReview, disagreementType };
}

export function synthesizeLlmReview({ ruleGrade, llmGrade, confidence, llmNeedsHumanReview, semanticStageStatus = 'completed' }) {
  const { finalGrade, needsHumanReview, disagreementType } = classifyLiterature({ rule_grade: ruleGrade, llm_review: { llm_review_grade: llmGrade, confidence, needs_human_review: llmNeedsHumanReview } }, { semanticStageStatus });
  return { finalGrade, needsHumanReview, disagreementType };
}

export function isManualReviewEligible(item = {}, context = {}) {
  return classifyLiterature(item, context).reviewBucket === 'manual';
}
