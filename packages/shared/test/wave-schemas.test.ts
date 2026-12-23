import { describe, expect, it } from "vitest";
import {
  codeExecSpecSchema,
  computeRubricMean,
  detectTaskLanguage,
  rubricReviewedSpecSchema,
  submitRubricScoresSchema,
} from "../src/index.ts";

describe("rubric-reviewed schemas (#225)", () => {
  it("validates a rubric-reviewed task spec and computes mean scores", () => {
    const parsed = rubricReviewedSpecSchema.parse({
      type: "rubric-reviewed",
      prompt: "Write an architecture review",
      criteria: [
        { title: "Clarity", description: "Clear structure" },
        { title: "Depth", description: "Covers edge cases" },
      ],
      minReviewers: 2,
    });

    expect(parsed.type).toBe("rubric-reviewed");
    expect(parsed.criteria).toHaveLength(2);
    expect(computeRubricMean([4, 5, 3])).toBe(4);
    expect(computeRubricMean([4, 5])).toBe(4.5);
  });

  it("enforces 0-5 score bounds", () => {
    expect(() =>
      submitRubricScoresSchema.parse({
        scores: [{ criterionId: "c1", score: 6 }],
      }),
    ).toThrow();
    expect(() =>
      submitRubricScoresSchema.parse({
        scores: [{ criterionId: "c1", score: -1 }],
      }),
    ).toThrow();
  });
});

describe("code-exec schemas and language detection (#227)", () => {
  it("detects go and rust from source code", () => {
    expect(detectTaskLanguage('package main\nfunc main() { println("hi") }')).toBe("go");
    expect(detectTaskLanguage('fn main() { println!("hi"); }')).toBe("rust");
    expect(detectTaskLanguage("def solve(x):\n    return x")).toBe("python");
    expect(detectTaskLanguage("console.log(42)")).toBe("javascript");
  });

  it("defaults allowNetwork to false in codeExecSpecSchema", () => {
    const parsed = codeExecSpecSchema.parse({
      type: "code-exec",
      language: "rust",
      source: 'fn main() { println!("ok"); }',
    });
    expect(parsed.limits.allowNetwork).toBe(false);
  });
});
