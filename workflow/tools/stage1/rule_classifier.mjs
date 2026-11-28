import { LABELS, SOURCE_LABELS, TRIAGE_VERSION, GRADE_STANDARD, normalizeGradeLetter, summarizeGradeCounts } from "../lib/grade_primitives.mjs";
import { buildDedupeKey } from "../lib/dedupe_key.mjs";

export { LABELS, SOURCE_LABELS, TRIAGE_VERSION, buildDedupeKey, normalizeGradeLetter, summarizeGradeCounts };

// Discard shipped placeholders, including those retained in old user configurations.
export function isResearchText(value) {
  return typeof value === "string" && !!value.trim()
    && !/^example(?:\b|_)|^<YOUR_|^__YOUR_/i.test(value.trim());
}

function matchesTerm(text, value) {
  const term = value.trim().toLowerCase();
  if (/^[A-Z0-9]{2,5}$/.test(value.trim())) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![a-z0-9])${escaped}s?(?![a-z0-9])`).test(text);
  }
  return text.includes(term);
}

function terms(values) {
  return Array.isArray(values) ? values.filter(isResearchText).map(value => value.trim()) : [];
}

export function compileRatingRules(triage = {}) {
  const focus = triage.research_focus || {};
  const [exposure, context, mechanism, evidence] = [
    focus.core_exposure_terms, focus.core_biology_terms, focus.mechanism_terms, focus.preferred_evidence,
  ].map(terms);
  const legacy = [
    { id: "legacy_core", grade: "A", groups: [exposure, context, mechanism] },
    { id: "legacy_evidence_context", grade: "B", groups: [context, mechanism, evidence] },
    { id: "legacy_evidence_exposure", grade: "B", groups: [exposure, evidence] },
    { id: "legacy_context_mechanism", grade: "C", groups: [context, mechanism] },
    { id: "legacy_exposure_context", grade: "C", groups: [exposure, context] },
    { id: "legacy_exposure_mechanism", grade: "C", groups: [exposure, mechanism] },
  ].filter(rule => rule.groups.every(group => group.length));
  const configured = Array.isArray(triage.relevance_rules) ? triage.relevance_rules : [];
  const relevance = configured.flatMap(rule => {
    if (!rule || !Object.hasOwn(GRADE_STANDARD, rule.grade) || !isResearchText(rule.id)
      || !Array.isArray(rule.all_of) || rule.all_of.length < 2 || rule.all_of.length > 12) return [];
    const groups = rule.all_of.map(terms);
    return groups.every(group => group.length) ? [{ id: rule.id, grade: rule.grade, groups }] : [];
  });
  const strict = (Array.isArray(triage.strict_exclusions) ? triage.strict_exclusions : []).flatMap(rule => {
    if (rule?.enabled !== true) return [];
    const sources = terms(rule.sources).map(value => value.toLowerCase());
    const types = terms(rule.publication_types).map(value => value.toLowerCase());
    const exceptions = terms(rule.except_terms);
    if (!isResearchText(rule.id) || !sources.length || !types.length || !Array.isArray(rule.except_terms)
      || exceptions.length !== rule.except_terms.length) return [];
    return [{ id: rule.id, sources, types, exceptions }];
  });
  const invalidStrictRules = Array.isArray(triage.strict_exclusions)
    ? triage.strict_exclusions.filter(rule => rule?.enabled === true).length - strict.length
    : Number(triage.strict_exclusions !== undefined);
  return { relevance: configured.length ? relevance : legacy, strict, invalidStrictRules,
    invalidRules: configured.length - relevance.length + invalidStrictRules };
}

function hasDistinctEvidence(hits) {
  const termOwners = new Map();
  function match(group, seen) {
    for (const term of hits[group]) {
      if (seen.has(term)) continue;
      seen.add(term);
      if (!termOwners.has(term) || match(termOwners.get(term), seen)) {
        termOwners.set(term, group);
        return true;
      }
    }
    return false;
  }
  return hits.every((_, index) => match(index, new Set()));
}

export function classifyItem(item = {}, { machine, hasResearchIntent = false } = {}) {
  const text = [item.title, item.abstract].filter(Boolean).join(" ").toLowerCase();
  const platform = String(item.source_platform || item.source_channel || "").toLowerCase();
  const types = terms([...(Array.isArray(item.publication_types) ? item.publication_types
    : String(item.publication_type || item.publicationType || "").split(";"))]).map(value => value.toLowerCase());
  const scoped = (machine?.strict || []).filter(rule => rule.sources.includes(platform) && rule.types.some(type => types.includes(type)));
  const hard = scoped.find(rule => !rule.exceptions.some(term => matchesTerm(text, term))
    && (!rule.exceptions.length || (String(item.title || "").trim() && String(item.abstract || "").trim())));
  const uncertainExclusion = !hard && scoped.some(rule => rule.exceptions.length && !rule.exceptions.some(term => matchesTerm(text, term)));
  const matches = hasResearchIntent ? (machine?.relevance || []).flatMap(rule => {
    const hits = rule.groups.map(group => group.filter(term => matchesTerm(text, term)).map(term => term.toLowerCase()));
    if (!hasDistinctEvidence(hits)) return [];
    return [{ id: rule.id, grade: rule.grade, terms: [...new Set(hits.flat())] }];
  }) : [];
  // Old groups intentionally overlap, with A > B > C. An explicit D conflicting
  // with positive evidence remains unresolved for the shared decision owner.
  const positives = matches.filter(match => match.grade !== "D").sort((a, b) => a.grade.localeCompare(b.grade));
  const negative = matches.find(match => match.grade === "D");
  const conflict = Boolean(positives.length && negative);
  const selected = conflict ? null : positives[0] || negative;
  const grade = selected?.grade || "";
  const reason = hard ? "strict_exclusion" : uncertainExclusion ? "strict_exception_unverified"
    : conflict ? "rule_evidence_conflict" : grade ? "configured_rule_match" : hasResearchIntent ? "rule_evidence_missing" : "research_intent_missing";
  return {
    grade, grade_label: LABELS[grade] || "", grade_reason: GRADE_STANDARD[grade] || "",
    rule_status: grade ? "graded" : "unknown", classification_reason: reason,
    hard_excluded: Boolean(hard), strict_exclusion_rule: hard?.id || "",
    review_required: uncertainExclusion || conflict,
    matched_standard_rules: hard ? [hard.id] : matches.map(match => match.id),
    matched_signals: matches, standards_used: matches.length > 0 || Boolean(hard),
    source: SOURCE_LABELS[platform] || SOURCE_LABELS.other, dedupe_key: buildDedupeKey(item),
    writeback_ready: false, flags: { uncertain: !grade && !hard, needs_review: uncertainExclusion || conflict },
    triage_version: TRIAGE_VERSION,
  };
}
