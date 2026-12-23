import { describe, expect, it } from "vitest";
import {
  computeRubricMean,
  detectTaskLanguage,
  rubricSpecSchema,
  taskSpecSchema,
} from "../src/index.ts";

describe("rubric-review shared schema & mean", () => {
  it("computes mean score rounded to 2 decimals", () => {
    expect(computeRubricMean([5, 4, 3])).toBe(4);
    expect(computeRubricMean([5, 4, 4])).toBe(4.33);
    expect(computeRubricMean([])).toBe(0);
  });

  it("validates rubric-review spec in taskSpecSchema", () => {
    const parsed = taskSpecSchema.parse({
      type: "rubric-review",
      version: 1,
      prompt: "Write an architecture review",
      criteria: [
        { title: "Clarity", description: "Clear structure", maxScore: 5 },
        { title: "Depth", maxScore: 5 },
      ],
      minReviewers: 2,
    });
    expect(parsed.type).toBe("rubric-review");
    expect(
      rubricSpecSchema.safeParse({ type: "rubric-review", prompt: "x", criteria: [] }).success,
    ).toBe(false);
  });
});

describe("code-task shared schema & language detection", () => {
  it("validates Go and Rust code-task specs", () => {
    const goSpec = taskSpecSchema.parse({
      type: "code-task",
      version: 1,
      language: "go",
      prompt: "Sum numbers",
      tests: [{ name: "t1", stdin: "1 2\n", expectedStdout: "3" }],
    });
    expect(goSpec.type).toBe("code-task");

    expect(detectTaskLanguage({ language: "rs" })).toBe("rust");
    expect(detectTaskLanguage({ filename: "solution.go" })).toBe("go");
  });
});
