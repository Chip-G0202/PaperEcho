import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  buildPubMedQueryFromKeywordGroups,
  loadPubMedKeywordGroupsFromConfig,
  normalizePubMedKeywordGroups,
} from "../lib/literature_config.mjs";
import {
  getPreferenceLearningConfig,
  understandPreferenceEvaluation,
} from "../lib/preference_learning_support.mjs";
import {
  generateUnifiedPendingRuleSuggestions,
  parseRuleRevision,
  ruleRevisionIssue,
  writeUnifiedPendingRuleSuggestions,
} from "../lib/unified_pending_rule_suggestions.mjs";
import {
  loadRuleSuggestionsLog,
} from "../lib/screening_standards_rule_suggestions.mjs";
import {
  SCREENING_STANDARDS_SOURCE_NAME,
  readScreeningStandardsFile,
  ruleSuggestionsLogPath,
  screeningStandardsDocxPath,
  screeningStandardsPath,
} from "../lib/screening_standards_paths.mjs";
import {
  parseScreeningStandardsDocx,
  processUserSuggestionDecisions,
  readJsonIfExists,
  syncScreeningStandardsDocx,
} from "./screening_standards_docx.mjs";

function emptyAudit({ auditPath, llmConfig = null, pubmedQueryBefore = "", pubmedQueryAfter = "" } = {}) {
  return {
    generated_at: new Date().toISOString(),
    mode: "propose",
    applied: false,
    formal_rules_modified: false,
    pubmed_config_modified: false,
    direct_apply_requires_explicit_config: true,
    evaluation_text_hash: "",
    evaluation_text_excerpt: "",
    proposed_count: 0,
    proposed_changes: [],
    skipped_direct_apply_reason: "",
    partial_failure: false,
    planned_changes: null,
    actual_rule_changes: null,
    actual_keyword_changes: null,
    explicit_marker_found: false,
    preference_learning_architecture: {
      feedback_learning_role: "evidence_and_theme_extraction",
      pending_suggestion_writer: "unified_pending_suggestion_generator",
      pending_used_for_current_grading: false,
    },
    manual_standard_evaluation_architecture: {
      docx_evaluation_default_mode: "propose",
      direct_apply_requires_explicit_config: true,
    },
    evaluation_text_original: "",
    evaluation_processed: false,
    evaluation_cleared: false,
    llm_model: llmConfig?.model || "",
    llm_config_path: llmConfig?.configPath || "",
    llm_api_key_configured: Boolean(llmConfig?.apiKeyConfigured),
    llm_api_key_source: llmConfig?.apiKeyEnvName || "",
    llm_api_key_source_kind: llmConfig?.apiKeyEnvName === "PREFERENCE_LEARNING_API_KEY"
      ? "direct"
      : llmConfig?.apiKeyEnvName === "TITLE_TRANSLATION_API_KEY"
        ? "fallback"
        : "",
    llm_unavailable: false,
    rules_added: [],
    rules_deleted: [],
    rules_changed: [],
    keywords_added: { required: [], optional: [], negative: [] },
    keywords_removed: [],
    negative_keywords_added: [],
    keyword_table_synced: false,
    keyword_table_changed: false,
    keyword_groups_before: null,
    keyword_groups_after: null,
    pubmed_query_before: pubmedQueryBefore,
    pubmed_query_after: pubmedQueryAfter,
    unmapped_feedback: [],
    blockers: [],
    audit_path: auditPath || "",
  };
}

function sameKeywordGroups(a, b) {
  return JSON.stringify(normalizePubMedKeywordGroups(a || {})) === JSON.stringify(normalizePubMedKeywordGroups(b || {}));
}

function syncPubMedConfigFromDocxKeywordTable(filePath, parsedKeywordState, currentConfig = {}, { write = true } = {}) {
  const beforeGroups = loadPubMedKeywordGroupsFromConfig(currentConfig);
  const afterGroups = normalizePubMedKeywordGroups(parsedKeywordState || {});
  const queryBefore = String(currentConfig.query || buildPubMedQueryFromKeywordGroups(beforeGroups));
  const queryAfter = buildPubMedQueryFromKeywordGroups(afterGroups);
  const changed = !sameKeywordGroups(beforeGroups, afterGroups) || queryBefore !== queryAfter;
  if (changed && write) {
    fs.writeFileSync(filePath, `${JSON.stringify({
      ...currentConfig,
      keyword_groups: afterGroups,
      query: queryAfter,
    }, null, 2)}\n`, "utf8");
  }
  return {
    changed,
    keyword_groups_before: beforeGroups,
    keyword_groups_after: afterGroups,
    query_before: queryBefore,
    query_after: queryAfter,
  };
}

