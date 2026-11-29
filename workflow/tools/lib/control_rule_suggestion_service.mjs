import fs from 'node:fs/promises';
import path from 'node:path';
import { readApplicationConfig, applicationConfigPath } from './application_config.mjs';
import { validateRunnerConfigObject } from '../runner/config_loader.mjs';
import { writeAtomicJson, writeAtomicText, withAtomicJsonLock } from './atomic_json.mjs';
import { ruleSuggestionsLogPath, screeningStandardsPath } from './screening_standards_paths.mjs';
import { normalizeRuleForDedup, syncSuggestionsToScreeningStandardsMd } from './screening_standards_rule_suggestions.mjs';
import { suggestionContentIssue, ruleSuggestionContentIssue, parseRuleRevision, ruleRevisionIssue, isActiveRuleSuggestion, normalizeSearchChange } from './unified_pending_rule_suggestions.mjs';
import { applyKeywordModifications, buildPubMedQueryFromKeywordGroups, loadPubMedKeywordGroupsFromConfig } from './literature_config.mjs';

import { ratingSuggestionIssue, readRatingEvidence, requestsHardExclusion } from './rating_feedback_evidence.mjs';
import { canonicalFeedbackPath } from './control_feedback_service.mjs';
import { parseScreeningStandards } from '../stage1/screening_standards_parser.mjs';
import { loadRatingRuleSnapshot } from '../stage1/llm_rule_context.mjs';

const targetOf = (item) => item.target || 'screening_standards.md';
const typeOf = (item) => item.change_type || 'add_rule';
const applicable = (item) => (targetOf(item) === 'screening_standards.md' && ['add_rule', 'add_downgrade_signal', 'delete_rule', 'revise_rule'].includes(typeOf(item)))
  || (targetOf(item) === 'pubmed_pmc_search.json' && ['add_keyword', 'remove_keyword', 'update_keywords'].includes(typeOf(item)));

function exactRuleLine(content, needle) {
  const lines = content.split('\n');
  const indices = lines.flatMap((line, index) => {
    const match = /^\s*[*-]\s+(.+?)\s*\r?$/.exec(line);
    return match && normalizeRuleForDedup(match[1]) === normalizeRuleForDedup(needle) ? [index] : [];
  });
  if (indices.length !== 1) throw new Error('FORMAL_RULE_EXACT_MATCH_REQUIRED');
  return { lines, index: indices[0] };
}

