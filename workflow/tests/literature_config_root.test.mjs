import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadWorkflowRules } from "../tools/lib/literature_config.mjs";
import { classifyItem, compileRatingRules } from "../tools/stage1/rule_classifier.mjs";
import { buildWritebackReadyItems } from "../tools/lib/pipeline_stage_support.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("loadWorkflowRules defaults to project config root", () => {
  const rules = loadWorkflowRules();
  assert.equal(rules.path, path.join(repoRoot, "config", "review-workflow-rules.json"));
  assert.deepEqual(rules.warnings, []);
  assert.deepEqual(rules.config.triage?.research_focus?.core_biology_terms, []);
});

test("configured topic groups, rather than a lone broad term, determine admission", () => {
  const machine = compileRatingRules({ research_focus: {
    core_exposure_terms: ["feedback timing"], core_biology_terms: ["university writing"],
    mechanism_terms: ["argument quality"], preferred_evidence: ["controlled study"],
  }});
  const classify = title => classifyItem({ title }, { machine, hasResearchIntent: true }).grade;
  assert.equal(classify("Developing university writing opportunities"), "");
  assert.equal(classify("Feedback timing in university writing improves argument quality"), "A");
  assert.equal(classify("University writing in a controlled study"), "");
  assert.equal(classify("University writing and argument quality"), "C");
  assert.equal(classify("Feedback timing in a controlled study"), "B");
});

test("a semantic D review remains auditable but is not admitted to Zotero", () => {
  const review = { title: "Unrelated result", grade: "C", rule_grade: "C", final_grade: "C", llm_review_grade: "D", needs_human_review: true };
  const majorReview = { title: "Major disagreement", grade: "B", rule_grade: "B", final_grade: "B", llm_review_grade: "D", needs_human_review: true };
  const admitted = { title: "Relevant result", grade: "C", rule_grade: "C", final_grade: "C", llm_review_grade: "C" };
  assert.deepEqual(buildWritebackReadyItems([review, majorReview, admitted]).map((item) => item.title), ["Relevant result"]);
});