function textHash(text) {
  return createHash("sha256").update(String(text || "")).digest("hex");
}

function textExcerpt(text, length = 400) {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, length);
}

function resolveManualStandardEvaluationConfig(config = {}) {
  const mode = String(config.mode || "propose").trim();
  return {
    enabled: config.enabled !== false,
    mode: ["propose", "apply_if_explicit", "direct_apply"].includes(mode) ? mode : "propose",
    allow_direct_apply: Boolean(config.allow_direct_apply),
    clear_evaluation_after_success: Boolean(config.clear_evaluation_after_success),
    no_formal_rule_apply: Boolean(config.no_formal_rule_apply),
    direct_apply_markers: Array.isArray(config.direct_apply_markers)
      ? config.direct_apply_markers.map(String)
      : ["[DIRECT_APPLY]", "DIRECT_APPLY_RULES", "直接应用正式规则"],
  };
}

function hasDirectApplyMarker(text, config) {
  const value = String(text || "");
  return config.direct_apply_markers.some((marker) => marker && value.includes(marker));
}

function buildManualEvaluationSuggestionCandidates(output = {}, { evaluationText = "", generatedAt = new Date().toISOString() } = {}) {
  const candidates = [];
  const revisionIssues = [];
  for (const rule of Array.isArray(output.rules_added) ? output.rules_added : []) {
    candidates.push({
      source: "docx_manual_evaluation",
      target: "screening_standards.md",
      change_type: "add_rule",
      rule_text: rule,
      rationale: "根据研究方向评价提出，待确认。",
      evidence_text_excerpt: textExcerpt(evaluationText),
      confidence: "low",
      risk: "修改正式规则前需人工确认。",
      risk_level: "medium",
      created_at: generatedAt,
    });
  }
  for (const rule of Array.isArray(output.rules_deleted) ? output.rules_deleted : []) {
    candidates.push({
      source: "docx_manual_evaluation",
      target: "screening_standards.md",
      change_type: "delete_rule",
      rule_text: rule,
      rationale: "根据研究方向评价提出删除，待确认。",
      evidence_text_excerpt: textExcerpt(evaluationText),
      confidence: "low",
      risk: "删除规则风险较高，需人工核对。",
      risk_level: "high",
      created_at: generatedAt,
    });
  }
  const revisions = Array.isArray(output.rules_changed) ? output.rules_changed : [];
  const text = (value) => typeof value === "string" ? value.trim() : "";
  for (const [index, rule] of revisions.entries()) {
    const usesPromptFields = rule?.from !== undefined || rule?.to !== undefined;
    const revision = typeof rule === "string" ? parseRuleRevision(rule) : {
      before: text(usesPromptFields ? rule?.from : rule?.before),
      after: text(usesPromptFields ? rule?.to : rule?.after),
    };
    const ruleText = revision ? `将“${revision.before}”修改为“${revision.after}”` : "";
    const parsed = parseRuleRevision(ruleText);
    const issue = ruleRevisionIssue(revision) || (parsed?.before !== revision.before || parsed?.after !== revision.after ? "invalid_rule_revision_format" : null);
    if (issue) {
      revisionIssues.push({ index, reason: issue });
      continue;
    }
    candidates.push({
      source: "docx_manual_evaluation",
      target: "screening_standards.md",
      change_type: "revise_rule",
      rule_text: ruleText,
      rationale: "根据研究方向评价提出修改，待确认。",
      evidence_text_excerpt: textExcerpt(evaluationText),
      confidence: "low",
      risk: "修改正式规则前需人工确认。",
      risk_level: "medium",
      created_at: generatedAt,
    });
  }
  const keywordsAdded = output.keywords_added || {};
  const keywordGroups = { required: "必含", optional: "可选", negative: "排除" };
  for (const [group, values] of Object.entries(keywordsAdded)) {
    for (const value of Array.isArray(values) ? values.flat() : []) {
      candidates.push({
        source: "docx_manual_evaluation",
        target: "pubmed_pmc_search.json",
        change_type: "add_keyword",
        rule_text: `添加${keywordGroups[group] || "其他"}检索词：${value}`,
        rationale: "根据研究方向评价提出检索词调整，待确认。",
        evidence_text_excerpt: textExcerpt(evaluationText),
        confidence: "low",
        risk: "检索词变更会影响检索范围。",
        risk_level: "high",
        created_at: generatedAt,
      });
    }
  }
  for (const value of Array.isArray(output.keywords_removed) ? output.keywords_removed : []) {
    candidates.push({
      source: "docx_manual_evaluation",
      target: "pubmed_pmc_search.json",
      change_type: "remove_keyword",
      rule_text: `移除检索词：${value}`,
      rationale: "根据研究方向评价提出移除检索词，待确认。",
      evidence_text_excerpt: textExcerpt(evaluationText),
      confidence: "low",
      risk: "检索词变更会影响检索范围。",
      risk_level: "high",
      created_at: generatedAt,
    });
  }
  for (const value of Array.isArray(output.negative_keywords_added) ? output.negative_keywords_added : []) {
    candidates.push({
      source: "docx_manual_evaluation",
      target: "pubmed_pmc_search.json",
      change_type: "add_keyword",
      rule_text: `添加排除检索词：${value}`,
      rationale: "根据研究方向评价提出添加排除词，待确认。",
      evidence_text_excerpt: textExcerpt(evaluationText),
      confidence: "low",
      risk: "检索词变更会影响检索范围。",
      risk_level: "high",
      created_at: generatedAt,
    });
  }
  return { candidates, revisionIssues };
}

