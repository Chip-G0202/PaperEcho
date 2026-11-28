import { loadWorkflowRules } from "../lib/literature_config.mjs";
import { normalizeGradeLetter, LABELS, RATING_STANDARD_VERSION } from "../lib/grade_primitives.mjs";
import { normalizeIdentifier, normalizeTitleForDedupe as normTitle } from "../lib/dedupe_key.mjs";


// Stage 1 semantic grade synthesis helpers.

const GRADE_NUMERIC = { A: 1, B: 2, C: 3, D: 4 };
const NUMERIC_TO_GRADE = { 1: "A", 2: "B", 3: "C", 4: "D" };

export function buildFeedbackIndex(signals = []) {
  const index = new Map();
  for (const sig of signals) {
    const feedback = String(sig.feedback || "").trim().toLowerCase();
    let direction = "ignored";
    if (feedback === "keep" || feedback === "upgrade") direction = "positive";
    else if (feedback === "drop" || feedback === "downgrade") direction = "negative";
    if (direction === "ignored") continue;
    const entry = {
      direction,
      title: sig.english_title || "",
      title_translation: sig.title_translation || sig.titleContext || "",
    };
    const itemKey = String(sig.itemKey || sig.item_key || "").trim();
    if (itemKey) index.set(`key:${itemKey}`, entry);
    const doi = normalizeIdentifier(sig.doi || sig.DOI);
    if (doi) index.set(`doi:${doi}`, entry);
    const enKey = normTitle(sig.english_title || "");
    if (enKey) index.set(`title:${enKey}`, entry);
    const zhKey = normTitle(sig.title_translation || "");
    if (zhKey && zhKey !== enKey) index.set(`title:${zhKey}`, entry);
  }
  return index;
}

