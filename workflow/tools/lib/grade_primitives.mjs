import { loadWorkflowRules } from "./literature_config.mjs";

export const RATING_STANDARD_VERSION = "research-relevance-v1";
export const GRADE_STANDARD = Object.freeze({
  A: "核心相关，优先阅读。与核心科研问题高度相关，能够提供直接、关键或特别重要的科研价值，包括重要机制、理论、方法、数据、研究证据及关键反例。",
  B: "明确相关，值得阅读。与重点研究方向存在明确关联，能够提供具有具体用途的机制、方法、理论、数据或证据支持。",
  C: "潜在相关，拓展参考。存在间接科研联系、背景价值、外围线索或跨学科启发，但具体参考用途尚不明确。",
  D: "低相关，暂不推荐。在已有证据充分的前提下，未发现对用户当前研究方向具有明确或潜在的科研参考价值。",
});

// Collection and source labels keep their existing compatibility contract.
let labels = {};
let sources = {};
try {
  const { triage } = loadWorkflowRules().config;
  labels = triage?.labels || {};
  sources = triage?.source_labels || {};
} catch { /* The rating snapshot reports invalid configuration before delivery. */ }

export const LABELS = {
  A: labels.A || "A课题相关",
  B: labels.B || "B专题相关",
  C: labels.C || "C领域相关",
  D: labels.D || "D无关",
};

export const SOURCE_LABELS = {
  rss: sources.rss || "RSS",
  pubmed: sources.pubmed || "PubMed",
  pmc: sources.pmc || "PMC",
  other: sources.other || "other",
};

export const TRIAGE_VERSION = RATING_STANDARD_VERSION;

export function summarizeGradeCounts(items = []) {
  const grade_counts = { A: 0, B: 0, C: 0, D: 0 };
  let uncertain_count = 0;
  for (const item of items) {
    if (item?.grade && grade_counts[item.grade] !== undefined) {
      grade_counts[item.grade] += 1;
    }
    if (item?.flags?.uncertain) uncertain_count += 1;
  }
  return {
    grade_counts,
    uncertain_count,
    writeback_candidate_count: grade_counts.A + grade_counts.B + grade_counts.C,
    skipped_d_count: grade_counts.D,
  };
}

export function normalizeGradeLetter(value) {
  const raw = String(value || "").trim().toUpperCase();
  if (/^[ABCD]$/.test(raw)) return raw;
  const m = raw.match(/^[ABCD]/);
  return m ? m[0] : "";
}
