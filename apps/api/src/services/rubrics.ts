import { hashJson, type RubricSpec } from "@agentflow/shared";
import type { Principal, UserPrincipal } from "../auth.ts";
import type { Config } from "../config.ts";
import { type Db, type Tx, withTx } from "../db/pool.ts";
import { badRequest, conflict, forbidden, notFound } from "../errors.ts";
import { canViewTask } from "./invites.ts";
import { getTask, lockTask, type TaskRow } from "./tasks.ts";

interface RubricRow {
  criteria: string[];
  reviewers: string[];
}

async function readRubric(db: Db | Tx, taskId: string): Promise<RubricRow> {
  const { rows } = await db.query<RubricRow>(
    "select criteria, reviewers from task_rubrics where task_id = $1",
    [taskId],
  );
  if (!rows[0]) throw notFound("rubric");
  return rows[0];
}

export async function saveRubric(tx: Tx, taskId: string, spec: RubricSpec) {
  await tx.query(
    "insert into task_rubrics (task_id, criteria, reviewers) values ($1, $2, $3) " +
      "on conflict (task_id) do update set criteria = excluded.criteria, reviewers = excluded.reviewers",
    [taskId, spec.criteria, spec.reviewers],
  );
}

export async function replaceRubric(db: Db, user: UserPrincipal, taskId: string, spec: RubricSpec) {
  return withTx(db, async (tx) => {
    const task = await lockTask(tx, taskId);
    if (task.client_id !== user.id) throw forbidden("only the task client can edit the rubric");
    if (task.task_type !== "rubric" || task.status !== "draft") {
      throw conflict("INVALID_STATE", "only draft rubric tasks can be edited");
    }
    // Existing prepared funding envelopes were created against the draft before
    // these rubric terms. Freeze the draft once funding was prepared.
    const ops = await tx.query("select 1 from chain_ops where task_id = $1 limit 1", [taskId]);
    if (ops.rowCount) throw conflict("INVALID_STATE", "the rubric is locked for funding");
    await saveRubric(tx, taskId, spec);
    await tx.query(
      "update tasks set spec = $2, spec_sha256 = $3, updated_at = now() where id = $1",
      [taskId, spec, await hashJson(spec)],
    );
    return spec;
  });
}

async function latestReview(db: Db | Tx, task: TaskRow) {
  const { rows } = await db.query<{
    id: string;
    revision: number;
    status: string;
    output: unknown;
    mean: number | null;
  }>(
    "select s.id, s.revision, s.status, s.output, r.mean::float8 as mean from submissions s " +
      "left join rubric_reviews r on r.submission_id = s.id where s.task_id = $1 order by s.revision desc limit 1",
    [task.id],
  );
  return rows[0];
}

function reviewable(task: TaskRow) {
  return task.status === "submitted" || task.status === "under_review";
}

export async function rubricView(db: Db, config: Config, who: Principal | null, taskId: string) {
  const task = await getTask(db, taskId);
  const rubric = await readRubric(db, taskId);
  const reviewer = who?.kind === "user" && rubric.reviewers.includes(who.address);
  if (!(await canViewTask(db, config, task, who))) {
    throw notFound("rubric");
  }
  const latest = await latestReview(db, task);
  const complete = latest?.mean != null;
  const submitted =
    reviewer && latest
      ? (
          await db.query(
            "select 1 from rubric_scores where submission_id = $1 and reviewer = $2 limit 1",
            [latest.id, who.address],
          )
        ).rowCount !== 0
      : false;
  const canScore =
    reviewer &&
    !submitted &&
    !complete &&
    reviewable(task) &&
    latest?.status !== "pending_chain" &&
    !!latest;
  return {
    criteria: rubric.criteria,
    complete,
    canScore,
    ...(complete ? { mean: latest.mean } : {}),
    ...(canScore ? { revision: latest.revision, output: latest.output } : {}),
  };
}

export async function scoreRubric(
  db: Db,
  taskId: string,
  user: UserPrincipal,
  revision: number,
  scores: number[],
) {
  return withTx(db, async (tx) => {
    const task = await lockTask(tx, taskId);
    const rubric = await readRubric(tx, taskId);
    if (
      !rubric.reviewers.includes(user.address) ||
      user.id === task.assigned_agent_operator_id ||
      user.address === task.payee_address
    )
      throw forbidden("only an assigned reviewer may score");
    const latest = await latestReview(tx, task);
    if (
      !latest ||
      !reviewable(task) ||
      latest.status === "pending_chain" ||
      latest.revision !== revision
    ) {
      throw conflict("INVALID_STATE", "only the latest confirmed submission can be reviewed");
    }
    if (latest.mean !== null) throw conflict("INVALID_STATE", "the rubric review is complete");
    if (scores.length !== rubric.criteria.length)
      throw badRequest("submit one score per criterion");
    if (
      (
        await tx.query(
          "select 1 from rubric_scores where submission_id = $1 and reviewer = $2 limit 1",
          [latest.id, user.address],
        )
      ).rowCount
    )
      throw conflict("INVALID_STATE", "this reviewer already submitted scores");
    await tx.query(
      "insert into rubric_reviews (submission_id) values ($1) on conflict do nothing",
      [latest.id],
    );
    await tx.query(
      "insert into rubric_scores (submission_id, reviewer, criterion, score) " +
        "select $1, $2, ord, score from unnest($3::int[]) with ordinality as scores(score, ord)",
      [latest.id, user.address, scores],
    );
    const { rows } = await tx.query<{ mean: number }>(
      "update rubric_reviews set mean = aggregate.mean from " +
        "(select avg(score) as mean from rubric_scores where submission_id = $1 having count(*) = $2) aggregate " +
        "where submission_id = $1 returning rubric_reviews.mean::float8",
      [latest.id, rubric.criteria.length * rubric.reviewers.length],
    );
    return rows[0] ? { complete: true, mean: rows[0].mean } : { complete: false };
  });
}

export async function requireCompletedRubric(tx: Tx, task: TaskRow) {
  if (task.task_type !== "rubric") return;
  if ((await latestReview(tx, task))?.mean == null) {
    throw conflict(
      "RUBRIC_PENDING",
      "the latest submission still needs its assigned rubric reviews",
    );
  }
}
