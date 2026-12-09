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
