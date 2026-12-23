import { randomUUID } from "node:crypto";
import {
  computeRubricMean,
  type RubricCriterionInput,
  type SubmitRubricScoresInput,
} from "@agentflow/shared";
import { type Db, type Tx, withTx } from "../db/pool.ts";
import { badRequest, conflict, forbidden, notFound } from "../errors.ts";

export interface RubricCriterionRow {
  id: string;
  task_id: string;
  title: string;
  description: string;
  position: number;
}

export interface RubricReviewRow {
  id: string;
  task_id: string;
  reviewer_address: string;
  mean_score: string;
  completed_at: Date;
}

export interface RubricScoreRow {
  id: string;
  task_id: string;
  reviewer_address: string;
  criterion_id: string;
  score: number;
  comment: string | null;
}

/**
 * Persists rubric criteria for a newly created `rubric-reviewed` task.
 */
export async function seedRubricCriteria(
  tx: Tx,
  taskId: string,
  criteria: readonly RubricCriterionInput[],
): Promise<void> {
  for (let i = 0; i < criteria.length; i++) {
    const item = criteria[i];
    if (!item) continue;
    const criterionId = item.id?.trim() || `${taskId}-c${i + 1}`;
    await tx.query(
      `INSERT INTO rubric_criteria (id, task_id, title, description, position)
       VALUES ($1, $2, $3, $4, $5)`,
      [criterionId, taskId, item.title, item.description ?? "", i],
    );
  }
}

/**
 * Returns rubric criteria and, once the review is complete, the aggregated
 * mean and individual scores. Scores remain hidden while review is incomplete.
 */
export async function getRubricSummary(db: Db, taskId: string) {
  const taskRes = await db.query<{
    id: string;
    task_type: string;
    spec: { minReviewers?: number };
    status: string;
  }>(`SELECT id, task_type, spec, status FROM tasks WHERE id = $1`, [taskId]);
  const task = taskRes.rows[0];
  if (!task) throw notFound("task not found");
  if (task.task_type !== "rubric-reviewed") {
    throw badRequest("task is not a rubric-reviewed task");
  }

  const criteriaRes = await db.query<RubricCriterionRow>(
    `SELECT id, task_id, title, description, position
     FROM rubric_criteria
     WHERE task_id = $1
     ORDER BY position ASC`,
    [taskId],
  );

  const reviewsRes = await db.query<RubricReviewRow>(
    `SELECT id, task_id, reviewer_address, mean_score, completed_at
     FROM rubric_reviews
     WHERE task_id = $1
     ORDER BY completed_at ASC`,
    [taskId],
  );

  const minReviewers = Math.max(1, Number(task.spec?.minReviewers ?? 1));
  const reviewComplete = reviewsRes.rows.length >= minReviewers;

  if (!reviewComplete) {
    return {
      taskId,
      status: task.status,
      minReviewers,
      completedReviews: reviewsRes.rows.length,
      reviewComplete: false,
      scoresHidden: true,
      aggregateMean: null,
      criteria: criteriaRes.rows.map((c) => ({
        id: c.id,
        title: c.title,
        description: c.description,
        position: c.position,
      })),
      reviews: [],
    };
  }

  const scoresRes = await db.query<RubricScoreRow>(
    `SELECT id, task_id, reviewer_address, criterion_id, score, comment
     FROM rubric_scores
     WHERE task_id = $1`,
    [taskId],
  );

  const aggregateMean = computeRubricMean(
    reviewsRes.rows.map((r) => Number(r.mean_score)),
  );

  return {
    taskId,
    status: task.status,
    minReviewers,
    completedReviews: reviewsRes.rows.length,
    reviewComplete: true,
    scoresHidden: false,
    aggregateMean,
    criteria: criteriaRes.rows.map((c) => ({
      id: c.id,
      title: c.title,
      description: c.description,
      position: c.position,
    })),
    reviews: reviewsRes.rows.map((r) => ({
      id: r.id,
      reviewerAddress: r.reviewer_address,
      meanScore: Number(r.mean_score),
      completedAt: r.completed_at.toISOString(),
      scores: scoresRes.rows
        .filter((s) => s.reviewer_address === r.reviewer_address)
        .map((s) => ({
          criterionId: s.criterion_id,
          score: s.score,
          comment: s.comment,
        })),
    })),
  };
}

