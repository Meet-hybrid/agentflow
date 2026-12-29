import {
  createTaskRequest,
  jsFunctionSpecSchema,
  regexExtractSpecSchema,
  runCsvAggregate,
  substituteTaskTemplate,
  type TaskTemplateRequest,
  taskTemplateVariableNames,
  type updateTaskTemplateRequest,
} from "@agentflow/shared";
import type { z } from "zod";
import type { UserPrincipal } from "../auth.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/pool.ts";
import { badRequest, notFound } from "../errors.ts";
import { assetFor, createTask } from "./tasks.ts";

interface TemplateRow {
  id: string;
  owner_id: string;
  title: string;
  description: string;
  acceptance_criteria: string;
  category: string;
  task_type: string;
  spec: unknown;
  reward_asset: string;
  reward_amount: string;
  deadline_length_seconds: number;
  created_at: Date;
  updated_at: Date;
}

export function templateView(row: TemplateRow) {
  const taskFields = {
    title: row.title,
    description: row.description,
    acceptanceCriteria: row.acceptance_criteria,
    category: row.category,
    spec: row.spec,
  };
  return {
    id: row.id,
    ...taskFields,
    taskType: row.task_type,
    reward: { asset: row.reward_asset, amount: row.reward_amount },
    deadlineLengthSeconds: row.deadline_length_seconds,
    variables: taskTemplateVariableNames({
      ...taskFields,
      reward: { amount: row.reward_amount },
    }),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function validate(config: Config, req: Partial<TaskTemplateRequest>) {
  if (req.reward) assetFor(config, req.reward.asset);
  if (req.spec && taskTemplateVariableNames(req.spec).length === 0) {
    if (req.spec.type === "js-function") {
      const result = jsFunctionSpecSchema.safeParse(req.spec);
      if (!result.success) {
        throw badRequest(
          "task input is invalid",
          result.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        );
      }
      return;
    }
    if (req.spec.type === "regex-extract") {
      // The pattern itself runs, isolated, when a task is created from the template.
      const result = regexExtractSpecSchema.safeParse(req.spec);
      if (!result.success) {
        throw badRequest(
          "task input is invalid",
          result.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        );
      }
      return;
    }
    try {
      runCsvAggregate(req.spec);
    } catch (e) {
      throw badRequest(`task input is not executable: ${(e as Error).message}`);
    }
  }
}

export async function createTemplate(
  db: Db,
  config: Config,
  user: UserPrincipal,
  req: TaskTemplateRequest,
) {
  validate(config, req);
  const { rows } = await db.query<TemplateRow>(
    `insert into task_templates (owner_id, title, description, acceptance_criteria, category,
       task_type, spec, reward_asset, reward_amount, deadline_length_seconds)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
    [
      user.id,
      req.title,
      req.description,
      req.acceptanceCriteria,
      req.category,
      req.spec.type,
      req.spec,
      req.reward.asset,
      req.reward.amount,
      req.deadlineLengthSeconds,
    ],
  );
  return templateView(rows[0] as TemplateRow);
}

export async function listTemplates(db: Db, user: UserPrincipal) {
  const { rows } = await db.query<TemplateRow>(
    "select * from task_templates where owner_id = $1 order by updated_at desc limit 100",
    [user.id],
  );
  return rows.map(templateView);
}

async function owned(db: Db, user: UserPrincipal, id: string): Promise<TemplateRow> {
  const { rows } = await db.query<TemplateRow>(
    "select * from task_templates where id = $1 and owner_id = $2",
    [id, user.id],
  );
  if (!rows[0]) throw notFound("template");
  return rows[0];
}

export async function getTemplate(db: Db, user: UserPrincipal, id: string) {
  return templateView(await owned(db, user, id));
}

export async function updateTemplate(
  db: Db,
  config: Config,
  user: UserPrincipal,
  id: string,
  req: z.infer<typeof updateTaskTemplateRequest>,
) {
  if (Object.keys(req).length === 0) throw badRequest("nothing to update");
  validate(config, req);
  const current = await owned(db, user, id);
  const merged: TaskTemplateRequest = {
    title: req.title ?? current.title,
    description: req.description ?? current.description,
    acceptanceCriteria: req.acceptanceCriteria ?? current.acceptance_criteria,
    category: req.category ?? current.category,
    spec: req.spec ?? (current.spec as TaskTemplateRequest["spec"]),
    reward: req.reward ?? { asset: current.reward_asset, amount: current.reward_amount },
    deadlineLengthSeconds: req.deadlineLengthSeconds ?? current.deadline_length_seconds,
  };
  try {
    taskTemplateVariableNames(merged);
  } catch (error) {
    throw badRequest(error instanceof Error ? error.message : "invalid template variables");
  }
  const { rows } = await db.query<TemplateRow>(
    `update task_templates set title=$3, description=$4, acceptance_criteria=$5, category=$6,
       task_type=$7, spec=$8, reward_asset=$9, reward_amount=$10,
       deadline_length_seconds=$11, updated_at=now()
     where id=$1 and owner_id=$2 returning *`,
    [
      id,
      user.id,
      merged.title,
      merged.description,
      merged.acceptanceCriteria,
      merged.category,
      merged.spec.type,
      merged.spec,
      merged.reward.asset,
      merged.reward.amount,
      merged.deadlineLengthSeconds,
    ],
  );
  return templateView(rows[0] as TemplateRow);
}

export async function deleteTemplate(db: Db, user: UserPrincipal, id: string) {
  const { rowCount } = await db.query(
    "delete from task_templates where id = $1 and owner_id = $2",
    [id, user.id],
  );
  if (!rowCount) throw notFound("template");
  return { ok: true };
}

export async function instantiateTemplate(
  db: Db,
  config: Config,
  user: UserPrincipal,
  id: string,
  variables: Record<string, string>,
) {
  const row = await owned(db, user, id);
  const template: TaskTemplateRequest = {
    title: row.title,
    description: row.description,
    acceptanceCriteria: row.acceptance_criteria,
    category: row.category,
    spec: row.spec as TaskTemplateRequest["spec"],
    reward: { asset: row.reward_asset, amount: row.reward_amount },
    deadlineLengthSeconds: row.deadline_length_seconds,
  };
  let resolved: TaskTemplateRequest;
  try {
    resolved = substituteTaskTemplate(template, variables);
  } catch (error) {
    throw badRequest(error instanceof Error ? error.message : "invalid template variables");
  }
  const deadlineSafetySeconds = resolved.deadlineLengthSeconds < 89 * 86_400 ? 1 : 0;
  const request = createTaskRequest.safeParse({
    title: resolved.title,
    description: resolved.description,
    acceptanceCriteria: resolved.acceptanceCriteria,
    category: resolved.category,
    spec: resolved.spec,
    reward: resolved.reward,
    deadline: new Date(
      Date.now() + (resolved.deadlineLengthSeconds + deadlineSafetySeconds) * 1000,
    ).toISOString(),
  });
  if (!request.success) {
    throw badRequest(
      "template values do not produce a valid task",
      request.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    );
  }
  return createTask(db, config, user, request.data);
}
