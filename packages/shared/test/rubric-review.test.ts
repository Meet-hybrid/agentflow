import { describe, expect, it } from "vitest";
import {
  rubricReviewOutputSchema,
  rubricReviewSpecSchema,
  rubricScoresSchema,
} from "../src/rubric-review.ts";

const validRubric = {
  type: "rubric-review",
  version: 1,
  prompt: "Summarize the proposal.",
  criteria: [
    { id: "accuracy", title: "Accuracy", description: "Reflect the source." },
    { id: "clarity", title: "Clarity", description: "Be easy to understand." },
  ],
};

describe("rubric review schemas", () => {
  it("accepts a rubric with unique criteria and complete scores", () => {
    expect(rubricReviewSpecSchema.safeParse(validRubric).success).toBe(true);
    expect(
      rubricScoresSchema.safeParse([
        { criterionId: "accuracy", score: 4 },
        { criterionId: "clarity", score: 5 },
      ]).success,
    ).toBe(true);
    expect(rubricReviewOutputSchema.safeParse({ response: "A concise summary." }).success).toBe(
      true,
    );
  });

  it("rejects duplicate criteria, duplicate scores, and scores outside the rubric scale", () => {
    expect(
      rubricReviewSpecSchema.safeParse({
        ...validRubric,
        criteria: [
          { id: "accuracy", title: "First", description: "First criterion." },
          { id: "accuracy", title: "Second", description: "Second criterion." },
        ],
      }).success,
    ).toBe(false);
    expect(
      rubricScoresSchema.safeParse([
        { criterionId: "accuracy", score: 4 },
        { criterionId: "accuracy", score: 5 },
      ]).success,
    ).toBe(false);
    expect(
      rubricScoresSchema.safeParse([{ criterionId: "accuracy", score: 6 }]).success,
    ).toBe(false);
  });
});
