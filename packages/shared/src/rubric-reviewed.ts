import { z } from "zod";

export const RUBRIC_REVIEWED = "rubric-reviewed" as const;
export const MIN_RUBRIC_SCORE = 0;
export const MAX_RUBRIC_SCORE = 5;
export const MAX_RUBRIC_CRITERIA = 20;

export const rubricCriterionInputSchema = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  title: z.string().trim().min(2).max(120),
  description: z.string().trim().max(1000).default(""),
});

export type RubricCriterionInput = z.infer<typeof rubricCriterionInputSchema>;

export const rubricReviewedSpecSchema = z.object({
  type: z.literal(RUBRIC_REVIEWED),
  prompt: z.string().trim().min(1).max(8000),
  criteria: z
    .array(rubricCriterionInputSchema)
    .min(1, "at least one rubric criterion is required")
    .max(MAX_RUBRIC_CRITERIA),
  minReviewers: z.number().int().min(1).max(10).default(1),
});

export type RubricReviewedSpec = z.infer<typeof rubricReviewedSpecSchema>;

export const rubricReviewedOutputSchema = z.object({
  summary: z.string().trim().min(1).max(16_000),
  deliverableUrl: z.url().max(2000).optional(),
  notes: z.string().trim().max(8000).optional(),
});

export type RubricReviewedOutput = z.infer<typeof rubricReviewedOutputSchema>;

export const rubricCriterionScoreInputSchema = z.object({
  criterionId: z.string().trim().min(1).max(64),
  score: z.number().int().min(MIN_RUBRIC_SCORE).max(MAX_RUBRIC_SCORE),
  comment: z.string().trim().max(1000).optional(),
});

export const submitRubricScoresSchema = z.object({
  scores: z
    .array(rubricCriterionScoreInputSchema)
    .min(1, "at least one criterion score is required")
    .max(MAX_RUBRIC_CRITERIA),
});

export type SubmitRubricScoresInput = z.infer<typeof submitRubricScoresSchema>;

/** Computes the arithmetic mean of numeric criterion scores, rounded to 2 decimals. */
export function computeRubricMean(scores: readonly number[]): number {
  if (scores.length === 0) return 0;
  const total = scores.reduce((acc, value) => acc + value, 0);
  return Math.round((total / scores.length) * 100) / 100;
}