function planMarkdown(content, item, rule, decision) {
  const change = typeOf(item);
  if (item.rating_learning && ['add_rule', 'add_downgrade_signal'].includes(change)) {
    const newline = content.includes('\r\n') ? '\r\n' : '\n';
    const heading = change === 'add_downgrade_signal' ? '## 相对降权' : '## 优先关注';
    const lines = content.split(newline);
    const indices = lines.flatMap((line, index) => line.trim() === heading ? [index] : []);
    if (indices.length > 1) throw new Error('FORMAL_RULE_EXACT_MATCH_REQUIRED');
    if (!indices.length) return content.trimEnd() + newline + newline + heading + newline + '* ' + rule + newline;
    const after = lines.findIndex((line, index) => index > indices[0] && /^##\s+/.test(line));
    lines.splice(after < 0 ? lines.length : after, 0, '* ' + rule);
    return lines.join(newline) + (after < 0 ? newline : '');
  }
  if (['add_rule', 'add_downgrade_signal'].includes(change)) {
    const planned = syncSuggestionsToScreeningStandardsMd(content, [{ rule, source: item.id, type: decision }]).content;
    try { exactRuleLine(planned, rule); } catch { throw new Error('FORMAL_RULE_APPLY_FAILED'); }
    return planned;
  }
  if (change === 'delete_rule') {
    const { lines, index } = exactRuleLine(content, rule);
    lines.splice(index, 1);
    return lines.join('\n');
  }
  const original = parseRuleRevision(item.rule_text || item.suggested_rule);
  if (ruleRevisionIssue(original)) throw new Error('FORMAL_RULE_REVISION_UNCLEAR');
  let replacement = original.after;
  if (decision === 'revised' && rule !== item.rule_text && rule !== item.suggested_rule) {
    const revisedInstruction = parseRuleRevision(rule);
    if (revisedInstruction && (ruleRevisionIssue(revisedInstruction) || normalizeRuleForDedup(revisedInstruction.before) !== normalizeRuleForDedup(original.before))) throw new Error('FORMAL_RULE_REVISION_UNCLEAR');
    replacement = revisedInstruction ? revisedInstruction.after : rule;
  }
  if (suggestionContentIssue(replacement) || /[\r\n\u0000]/.test(replacement)) throw new Error('SUGGESTION_CONTENT_INVALID');
  if (item.rating_learning && parseScreeningStandards(content).hard_excludes.some(({ rule: excluded }) =>
    normalizeRuleForDedup(excluded.replace(/^[-*]\s+/, '')) === normalizeRuleForDedup(original.before))) {
    throw new Error('RATING_RULE_SCOPE_UNSUPPORTED');
  }
  const { lines, index } = exactRuleLine(content, original.before);
  const suffix = lines[index].endsWith('\r') ? '\r' : '';
  lines[index] = lines[index].replace(/^(\s*[*-]\s+).*/, (_, prefix) => `${prefix}${replacement}${suffix}`);
  return lines.join('\n');
}

function planKeywordConfig(content, item, rule) {
  if (typeOf(item) === 'update_keywords') {
    const change = normalizeSearchChange({ ...item, search_change: rule === (item.rule_text || item.suggested_rule) ? item.search_change : null, rule_text: rule });
    if (!change || change.data_source !== 'pubmed_pmc' || change.strategy_id !== 'main' || change.application_boundary !== 'keyword_groups') throw new Error('SEARCH_MUTATION_UNCLEAR');
    const labels = { required: '必含', optional: '可选', negative: '排除' };
    const additions = Object.values(change.additions).flat();
    const all = [...additions, ...change.removals].map(term => term.normalize('NFKC').toLowerCase());
    if (!all.length || new Set(all).size !== all.length) throw new Error('SEARCH_CHANGE_CONFLICT');
    let planned = content;
    for (const [group, terms] of Object.entries(change.additions)) for (const term of terms) planned = planKeywordConfig(planned, { change_type: 'add_keyword' }, `添加${labels[group]}检索词：${term}`);
    for (const term of change.removals) planned = planKeywordConfig(planned, { change_type: 'remove_keyword' }, `移除检索词：${term}`);
    return planned;
  }
  const adding = typeOf(item) === 'add_keyword';
  const match = adding ? /^添加(必含|可选|排除)检索词：(.+)$/.exec(rule) : /^移除检索词：(.+)$/.exec(rule);
  if (!match) throw new Error('SEARCH_MUTATION_UNCLEAR');
  const term = (adding ? match[2] : match[1]).trim();
  if (!term || term.length > 200 || /[\r\n\u0000-\u001f()"']/u.test(term)) throw new Error('SEARCH_TERM_INVALID');
  let config;
  try { config = JSON.parse(content); } catch { throw new Error('SEARCH_CONFIG_INVALID'); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('SEARCH_CONFIG_INVALID');
  const groups = loadPubMedKeywordGroupsFromConfig(config);
  if (!groups.required.length) throw new Error('SEARCH_CONFIG_UNVERIFIED');
  const currentQuery = buildPubMedQueryFromKeywordGroups(groups);
  if (config.query && config.query.trim() !== currentQuery) throw new Error('SEARCH_QUERY_CUSTOM_UNVERIFIED');
  const occurrences = [...groups.required.flat(), ...groups.optional, ...groups.negative].filter((value) => value.toLowerCase() === term.toLowerCase()).length;
  if (adding && occurrences) throw new Error('SEARCH_TERM_ALREADY_PRESENT');
  if (!adding && occurrences !== 1) throw new Error('SEARCH_TERM_EXACT_MATCH_REQUIRED');
  const group = adding && { 必含: 'required', 可选: 'optional', 排除: 'negative' }[match[1]];
  const changes = adding ? { keywords_added: { [group]: [term] } } : { keywords_removed: [term] };
  const next = applyKeywordModifications(groups, changes);
  if (!next.required.length) throw new Error('SEARCH_REQUIRED_TERMS_EMPTY');
  return JSON.stringify({ ...config, keyword_groups: next, query: buildPubMedQueryFromKeywordGroups(next) }, null, 2) + '\n';
}

// A successful accept means the formal owner was changed and verified.
// Unsupported mutation types remain pending and return an explicit error.
export class RuleSuggestionService {
  constructor({ reviewRoot, root, pubmedConfigPath, noFormalRuleApply = false, atomicOptions, env = process.env, configPath } = {}) {
    Object.assign(this, { reviewRoot, root, pubmedConfigPath, noFormalRuleApply, atomicOptions, env, configPath });
  }
  async readLog() {
    try {
      const log = JSON.parse(await fs.readFile(ruleSuggestionsLogPath(this.reviewRoot), 'utf8'));
      if (!Array.isArray(log.suggestions)) throw new Error('SUGGESTION_LOG_INVALID');
      return log;
    } catch (error) { if (error.code === 'ENOENT') return { suggestions: [] }; throw error; }
  }
  async ratingContext() {
    const root = this.root || (this.pubmedConfigPath && path.dirname(path.dirname(this.pubmedConfigPath)));
    const [snapshot, { rows }] = await Promise.all([loadRatingRuleSnapshot({ root, reviewRoot:this.reviewRoot }), readRatingEvidence(this.reviewRoot)]);
    return { fingerprint: snapshot.configInvalid ? null : snapshot.fingerprint, ids: new Set(rows.map(row => row.id)) };
  }
  async list() {
    const { suggestions } = await this.readLog();
    const context = suggestions.some(item => isActiveRuleSuggestion(item) && item.rating_learning) ? await this.ratingContext() : null;
    return suggestions.map((item) => {
      const staleReason = context && isActiveRuleSuggestion(item) ? ratingSuggestionIssue(item, context.fingerprint, context.ids) : item.stale_reason;
      const revision = item.change_type === 'revise_rule' ? parseRuleRevision(item.rule_text || item.suggested_rule) : null;
      return {
        ...item,
        ...(item.change_type === 'revise_rule' ? { revision } : {}),
        content_issue: ruleSuggestionContentIssue(item),
        ...(staleReason ? { stale_reason: staleReason } : {}),
        can_apply: isActiveRuleSuggestion(item) && !staleReason && applicable(item) && !this.noFormalRuleApply && (item.change_type !== 'revise_rule' || !ruleRevisionIssue(revision)),
      };
    });
  }
  async listPending() { return (await this.list()).filter(isActiveRuleSuggestion); }
  async decideWithReceipt(input) { return this.decide(input); }
  async decide({ id, decision, revisedRule = '', humanApproval = false }) {
    if (!['accepted', 'rejected', 'revised'].includes(decision)) throw new Error('SUGGESTION_DECISION_INVALID');
    if (humanApproval !== true) throw new Error('HUMAN_APPROVAL_REQUIRED');
    const logPath = ruleSuggestionsLogPath(this.reviewRoot);
    return withAtomicJsonLock(logPath, async () => {
      const log = await this.readLog();
      const matches = log.suggestions.filter((entry) => (entry.suggestion_id || entry.id) === id);
      if (matches.length !== 1) throw new Error('SUGGESTION_ID_INVALID');
      const suggestion = matches[0];
      if (suggestion.status === decision && (decision !== 'revised' || suggestion.revised_rule === revisedRule)) return { id, status: decision, duplicate: true };
      if (!isActiveRuleSuggestion(suggestion)) throw new Error('SUGGESTION_NOT_PENDING');
      const rule = decision === 'revised' ? revisedRule : suggestion.rule_text || suggestion.suggested_rule;
      if (decision === 'revised' && (typeof revisedRule !== 'string' || !revisedRule.trim() || revisedRule.length > 4000 || /[\r\n\u0000]/.test(revisedRule))) throw new Error('SUGGESTION_RULE_INVALID');
      if (decision !== 'rejected') {
        if (suggestionContentIssue(rule)) throw new Error('SUGGESTION_CONTENT_INVALID');
        if (typeOf(suggestion) === 'revise_rule' && ruleRevisionIssue(parseRuleRevision(suggestion.rule_text || suggestion.suggested_rule))) throw new Error('SUGGESTION_CONTENT_INVALID');
        if (this.noFormalRuleApply) throw new Error('NO_FORMAL_RULE_APPLY');
        if (!applicable(suggestion)) throw new Error('FORMAL_MUTATION_OWNER_UNVERIFIED');
        if (typeof rule !== 'string' || !rule.trim() || rule.length > 4000 || /[\r\n\u0000]/.test(rule)) throw new Error('SUGGESTION_RULE_INVALID');
      }
      let formalPath = decision === 'rejected' ? null : targetOf(suggestion) === 'screening_standards.md'
        ? screeningStandardsPath(this.reviewRoot)
        : this.pubmedConfigPath || (this.root ? path.join(this.root, 'config', 'pubmed_pmc_search.json') : null);
      const configRoot = formalPath ? path.dirname(path.dirname(formalPath)) : this.root;
      const configOptions = { root: configRoot, env: this.env, configPath: this.configPath };
      const canonicalPubmed = formalPath && targetOf(suggestion) === 'pubmed_pmc_search.json' && readApplicationConfig(configOptions);
      if (canonicalPubmed) formalPath = applicationConfigPath(configOptions);
      if (decision !== 'rejected' && !formalPath) throw new Error('FORMAL_MUTATION_OWNER_UNVERIFIED');
      const apply = async () => {
        let before;
        let changed = false;
        if (formalPath) {
          if (suggestion.rating_learning) {
            const context = await this.ratingContext();
            const staleReason = ratingSuggestionIssue(suggestion, context.fingerprint, context.ids);
            if (staleReason) {
              suggestion.stale_reason = staleReason;
              suggestion.status = 'superseded';
              await writeAtomicJson(logPath, log, this.atomicOptions);
              return { id, status:'superseded', application_status:'superseded', formal_rules_modified:false };
            }
            if (requestsHardExclusion(rule) || requestsHardExclusion(parseRuleRevision(rule)?.after || '')) throw new Error('RATING_RULE_SCOPE_UNSUPPORTED');
          }
          before = await fs.readFile(formalPath, 'utf8');
          let plan = targetOf(suggestion) === 'screening_standards.md'
            ? planMarkdown(before, suggestion, rule, decision)
            : planKeywordConfig(canonicalPubmed ? JSON.stringify(JSON.parse(before).pubmed || {}) : before, suggestion, rule);
          if (canonicalPubmed) {
            const candidate = { ...JSON.parse(before), pubmed: JSON.parse(plan) };
            validateRunnerConfigObject(candidate);
            plan = JSON.stringify(candidate, null, 2) + '\n';
          }
          if (plan !== before) {
            await writeAtomicText(`${formalPath}.backup`, before);
            await writeAtomicText(formalPath, plan, this.atomicOptions);
            try { if (await fs.readFile(formalPath, 'utf8') !== plan) throw new Error('FORMAL_MUTATION_VERIFY_FAILED'); }
            catch (error) { await writeAtomicText(formalPath, before); throw error; }
            changed = true;
          }
        }
        suggestion.status = decision;
        delete suggestion.decision_receipt;
        delete suggestion.deferred_revised_rule;
        suggestion.processed_at = new Date().toISOString();
        if (decision === 'revised') suggestion.revised_rule = rule;
        suggestion.decision_history = [...(suggestion.decision_history || []), { decision, at: suggestion.processed_at, human_approval: true, applied: decision !== 'rejected' }];
        try { await writeAtomicJson(logPath, log, this.atomicOptions); }
        catch (error) { if (changed) await writeAtomicText(formalPath, before); throw error; }
        return { id, status: decision, formal_rules_modified: changed, application_status: decision === 'rejected' ? 'rejected' : 'applied' };
      };
      if (!formalPath) return apply();
      return withAtomicJsonLock(formalPath, () => suggestion.rating_learning
        ? withAtomicJsonLock(canonicalFeedbackPath(this.reviewRoot), apply) : apply());
    });
  }
}
