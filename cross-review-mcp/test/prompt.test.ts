import { describe, expect, it } from "vitest";
import { buildPrompt, REVIEW_KINDS } from "../src/prompt.js";

const files = [{ path: "/x/a.ts", content: "const a = 1;\n" }];
const review = (extra: Partial<Parameters<typeof buildPrompt>[0]> = {}) =>
  buildPrompt({ mode: "review", files, ...extra }, { inlineSchema: false });

describe("buildPrompt (review)", () => {
  it("defaults to a code review", () => {
    expect(review()).toBe(review({ kind: "code" }));
    expect(review()).toContain("reviewing a code change");
  });

  it("gives a design and a verification plan their own criteria", () => {
    const design = review({ kind: "design" });
    expect(design).toContain("reviewing a design document");
    expect(design).toContain("This is not a code review.");
    expect(design).not.toContain("reviewing a code change");

    const plan = review({ kind: "test_plan" });
    expect(plan).toContain("reviewing a verification plan");
    expect(plan).toContain("fewest checks");
  });

  it.each(REVIEW_KINDS)("states the bar for findings, the severities and the verdict for %s", (kind) => {
    const p = review({ kind });
    expect(p).toContain("What counts as a finding:");
    expect(p).toContain("concrete trigger");
    expect(p).toContain("- critical:");
    expect(p).toContain("- info:");
    expect(p).toContain('"request_changes": at least one critical or high finding.');
    expect(p).toContain('"approve": no finding above low.');
  });

  it("rates a verification plan by what would go unnoticed, not by product impact", () => {
    const plan = review({ kind: "test_plan" });
    expect(plan).toContain("a gap in the plan is not a defect in the product");
    expect(plan).toContain("- high: a stated requirement has no check anywhere in the plan");
    expect(plan).toContain("- low: a check could be stricter or deeper");
    expect(plan).not.toContain("breaks the feature for most users");
    expect(plan).toContain("Do not invent an implementation the design rules out");
    expect(plan).toContain("is low at most.");

    for (const kind of ["code", "design"] as const) {
      const p = review({ kind });
      expect(p).toContain("- high: in normal use, a stated requirement is not met");
      expect(p).not.toContain("has no check anywhere in the plan");
    }
    expect(review({ kind: "design" })).toContain("if the design were built as written");
  });

  it("stops a follow-up round from deepening resolved findings", () => {
    const p = review();
    expect(p).toContain("A fix is done when the finding it answers no longer holds.");
    expect(p).toContain("do not raise a deeper version of a finding that is resolved");
    expect(p).toContain("If acting on it would only make the document or the tests stricter, it is low.");
  });

  it("passes the author's context under its own heading", () => {
    const p = review({ instructions: "Out of scope: hand-edited URLs." });
    expect(p).toContain("Context and focus (from the author):\nOut of scope: hand-edited URLs.");
  });

  it("leaves cross_check without the review criteria", () => {
    const p = buildPrompt({ mode: "cross_check", files, claim: "it is fine", instructions: "Is it?" }, { inlineSchema: false });
    expect(p).not.toContain("What counts as a finding:");
    expect(p).toContain("Question:\nIs it?");
  });
});
