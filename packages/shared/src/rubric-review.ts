import { z } from "zod";
import { defineTaskType, verifyFormatOnly } from "./task-type.ts";

const rubricCriterionSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  title: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(1000),
});

export const rubricReviewSpecSchema = z.object({
  type: z.literal("rubric-review"),
  version: z.literal(1),
  prompt: z.string().trim().min(1).max(4000),
  criteria: z
    .array(rubricCriterionSchema)
    .min(1)
    .max(10)
    .refine(
      (criteria) => new Set(criteria.map((criterion) => criterion.id)).size === criteria.length,
      "criterion ids must be unique",
    ),
});

export const rubricReviewOutputSchema = z.object({
  response: z
    .string()
    .min(1)
    .max(100_000)
    .refine((response) => response.trim().length > 0, "response must not be empty"),
});

export const rubricScoresSchema = z
  .array(
    z.object({
      criterionId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
      score: z.number().int().min(0).max(5),
    }),
  )
  .min(1)
  .max(10)
  .refine(
    (scores) => new Set(scores.map((score) => score.criterionId)).size === scores.length,
    "each criterion may be scored only once",
  );

export const rubricReviewRequest = z.object({
  submissionId: z.uuid(),
  scores: rubricScoresSchema,
});

export type RubricReviewSpec = z.infer<typeof rubricReviewSpecSchema>;
export type RubricScores = z.infer<typeof rubricScoresSchema>;

export const rubricReviewTaskType = defineTaskType({
  name: "rubric-review",
  version: 1,
  specSchema: rubricReviewSpecSchema,
  outputSchema: rubricReviewOutputSchema,
  capabilitySchema: z.object({ taskType: z.literal("rubric-review") }),
  verify: verifyFormatOnly,
  executorKey: null,
});
