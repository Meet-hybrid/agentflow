import { randomUUID } from "node:crypto";
import {
  computeRubricMean,
  RUBRIC_REVIEW,
  type RubricSpec,
  type SubmitRubricScoresRequest,
} from "@agentflow/shared";
import type { Principal } from "../auth.ts";
import type { Config } from "../config.ts";
import { type Db, isUniqueViolation, type Tx, withTx } from "../db/pool.ts";
import { badRequest, conflict, forbidden, notFound } from "../errors.ts";
import { getTask, recordEvent } from "./tasks.ts";

export interface RubricCriterionRow {
  id: string;
  task_id: string;
  position: number;
  title: string;
  description: string;
  max_score: number;
}

export interface RubricReviewRow {
  id: string;
  task_id: string;
  reviewer_id: string;
  reviewer_address: string;
  status: "pending" | "completed";
  mean_score: string | null;
  completed_at: Date | null;
  created_at: Date;
}

export interface RubricScoreRow {
  id: string;
  review_id: string;
  task_id: string;
  criterion_id: string;
  score: number;
  comment: string;
}

export async function insertRubricCriteriaTx(
  tx: Tx,
  taskId: string,
  spec: RubricSpec,
): Promise<void> {
  for (let i = 0; i < spec.criteria.length; i++) {
    const c = spec.criteria[i];
    if (!c) continue;
    await tx.query(
      `insert into rubric_criteria (id, task_id, position, title, description, max_score)
       values ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), taskId, i, c.title, c.description ?? "", c.maxScore ?? 5],
    );
  }
}

export async function assignRubricReviewer(
  db: Db,
  config: Config,
  taskId: string,
  actor: Principal,
  reviewerAddress: string,
) {
  const task = await getTask(db, taskId);
  if (task.task_type !== RUBRIC_REVIEW) {
    throw badRequest("rubric reviewers can only be assigned to rubric-review tasks");
  }
  const isClient = actor.kind === "user" && actor.id === task.client_id;
  const isArbiter = actor.kind === "user" && actor.address === config.ARBITER_ADDRESS;
  if (!isClient && !isArbiter) {
    throw forbidden("only the task client or arbiter may assign rubric reviewers");
  }

  return withTx(db, async (tx) => {
    await tx.query(
      `insert into users (id, stellar_address) values ($1, $2)
       on conflict (stellar_address) do nothing`,
      [randomUUID(), reviewerAddress],
    );
    const { rows: userRows } = await tx.query<{ id: string }>(
      "select id from users where stellar_address = $1",
      [reviewerAddress],
    );
    const reviewerId = userRows[0]?.id;
    if (!reviewerId) throw badRequest("unable to resolve reviewer user");

    const id = randomUUID();
    try {
      const { rows } = await tx.query<RubricReviewRow>(
        `insert into rubric_reviews (id, task_id, reviewer_id, reviewer_address, status)
         values ($1, $2, $3, $4, 'pending')
         returning *`,
        [id, taskId, reviewerId, reviewerAddress],
      );
      await recordEvent(tx, {
        taskId,
        actor: { type: actor.kind, id: actor.id },
        action: "rubric_reviewer_assigned",
        detail: { reviewerAddress },
      });
      const created = rows[0];
      if (!created) throw badRequest("failed to assign rubric reviewer");
      return {
        id: created.id,
        taskId: created.task_id,
        reviewerAddress: created.reviewer_address,
        status: created.status,
      };
    } catch (e) {
      if (isUniqueViolation(e)) {
        throw conflict("REVIEWER_EXISTS", "this reviewer is already assigned to the task");
      }
      throw e;
    }
  });
}

export async function submitRubricScores(
  db: Db,
  taskId: string,
  reviewer: Principal,
  input: SubmitRubricScoresRequest,
) {
  if (reviewer.kind !== "user") {
    throw forbidden("only user reviewers may submit rubric scores");
  }
  const task = await getTask(db, taskId);
  if (task.task_type !== RUBRIC_REVIEW) {
    throw badRequest("rubric scores are only supported for rubric-review tasks");
  }
  if (!["submitted", "under_review"].includes(task.status)) {
    throw conflict("INVALID_STATE", `cannot submit rubric scores while task is ${task.status}`);
  }

  const spec = task.spec as RubricSpec;
  const minReviewers = spec.minReviewers ?? 1;

  return withTx(db, async (tx) => {
    const { rows: reviewRows } = await tx.query<RubricReviewRow>(
      "select * from rubric_reviews where task_id = $1 and reviewer_id = $2 for update",
      [taskId, reviewer.id],
    );
    const review = reviewRows[0];
    if (!review) {
      throw forbidden("you are not assigned as a rubric reviewer for this task");
    }
    if (review.status === "completed") {
      throw conflict("ALREADY_REVIEWED", "you have already submitted scores for this task");
    }

    const { rows: criteria } = await tx.query<RubricCriterionRow>(
      "select * from rubric_criteria where task_id = $1 order by position",
      [taskId],
    );
    if (criteria.length === 0) {
      throw badRequest("no rubric criteria configured for this task");
    }

    const criterionIds = new Set(criteria.map((c) => c.id));
    const seen = new Set<string>();
    for (const s of input.scores) {
      if (!criterionIds.has(s.criterionId)) {
        throw badRequest(`unknown criterionId ${s.criterionId}`);
      }
      if (seen.has(s.criterionId)) {
        throw badRequest(`duplicate score for criterionId ${s.criterionId}`);
      }
      seen.add(s.criterionId);
    }
    if (seen.size !== criteria.length) {
      throw badRequest(`expected exactly ${criteria.length} criterion scores, got ${seen.size}`);
    }

    for (const s of input.scores) {
      await tx.query(
        `insert into rubric_scores (id, review_id, task_id, criterion_id, score, comment)
         values ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), review.id, taskId, s.criterionId, s.score, s.comment ?? ""],
      );
    }

    const meanScore = computeRubricMean(input.scores.map((s) => s.score));
    await tx.query(
      `update rubric_reviews
       set status = 'completed', mean_score = $2, completed_at = now()
       where id = $1`,
      [review.id, meanScore],
    );

    const { rows: allReviews } = await tx.query<RubricReviewRow>(
      "select * from rubric_reviews where task_id = $1",
      [taskId],
    );
    const completed = allReviews.filter((r) => r.status === "completed");
    const isComplete =
      allReviews.length > 0 &&
      completed.length === allReviews.length &&
      completed.length >= minReviewers;

    const overallMean = isComplete
      ? computeRubricMean(completed.map((r) => Number(r.mean_score ?? 0)))
      : null;

    if (isComplete) {
      await tx.query(
        `update submissions
         set verification_report = $2::jsonb
         where task_id = $1 and revision = (
           select max(revision) from submissions where task_id = $1
         )`,
        [
          taskId,
          JSON.stringify({
            method: "human-rubric",
            matches: true,
            reviewComplete: true,
            meanScore: overallMean,
            reviewCount: completed.length,
          }),
        ],
      );
    }

    await recordEvent(tx, {
      taskId,
      actor: { type: "user", id: reviewer.id },
      action: "rubric_review_submitted",
      detail: { reviewComplete: isComplete },
    });

    return {
      reviewId: review.id,
      meanScore,
      reviewComplete: isComplete,
      overallMeanScore: overallMean,
    };
  });
}

