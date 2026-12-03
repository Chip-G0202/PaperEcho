import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { synthesizeFinalGrade } from "../tools/stage1/semantic_grade_synthesis.mjs";

describe("synthesizeFinalGrade with standards-based semantic_grade", () => {
  it("C->D semantic grade automatically excludes without manual review", () => {
    const r = synthesizeFinalGrade({
      ruleGrade: "C",
      semanticGrade: "D",
      semanticReason: "no core terms",
      flags: {},
    });
    assert.equal(r.finalGrade, "D");
    assert.equal(r.needsHumanReview, false);
  });

  it("B->A semantic grade requires manual confirmation", () => {
    const r = synthesizeFinalGrade({
      ruleGrade: "B",
      semanticGrade: "A",
      semanticReason: "strong match",
      flags: {},
    });
    assert.equal(r.finalGrade, "B");
    assert.equal(r.needsHumanReview, true);
  });

  it("C->B semantic grade requires manual confirmation", () => {
    const r = synthesizeFinalGrade({
      ruleGrade: "C",
      semanticGrade: "B",
      semanticReason: "medium match",
      flags: {},
    });
    assert.equal(r.finalGrade, "C");
    assert.equal(r.needsHumanReview, true);
  });

  it("B->C semantic grade requires manual confirmation", () => {
    const r = synthesizeFinalGrade({
      ruleGrade: "B",
      semanticGrade: "C",
      semanticReason: "no core terms",
      flags: {},
    });
    assert.equal(r.finalGrade, "B");
    assert.equal(r.needsHumanReview, true);
  });

  it("isolated empty semanticGrade keeps ruleGrade as evidence and requires manual review", () => {
    const r = synthesizeFinalGrade({
      ruleGrade: "B",
      semanticGrade: "",
      semanticReason: "",
      flags: {},
    });
    assert.equal(r.finalGrade, "B");
    assert.equal(r.needsHumanReview, true);
  });
});