async function writeAudit(filePath, audit) {
  if (!filePath) return;
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  let history = [];
  try {
    const previous = JSON.parse(await fs.promises.readFile(filePath, "utf8"));
    history = Array.isArray(previous.history) ? previous.history : [];
    const { history: _history, ...previousSnapshot } = previous;
    if (Object.keys(previousSnapshot).length) history.push(previousSnapshot);
  } catch {}
  await fs.promises.writeFile(filePath, `${JSON.stringify({ ...audit, history }, null, 2)}\n`, "utf8");
}

// DOCX remains an input adapter; both inputs execute the same evaluation core.
export async function processManualStandardEvaluation(options = {}) {
  return processResearchEvaluationInput(options);
}

export async function processResearchEvaluation(text, options = {}) {
  if (typeof text !== 'string' || !text.trim() || text.length > 20000) throw new Error('EVALUATION_TEXT_INVALID');
  return processResearchEvaluationInput({
    ...options, evaluationText: text.trim(),
    manualStandardEvaluationConfig: { ...options.manualStandardEvaluationConfig, mode: 'propose', allow_direct_apply: false },
  });
}

async function processResearchEvaluationInput({
  reviewRoot,
  pubmedConfigPath,
  auditPath,
  llmClient = null,
  llmRuntime = null,
  manualStandardEvaluationConfig = {},
  evaluationText = null,
  configEnv = process.env,
  prepareOnly = false,
} = {}) {
  const mdPath = screeningStandardsPath(reviewRoot);
  const docxPath = screeningStandardsDocxPath(reviewRoot);
  let pubmedConfig = readJsonIfExists(pubmedConfigPath, { env: configEnv });
  const pubmedQueryBefore = String(pubmedConfig.query || buildPubMedQueryFromKeywordGroups(loadPubMedKeywordGroupsFromConfig(pubmedConfig)));
  const llmConfig = llmRuntime || getPreferenceLearningConfig();
  const audit = emptyAudit({ auditPath, llmConfig, pubmedQueryBefore, pubmedQueryAfter: pubmedQueryBefore });
  const modeConfig = resolveManualStandardEvaluationConfig(manualStandardEvaluationConfig);
  audit.mode = modeConfig.mode;
  audit.no_formal_rule_apply = modeConfig.no_formal_rule_apply;
  audit.formal_writes_allowed = false;

  let parsed;
  try {
    if (evaluationText !== null) {
      parsed = {
        evaluation_text: evaluationText,
        rules_text: prepareOnly ? await fs.promises.readFile(mdPath, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; }) : (await readScreeningStandardsFile(reviewRoot, { normalize:false })).content,
        keyword_state: loadPubMedKeywordGroupsFromConfig(pubmedConfig),
        suggestions_table: [],
      };
    } else {
    if (!fs.existsSync(docxPath)) {
      await syncScreeningStandardsDocx(reviewRoot, { pubmedConfigPath });
    }
    parsed = await parseScreeningStandardsDocx(docxPath);
    }
  } catch (error) {
    audit.blockers.push("docx_unreadable");
    audit.error = String(error?.message || error);
    await writeAudit(auditPath, audit);
    return audit;
  }

  const explicitMarkerFound = hasDirectApplyMarker(parsed.evaluation_text, modeConfig);
  audit.explicit_marker_found = explicitMarkerFound;
  const directApplyRequested = modeConfig.mode === "direct_apply"
    || (modeConfig.mode === "apply_if_explicit" && explicitMarkerFound);
  const keywordTableSync = syncPubMedConfigFromDocxKeywordTable(pubmedConfigPath, parsed.keyword_state, pubmedConfig, { write:false });
  pubmedConfig = {
    ...pubmedConfig,
    keyword_groups: keywordTableSync.keyword_groups_after,
    query: keywordTableSync.query_after,
  };
  Object.assign(audit, {
    keyword_table_synced: true,
    keyword_table_changed: false,
    keyword_groups_before: keywordTableSync.keyword_groups_before,
    keyword_groups_after: keywordTableSync.keyword_groups_after,
    pubmed_query_after: pubmedQueryBefore,
    pubmed_config_modified: false,
  });

  // Process user suggestion decisions from docx
  const resolvedSuggestionsLogPath = ruleSuggestionsLogPath(reviewRoot);
  let userDecisionResult = { decisions: [], log: null };
  try {
    userDecisionResult = await processUserSuggestionDecisions(parsed, { reviewRoot, logPath: resolvedSuggestionsLogPath, pubmedConfigPath, noFormalRuleApply: modeConfig.no_formal_rule_apply });
    audit.suggestion_decision_receipts = userDecisionResult.receipts || [];
  } catch (err) {
    audit.suggestions_decision_error = String(err?.message || err);
  }

  audit.evaluation_text_original = parsed.evaluation_text;
  audit.evaluation_text_hash = textHash(parsed.evaluation_text);
  audit.evaluation_text_excerpt = textExcerpt(parsed.evaluation_text);
  if (!parsed.evaluation_text) {
    audit.blockers.push("no_evaluation_input");
    await writeAudit(auditPath, audit);
    return audit;
  }

  if (!modeConfig.enabled) {
    audit.blockers.push("manual_standard_evaluation_disabled");
    await writeAudit(auditPath, audit);
    return audit;
  }

  if (directApplyRequested && !modeConfig.no_formal_rule_apply) {
    audit.skipped_direct_apply_reason = modeConfig.allow_direct_apply ? "suggestion_approval_required" : "allow_direct_apply_false";
  }
  const llm = await understandPreferenceEvaluation({
    evaluation_text: parsed.evaluation_text,
    current_rules: parsed.rules_text,
    current_keywords: keywordTableSync.keyword_groups_after,
    current_pubmed_query: keywordTableSync.query_after,
  }, { runtime: llmConfig, llmClient });

  if (!llm.ok) {
    audit.blockers.push(llm.blocker || "llm_unavailable");
    audit.llm_unavailable = llm.blocker === "llm_unavailable" || llm.blocker === "missing_preference_learning_api_key";
    audit.llm_validation_reason = llm.validation_reason || "";
    audit.llm_error = llm.error || "";
    audit.llm_output = llm.output;
    await writeAudit(auditPath, audit);
    return audit;
  }

  const output = llm.output;
  const generatedAt = audit.generated_at;
  const { candidates: proposedChanges, revisionIssues } = buildManualEvaluationSuggestionCandidates(output, {
    evaluationText: parsed.evaluation_text,
    generatedAt,
  });
  const hasOnlyInvalidRevisions = revisionIssues.length > 0 && proposedChanges.length === 0;
  if (prepareOnly) return { evaluation_processed: !hasOnlyInvalidRevisions, proposed_changes: proposedChanges, rule_revision_issues: revisionIssues };
  audit.parsed_result = output;
  audit.llm_output = output;
  audit.llm_raw_text = llm.raw_text || "";
  audit.proposed_changes = proposedChanges;
  audit.proposed_count = proposedChanges.length;
  if (revisionIssues.length) audit.rule_revision_issues = revisionIssues;
  if (hasOnlyInvalidRevisions) {
    audit.blockers.push("incomplete_rule_revisions");
    await writeAudit(auditPath, audit);
    return audit;
  }
  const clearEvaluation = modeConfig.clear_evaluation_after_success && revisionIssues.length === 0;
  audit.planned_changes = {
    rules_added: output.rules_added || [],
    rules_deleted: output.rules_deleted || [],
    rules_changed: output.rules_changed || [],
    keywords_added: output.keywords_added || { required: [], optional: [], negative: [] },
    keywords_removed: output.keywords_removed || [],
    negative_keywords_added: output.negative_keywords_added || [],
  };

  const existingLog = await loadRuleSuggestionsLog(resolvedSuggestionsLogPath);
  const unified = generateUnifiedPendingRuleSuggestions({
    manualEvaluationCandidates: proposedChanges,
    existingSuggestionsLog: existingLog,
    generatedAt,
  });
  await writeUnifiedPendingRuleSuggestions(resolvedSuggestionsLogPath, unified.log);
  if (evaluationText === null) await syncScreeningStandardsDocx(reviewRoot, {
    pubmedConfigPath,
    evaluationText: clearEvaluation ? "" : parsed.evaluation_text,
    suggestionsLogPath: resolvedSuggestionsLogPath,
  });
  Object.assign(audit, {
    evaluation_processed: true,
    evaluation_cleared: clearEvaluation,
    applied: false,
    formal_rules_modified: false,
    pubmed_config_modified: false,
    skipped_direct_apply_reason: modeConfig.no_formal_rule_apply && directApplyRequested ? "no_formal_rule_apply" : audit.skipped_direct_apply_reason || "mode_propose",
    no_formal_rule_apply: modeConfig.no_formal_rule_apply,
    planned_but_not_applied: Boolean(modeConfig.no_formal_rule_apply && directApplyRequested),
    formal_writes_blocked_count: modeConfig.no_formal_rule_apply && directApplyRequested ? 1 : 0,
    suggestions_log_path: resolvedSuggestionsLogPath,
    suggestions_appended: unified.added_count,
    suggestions_merged_duplicate: unified.merged_duplicate_count,
    suggestions_rejected_duplicate_skipped: unified.rejected_duplicate_skipped_count,
    rules_added: output.rules_added,
    rules_deleted: output.rules_deleted,
    rules_changed: output.rules_changed,
    keywords_added: output.keywords_added,
    keywords_removed: output.keywords_removed,
    negative_keywords_added: output.negative_keywords_added,
    unmapped_feedback: output.unmapped_feedback,
  });
  await writeAudit(auditPath, audit);
  return audit;
}

export async function applyScreeningStandardsLearningUpdate(reviewRoot, _audit = {}, { mode = "feedback_learning_disabled", noFormalRuleApply = false } = {}) {
  return {
    path: screeningStandardsPath(reviewRoot),
    loaded: false,
    created: false,
    cleaned: false,
    used_as_primary_rationale_source: true,
    change_markup_applied: false,
    additions_count: 0,
    deletions_count: 0,
    docx_path: screeningStandardsDocxPath(reviewRoot),
    docx_snapshot_path: "",
    docx_synced: false,
    source_name: SCREENING_STANDARDS_SOURCE_NAME,
    feedback_learning_can_modify_formal_rules: false,
    apply_screening_standards_learning_update_called: false,
    apply_screening_standards_learning_update_mode: mode,
    no_formal_rule_apply: Boolean(noFormalRuleApply),
    planned_but_not_applied: Boolean(noFormalRuleApply),
    formal_files_modified: false,
    skipped_reason: noFormalRuleApply ? "no_formal_rule_apply" : "feedback_learning_cannot_modify_formal_rules",
  };
}