/**
 * Submits one score (0-5) per criterion for a `rubric-reviewed` task,
 * stores the arithmetic mean, and marks the submission ready for payout claim
 * once required reviews are complete.
 */
export async function submitRubricReview(
  db: Db,
  taskId: string,
  reviewerAddress: string,
  input: SubmitRubricScoresInput,
) {
  return withTx(db, async (tx) => {
    const taskRes = await tx.query<{
      id: string;
      task_type: string;
      status: string;
      client_address: string;
      assigned_agent_address: string | null;
      spec: { minReviewers?: number };
    }>(
      `SELECT id, task_type, status, client_address, assigned_agent_address, spec
       FROM tasks
       WHERE id = $1
       FOR UPDATE`,
      [taskId],
    );
    const task = taskRes.rows[0];
    if (!task) throw notFound("task not found");
    if (task.task_type !== "rubric-reviewed") {
      throw badRequest("task is not a rubric-reviewed task");
    }
    if (task.status !== "under_review") {
      throw conflict("INVALID_STATE", "rubric scores can only be submitted while task is under_review");
    }
    if (task.assigned_agent_address && task.assigned_agent_address === reviewerAddress) {
      throw forbidden("assigned agent cannot score their own submission");
    }

    const criteriaRes = await tx.query<RubricCriterionRow>(
      `SELECT id, task_id, title, description, position
       FROM rubric_criteria
       WHERE task_id = $1
       ORDER BY position ASC`,
      [taskId],
    );
    const criteriaIds = new Set(criteriaRes.rows.map((c) => c.id));
    if (criteriaIds.size === 0) {
      throw badRequest("task has no rubric criteria configured");
    }

    const seen = new Set<string>();
    for (const entry of input.scores) {
      if (!criteriaIds.has(entry.criterionId)) {
        throw badRequest(`unknown criterionId: ${entry.criterionId}`);
      }
      if (seen.has(entry.criterionId)) {
        throw badRequest(`duplicate score for criterionId: ${entry.criterionId}`);
      }
      seen.add(entry.criterionId);
    }
    if (seen.size !== criteriaIds.size) {
      throw badRequest("must submit exactly one score for every rubric criterion");
    }

    const existing = await tx.query<{ id: string }>(
      `SELECT id FROM rubric_reviews WHERE task_id = $1 AND reviewer_address = $2`,
      [taskId, reviewerAddress],
    );
    if (existing.rows.length > 0) {
      throw conflict("DUPLICATE_REVIEW", "reviewer has already submitted rubric scores for this task");
    }

    const meanScore = computeRubricMean(input.scores.map((s) => s.score));
    const reviewId = randomUUID();
    await tx.query(
      `INSERT INTO rubric_reviews (id, task_id, reviewer_address, mean_score)
       VALUES ($1, $2, $3, $4)`,
      [reviewId, taskId, reviewerAddress, meanScore.toFixed(2)],
    );

    for (const entry of input.scores) {
      await tx.query(
        `INSERT INTO rubric_scores (id, task_id, reviewer_address, criterion_id, score, comment)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          randomUUID(),
          taskId,
          reviewerAddress,
          entry.criterionId,
          entry.score,
          entry.comment ?? null,
        ],
      );
    }

    const minReviewers = Math.max(1, Number(task.spec?.minReviewers ?? 1));
    const allReviewsRes = await tx.query<{ mean_score: string }>(
      `SELECT mean_score FROM rubric_reviews WHERE task_id = $1`,
      [taskId],
    );
    const reviewComplete = allReviewsRes.rows.length >= minReviewers;
    const aggregateMean = computeRubricMean(
      allReviewsRes.rows.map((r) => Number(r.mean_score)),
    );

    if (reviewComplete) {
      await tx.query(
        `UPDATE tasks
         SET verification_report = $2
         WHERE id = $1`,
        [
          taskId,
          JSON.stringify({
            method: "human-rubric",
            matches: true,
            aggregateMean,
            completedReviews: allReviewsRes.rows.length,
          }),
        ],
      );
    }

    return {
      reviewId,
      taskId,
      meanScore,
      reviewComplete,
      aggregateMean: reviewComplete ? aggregateMean : null,
    };
  });
}