export async function getRubricSummary(db: Db, taskId: string, viewer: Principal | null) {
  const { rows: tasks } = await db.query<{ id: string; task_type: string; spec: unknown }>(
    "select id, task_type, spec from tasks where id = $1",
    [taskId],
  );
  const task = tasks[0];
  if (!task) throw notFound("task");
  if (task.task_type !== RUBRIC_REVIEW) {
    throw badRequest("task is not a rubric-review task");
  }

  const spec = task.spec as RubricSpec;
  const minReviewers = spec.minReviewers ?? 1;

  const { rows: criteria } = await db.query<RubricCriterionRow>(
    "select * from rubric_criteria where task_id = $1 order by position",
    [taskId],
  );
  const { rows: reviews } = await db.query<RubricReviewRow>(
    "select * from rubric_reviews where task_id = $1 order by created_at",
    [taskId],
  );
  const { rows: scores } = await db.query<RubricScoreRow>(
    "select * from rubric_scores where task_id = $1",
    [taskId],
  );

  const completed = reviews.filter((r) => r.status === "completed");
  const isComplete =
    reviews.length > 0 && completed.length === reviews.length && completed.length >= minReviewers;

  const overallMeanScore = isComplete
    ? computeRubricMean(completed.map((r) => Number(r.mean_score ?? 0)))
    : null;

  return {
    taskId,
    minReviewers,
    isComplete,
    overallMeanScore,
    criteria: criteria.map((c) => ({
      id: c.id,
      title: c.title,
      description: c.description,
      maxScore: c.max_score,
      position: c.position,
    })),
    reviews: reviews.map((r) => {
      const isOwn = viewer?.kind === "user" && viewer.id === r.reviewer_id;
      const canSeeScores = isComplete || isOwn;
      return {
        id: r.id,
        reviewerAddress: r.reviewer_address,
        status: r.status,
        meanScore: canSeeScores && r.mean_score !== null ? Number(r.mean_score) : null,
        completedAt: r.completed_at?.toISOString() ?? null,
        scores: canSeeScores
          ? scores
              .filter((s) => s.review_id === r.id)
              .map((s) => ({
                criterionId: s.criterion_id,
                score: s.score,
                comment: s.comment,
              }))
          : [],
      };
    }),
  };
}
