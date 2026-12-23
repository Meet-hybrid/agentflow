/**
 * Rubric-reviewed task type (`rubric-review`):
 * For work that cannot be checked mechanically, human reviewers score each
 * criterion on a 0-5 integer scale and the mean score is computed once all
 * required reviews are complete.
 */
import { z } from "zod";

export const RUBRIC_REVIEW = "rubric-review" as const;
export const RUBRIC_MIN_SCORE = 0;
export const RUBRIC_MAX_SCORE = 5;
export const MAX_RUBRIC_CRITERIA = 10;

export const rubricCriterionInputSchema = z.object({
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).default(""),
  maxScore: z.literal(RUBRIC_MAX_SCORE).default(RUBRIC_MAX_SCORE),
});
export type RubricCriterionInput = z.infer<typeof rubricCriterionInputSchema>;

export const rubricSpecSchema = z.object({
  type: z.literal(RUBRIC_REVIEW),
  version: z.literal(1).default(1),
  prompt: z.string().trim().min(1).max(4000),
  criteria: z.array(rubricCriterionInputSchema).min(1).max(MAX_RUBRIC_CRITERIA),
  minReviewers: z.number().int().min(1).max(5).default(1),
});
export type RubricSpec = z.infer<typeof rubricSpecSchema>;

export const rubricOutputSchema = z.object({
  summary: z.string().trim().min(1).max(4000),
  deliverable: z.string().trim().min(1).max(20_000),
});
export type RubricOutput = z.infer<typeof rubricOutputSchema>;

export const rubricScoreInputSchema = z.object({
  criterionId: z.uuid(),
  score: z.number().int().min(RUBRIC_MIN_SCORE).max(RUBRIC_MAX_SCORE),
  comment: z.string().trim().max(1000).default(""),
});
export type RubricScoreInput = z.infer<typeof rubricScoreInputSchema>;

export const submitRubricScoresRequest = z.object({
  scores: z.array(rubricScoreInputSchema).min(1).max(MAX_RUBRIC_CRITERIA),
});
export type SubmitRubricScoresRequest = z.infer<typeof submitRubricScoresRequest>;

export function computeRubricMean(scores: readonly number[]): number {
  if (scores.length === 0) return 0;
  const total = scores.reduce((sum, score) => sum + score, 0);
  return Math.round((total / scores.length) * 100) / 100;
}