export function deriveSemanticGradeFromFeedbackMatches({
  searchResults = [],
  feedbackIndex = new Map(),
  ruleGrade = "",
} = {}) {
  const ruleNum = GRADE_NUMERIC[ruleGrade];
  if (!ruleNum) {
    return { semanticGrade: "", semanticReason: "", matchedFeedbackCount: 0, skippedReason: "invalid_rule_grade" };
  }
  if (!feedbackIndex.size) {
    return { semanticGrade: "", semanticReason: "", matchedFeedbackCount: 0, skippedReason: "no_feedback_index" };
  }

  const matchedEntries = [];
  const seenKeys = new Set();

  for (const result of searchResults) {
    const score = Number(result.score || 0);
    let matchedEntry = null;

    const rItemKey = String(result.item_key || result.itemKey || "").trim();
    if (rItemKey) {
      matchedEntry = feedbackIndex.get(`key:${rItemKey}`);
    }
    if (!matchedEntry) {
      const rDoi = normalizeIdentifier(result.doi || result.DOI);
      if (rDoi) {
        matchedEntry = feedbackIndex.get(`doi:${rDoi}`);
      }
    }
    if (!matchedEntry) {
      const rTitle = normTitle(result.title || "");
      if (rTitle) {
        matchedEntry = feedbackIndex.get(`title:${rTitle}`);
      }
    }

    if (!matchedEntry) continue;

    const dedupeKey = `${matchedEntry.direction}:${matchedEntry.title}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    matchedEntries.push({
      direction: matchedEntry.direction,
      score,
      title: result.title || "",
    });
  }

  if (matchedEntries.length === 0) {
    return { semanticGrade: "", semanticReason: "", matchedFeedbackCount: 0, skippedReason: "no_feedback_match" };
  }

  let adjustment = 0;
  const reasons = [];
  for (const entry of matchedEntries) {
    const weight = entry.score >= 0.5 ? 1 : 0.5;
    if (entry.direction === "positive") {
      adjustment -= weight;
      reasons.push(`+${entry.title.slice(0, 60)}`);
    } else if (entry.direction === "negative") {
      adjustment += weight;
      reasons.push(`-${entry.title.slice(0, 60)}`);
    }
  }

  const roundedAdj = Math.round(adjustment);
  if (roundedAdj === 0) {
    return {
      semanticGrade: "",
      semanticReason: `混合反馈(${matchedEntries.length}条匹配)，不调整`,
      matchedFeedbackCount: matchedEntries.length,
      skippedReason: "neutral_feedback",
    };
  }

  const newNum = Math.max(1, Math.min(4, ruleNum + roundedAdj));
  const semanticGrade = NUMERIC_TO_GRADE[newNum];
  const direction = roundedAdj > 0 ? "下调" : "上调";
  const semanticReason = `语义复审${direction}(${matchedEntries.length}条反馈匹配): ${reasons.slice(0, 3).join("; ")}`;

  return { semanticGrade, semanticReason, matchedFeedbackCount: matchedEntries.length, skippedReason: "" };
}


/**
 * Derive semantic grade purely from current research standards (no feedback dependency).
 * Uses review-workflow-rules.json research_focus term lists + optional auxiliary evidence to evaluate
 * whether an item aligns with the current research direction.
 */
export function deriveSemanticGradeFromStandards({
  item = {},
  ruleGrade = "",
  searchResults = [],
  researchFocus = null,
} = {}) {
  const focus = researchFocus || loadWorkflowRules().config?.triage?.research_focus || {};
  const text = [
    item.title,
    item.abstract,
    item.summary,
    item.abstractText,
  ].filter(Boolean).join(" ").toLowerCase();

  const exposureTerms = focus.core_exposure_terms || [];
  const biologyTerms = focus.core_biology_terms || [];
  const mechanismTerms = focus.mechanism_terms || [];

  function countHits(terms) {
    let hits = 0;
    for (const t of terms) {
      if (text.includes(String(t).toLowerCase())) hits++;
    }
    return hits;
  }

  const exposureHits = countHits(exposureTerms);
  const biologyHits = countHits(biologyTerms);
  const mechanismHits = countHits(mechanismTerms);

  // Also check caller-supplied auxiliary evidence.
  let searchEvidence = 0;
  if (searchResults.length > 0) {
    for (const r of searchResults) {
      const rText = String(r.title || "").toLowerCase();
      const rExposure = exposureTerms.some((t) => rText.includes(String(t).toLowerCase()));
      const rBiology = biologyTerms.some((t) => rText.includes(String(t).toLowerCase()));
      if (rExposure && rBiology) searchEvidence += 2;
      else if (rBiology) searchEvidence += 1;
    }
  }

  const strongUpgrade = (exposureHits >= 1 && biologyHits >= 2) || (biologyHits >= 3 && mechanismHits >= 1);
  const mediumUpgrade = biologyHits >= 2 || (exposureHits >= 1 && biologyHits >= 1);

  const ruleNum = GRADE_NUMERIC[ruleGrade];
  if (!ruleNum) {
    return { semanticGrade: ruleGrade, semanticReason: "invalid_rule_grade", semanticConfidence: 0, semanticSource: "standards" };
  }

  let adjustment = 0;
  const reasons = [];

  if (strongUpgrade) {
    adjustment = -1;
    reasons.push("\u547d\u4e2d\u6838\u5fc3\u7814\u7a76\u6807\u51c6(exposure=" + exposureHits + ", biology=" + biologyHits + ", mechanism=" + mechanismHits + ")");
  } else if (mediumUpgrade) {
    adjustment = -1;
    reasons.push("\u90e8\u5206\u547d\u4e2d\u7814\u7a76\u6807\u51c6(biology=" + biologyHits + ", exposure=" + exposureHits + ")");
  } else {
    // No positive signal is NOT a downgrade reason.
    // Insufficient evidence: keep rule grade with low confidence.
    if (searchEvidence > 0) {
      reasons.push("\u8bcd\u8868\u547d\u4e2d\u4e0d\u8db3\uff0c\u4f46\u8bed\u4e49\u90bb\u5c45\u6709" + searchEvidence + "\u6761\u76f8\u5173\u8bc1\u636e\uff0c\u4fdd\u6301\u89c4\u5219\u7b49\u7ea7");
    } else {
      reasons.push("\u8bcd\u8868\u8bc1\u636e\u4e0d\u8db3\uff0c\u4fdd\u6301\u89c4\u5219\u7b49\u7ea7");
    }
  }

  const newNum = Math.max(1, Math.min(4, ruleNum + adjustment));
  const semanticGrade = NUMERIC_TO_GRADE[newNum] || ruleGrade;

  const confidence = Math.min(1, (exposureHits + biologyHits + mechanismHits + searchEvidence) / 6);
  return {
    semanticGrade,
    semanticReason: reasons.join("; "),
    semanticConfidence: Math.round(confidence * 100) / 100,
    semanticSource: searchResults.length > 0 ? "standards_with_auxiliary_evidence" : "standards",
  };
}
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
