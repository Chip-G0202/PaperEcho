import fs from "node:fs";
import { writeUnifiedPendingRuleSuggestions } from './unified_pending_rule_suggestions.mjs';

export function normalizeRuleForDedup(rule) {
  return String(rule || "").toLowerCase().replace(/[\s\u3000]+/g, " ").replace(/[.,;:·。、；：]+$/g, "").trim();
}

export async function loadRuleSuggestionsLog(logPath) {
  try { return JSON.parse(await fs.promises.readFile(logPath, "utf8")); } catch { return { suggestions: [] }; }
}

export async function writeRuleSuggestionsLog(logPath, log) {
  return writeUnifiedPendingRuleSuggestions(logPath, log);
}

function collapseBlankLines(text) {
  return String(text || "").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

export async function processUserSuggestionDecisions(parsedDocx, { logPath, noFormalRuleApply = false } = {}) {
  const { processUserSuggestionDecisions: adapter } = await import('../stage1/screening_standards_docx.mjs');
  const { default: path } = await import('node:path');
  return adapter(parsedDocx, { reviewRoot: path.dirname(logPath), logPath, noFormalRuleApply });
}

export function syncSuggestionsToScreeningStandardsMd(currentContent, decisions) {
  if (!decisions.length) return { content: currentContent, added: 0, skippedDuplicate: 0 };
  let added = 0;
  let skippedDuplicate = 0;
  const sections = currentContent.split(/(?=\n## )/);
  const priorityIdx = sections.findIndex((s) => s.includes("## 优先关注"));
  const downrankIdx = sections.findIndex((s) => s.includes("## 相对降权"));
  const excludeIdx = sections.findIndex((s) => s.includes("## 严格排除"));
  const insertIdx = downrankIdx >= 0 ? downrankIdx : excludeIdx >= 0 ? excludeIdx : sections.length - 1;
  for (const decision of decisions) {
    const ruleText = String(decision.rule || "").trim();
    if (!ruleText) continue;
    if (normalizeRuleForDedup(currentContent).includes(normalizeRuleForDedup(ruleText))) { skippedDuplicate++; continue; }
    const isExclude = /排除|exclude|禁止/i.test(ruleText);
    const isPriority = /优先关注|优先纳入|prefer/i.test(ruleText);
    if (isExclude && excludeIdx >= 0) {
      sections[excludeIdx] = sections[excludeIdx].trimEnd() + `\n* ${ruleText}\n`;
    } else if (isPriority && priorityIdx >= 0) {
      sections[priorityIdx] = sections[priorityIdx].trimEnd() + `\n* ${ruleText}\n`;
    } else if (downrankIdx >= 0) {
      sections[downrankIdx] = sections[downrankIdx].trimEnd() + `\n* ${ruleText}\n`;
    } else {
      sections[insertIdx] = sections[insertIdx].trimEnd() + `\n* ${ruleText}\n`;
    }
    added++;
  }
  return { content: collapseBlankLines(sections.join("")), added, skippedDuplicate };
}

// Historical callers can still read their records. Titles and relative actions
// alone cannot support a deterministic cross-disciplinary rule proposal.
export function generateRuleSuggestionsFromFeedback() {
  return { suggestions: [], reason: "structured_rating_evidence_required" };
}
