import { randomBytes, randomUUID } from "node:crypto";
import {
  applyOffchain,
  type CreateTaskRequest,
  type CsvAggregateSpec,
  checkAction,
  createTaskRequest,
  type HistoryQuery,
  hashJson,
  type JsFunctionSpec,
  type JsonSchemaValidateSpec,
  jsHiddenTestsSchema,
  type NotificationType,
  OUTPUT_SCHEMAS,
  type RegexExtractSpec,
  type Role,
  type rubricReviewRequest,
  rubricReviewSpecSchema,
  rubricScoresSchema,
  runCsvAggregate,
  submissionDigest,
  type submissionRequest,
  type TaskSort,
  type TaskStatus,
  type TaskType,
  type taskListQuery,
  type UpdateTaskRequest,
} from "@agentflow/shared";
import { runJsFunctionTestsInContainer } from "@agentflow/shared/js-function-container";
import { runJsFunctionTestsIsolated } from "@agentflow/shared/js-function-runner";
import { runJsonSchemaValidateIsolated } from "@agentflow/shared/json-schema-validate-runner";
import { runRegexExtractIsolated } from "@agentflow/shared/regex-extract-runner";
import { fromBaseUnits, toBaseUnits } from "@agentflow/stellar";
import type { z } from "zod";
import type { AgentPrincipal, Principal, UserPrincipal } from "../auth.ts";
import type { Config } from "../config.ts";
import { type Db, isUniqueViolation, type Tx, withTx } from "../db/pool.ts";
import { badRequest, conflict, forbidden, notFound } from "../errors.ts";
import { type CursorValue, decodeCursor, encodeCursor, timeText } from "./cursor.ts";
import { canViewTask as canViewPrivateTask, insertInvitesTx } from "./invites.ts";
import { getActiveTeamRole, requireActiveTeamRole } from "./teams.ts";
import { enqueueWebhookDeliveries } from "./webhooks.ts";

export interface TaskRow {
  id: string;
  onchain_id: string;
  client_id: string;
  client_address: string;
  team_id: string | null;
  title: string;
  description: string;
  acceptance_criteria: string;
  category: string;
  task_type: string;
  spec: unknown;
  /** Client-only js-function tests; never exposed except to the client. */
  hidden_tests: unknown;
  spec_sha256: string;
  asset_code: string;
  asset_contract: string;
  amount: string;
  deadline: Date;
  max_duration_seconds: number;
  status: TaskStatus;
  assigned_agent_id: string | null;
  assigned_agent_name: string | null;
  assigned_agent_operator_id: string | null;
  payee_address: string | null;
  rejections: number;
  review_window_seconds: number | null;
  submitted_at: Date | null;
  is_private: boolean;
  latest_revision?: number | null;
  revision_count?: number;
  created_at_text?: string;
  deadline_text?: string;
  created_at: Date;
  updated_at: Date;
  updated_at_token?: string;
}

const TASK_COLUMNS = `t.*, case when u.deleted_at is not null then 'deleted-account' else u.stellar_address end as client_address, a.name as assigned_agent_name,
         a.operator_id as assigned_agent_operator_id,
         to_char(t.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as updated_at_token,
         ${timeText("t.created_at")} as created_at_text,
         ${timeText("t.deadline")} as deadline_text,
         (select max(s.revision)::int from submissions s where s.task_id = t.id) as latest_revision,
         (select count(*)::int from submissions s where s.task_id = t.id) as revision_count`;
const TASK_FROM = `from tasks t
  join users u on u.id = t.client_id
  left join agents a on a.id = t.assigned_agent_id`;
export const TASK_SELECT = `select ${TASK_COLUMNS} ${TASK_FROM}`;

export function assetFor(config: Config, code: string) {
  const asset = config.ASSETS.find((a) => a.code === code);
  if (!asset) throw badRequest(`unsupported asset ${code}`);
  return asset;
}

/**
 * The task as `viewer` may see it. Hidden tests are included only with the
 * spec and only for the task's own client — agents, other users and
 * unauthenticated callers never receive them, on any route.
 */
export function taskView(
  config: Config,
  row: TaskRow,
  opts: { includeSpec: boolean; viewer?: Principal | null },
) {
  const asset = config.ASSETS.find((a) => a.code === row.asset_code);
  const isClient = opts.viewer?.kind === "user" && opts.viewer.id === row.client_id;
  const hiddenTests = jsHiddenTestsSchema.safeParse(row.hidden_tests);
  return {
    id: row.id,
    onchainId: row.onchain_id,
    title: row.title,
    description: row.description,
    acceptanceCriteria: row.acceptance_criteria,
    category: row.category,
    taskType: row.task_type,
    ...(opts.includeSpec ? { spec: row.spec } : {}),
    ...(opts.includeSpec && isClient && hiddenTests.success && hiddenTests.data.length
      ? { hiddenTests: hiddenTests.data }
      : {}),
    specSha256: row.spec_sha256,
    status: row.status,
    reward: {
      asset: row.asset_code,
      assetContract: row.asset_contract,
      amount: fromBaseUnits(BigInt(row.amount), asset?.decimals ?? 7),
      baseUnits: row.amount,
    },
    deadline: row.deadline.toISOString(),
    constraints: { maxDurationSeconds: row.max_duration_seconds },
    client: { id: row.client_id, address: row.client_address },
    teamId: row.team_id,
    assignedAgent: row.assigned_agent_id
      ? {
          id: row.assigned_agent_id,
          name: row.assigned_agent_name,
          payoutAddress: row.payee_address,
        }
      : null,
    rejections: row.rejections,
    reviewWindowSeconds: row.review_window_seconds,
    submittedAt: row.submitted_at?.toISOString() ?? null,
    isPrivate: row.is_private,
    latestRevision: row.latest_revision ?? null,
    revisionCount: row.revision_count ?? 0,
    escrow: { contractId: config.ESCROW_CONTRACT_ID, network: config.STELLAR_NETWORK_PASSPHRASE },
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at_token ?? row.updated_at.toISOString(),
  };
}

export async function recordEvent(
  q: Db | Tx,
  e: {
    taskId: string;
    actor: { type: "user" | "agent" | "system" | "chain"; id?: string | null };
    action: string;
    from?: TaskStatus | null;
    to?: TaskStatus | null;
    detail?: Record<string, unknown>;
  },
) {
  const { rows } = await q.query<{ id: string }>(
    `insert into task_events (task_id, actor_type, actor_id, action, from_status, to_status, detail)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [
      e.taskId,
      e.actor.type,
      e.actor.id ?? null,
      e.action,
      e.from ?? null,
      e.to ?? null,
      e.detail ?? {},
    ],
  );
  const eventId = rows[0]?.id;
  if (eventId) {
    await q.query("select pg_notify($1, $2)", [
      "task_changes",
      JSON.stringify({ taskId: e.taskId, eventId, action: e.action }),
    ]);
    if (e.to && e.to !== e.from) {
      await enqueueWebhookDeliveries(q, e.taskId, eventId, e.from ?? null, e.to, e.action);
    } else if (e.action === "apply") {
      await enqueueWebhookDeliveries(
        q,
        e.taskId,
        eventId,
        null,
        null,
        e.action,
        "task.application_received",
      );
    } else if (e.action === "extend_deadline_confirmed") {
      await enqueueWebhookDeliveries(
        q,
        e.taskId,
        eventId,
        null,
        null,
        e.action,
        "task.deadline_extended",
      );
    }
  }
}

export async function lockTask(tx: Tx, taskId: string): Promise<TaskRow> {
  const { rows } = await tx.query<TaskRow>(`${TASK_SELECT} where t.id = $1 for update of t`, [
    taskId,
  ]);
  if (!rows[0]) throw notFound("task");
  return rows[0];
}

export async function getTask(db: Db | Tx, taskId: string): Promise<TaskRow> {
  const { rows } = await db.query<TaskRow>(`${TASK_SELECT} where t.id = $1`, [taskId]);
  if (!rows[0]) throw notFound("task");
  return rows[0];
}

/** The caller's role on a task, or null if they have none. */
export function roleOn(config: Config, task: TaskRow, who: Principal): Role | null {
  if (who.kind === "agent") return task.assigned_agent_id === who.id ? "agent" : null;
  // A client is never the arbiter of their own task, even if the addresses match.
  if (who.id === task.client_id) return "client";
  if (task.assigned_agent_operator_id === who.id) return "agent";
  if (who.address === config.ARBITER_ADDRESS) return "arbiter";
  return null;
}

// ---------------------------------------------------------------------------

export async function createTask(
  db: Db,
  config: Config,
  user: UserPrincipal,
  req: CreateTaskRequest,
  taskId: string = randomUUID(),
) {
  const asset = assetFor(config, req.reward.asset);
  const amount = toBaseUnits(req.reward.amount, asset.decimals);
  const deadline = new Date(req.deadline);
  const now = Date.now();
  if (deadline.getTime() < now + 10 * 60_000)
    throw badRequest("deadline must be at least 10 minutes away");
  if (deadline.getTime() > now + 89 * 86_400_000)
    throw badRequest("deadline must be within 89 days");

  // Validate that the task can actually be executed before accepting it.
  // (js-function specs are fully checked by their schema; whether a solution
  // exists is up to the client.)
  if (req.spec.type === "csv-aggregate") {
    try {
      runCsvAggregate(req.spec);
    } catch (e) {
      throw badRequest(`task input is not executable: ${(e as Error).message}`);
    }
  }
  if (req.spec.type === "regex-extract") {
    // Isolated and time-limited: a client's pattern must never block the API.
    const result = await runRegexExtractIsolated(req.spec, { timeoutMs: CREATE_CHECK_TIMEOUT_MS });
    if ("error" in result) throw badRequest(`task input is not executable: ${result.error}`);
  }
  if (req.spec.type === "json-schema-validate") {
    const result = await runJsonSchemaValidateIsolated(req.spec, {
      timeoutMs: CREATE_CHECK_TIMEOUT_MS,
    });
    if ("error" in result) throw badRequest(`task input is not executable: ${result.error}`);
  }

  if (req.teamId) {
    await requireActiveTeamRole(db, req.teamId, user.id);
  }

  const onchainId = randomBytes(32).toString("hex");
  const specSha256 = await hashJson(req.spec);
  return withTx(db, async (tx) => {
    const { rows } = await tx.query<{ id: string }>(
      `insert into tasks (id,onchain_id, client_id, team_id, title, description, acceptance_criteria, category, task_type,
         spec, hidden_tests, spec_sha256, asset_code, asset_contract, amount, deadline,
         max_duration_seconds, status, is_private)
       values ($18,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'draft',$17) returning id`,
      [
        onchainId,
        user.id,
        req.teamId ?? null,
        req.title,
        req.description,
        req.acceptanceCriteria,
        req.category,
        req.spec.type,
        req.spec,
        // Stringified: node-pg would otherwise send a JS array as a
        // Postgres array literal, not JSON. Null when there are none.
        req.hiddenTests?.length ? JSON.stringify(req.hiddenTests) : null,
        specSha256,
        asset.code,
        asset.contractId,
        amount.toString(),
        deadline,
        req.constraints.maxDurationSeconds,
        req.isPrivate,
        taskId,
      ],
    );
    const id = (rows[0] as { id: string }).id;
    await recordEvent(tx, {
      taskId: id,
      actor: { type: "user", id: user.id },
      action: "create",
      to: "draft",
      detail: req.isPrivate ? { isPrivate: true } : {},
    });
    // A receipt for the client, so the usual "skip the actor" rule does not apply.
    await notify(tx, id, "created", id, [user.id], null);
    const created = await getTask(tx, id);
    if (req.invitedAddresses?.length) {
      await insertInvitesTx(tx, created, user, req.invitedAddresses);
    }
    return created;
  });
}

export async function updateDraft(
  db: Db,
  config: Config,
  user: UserPrincipal,
  taskId: string,
  patch: UpdateTaskRequest,
) {
  return withTx(db, async (tx) => {
    const task = await lockTask(tx, taskId);
    if (task.client_id !== user.id) throw notFound("task");
    if (task.status !== "draft") throw conflict("INVALID_STATE", "only drafts can be edited");
    if (patch.updatedAt !== task.updated_at_token) {
      throw conflict("DRAFT_STALE", "this draft changed since it was loaded; reload before saving");
    }
    const activeFunding = await tx.query(
      `select 1 from chain_ops where task_id = $1 and action = 'fund'
         and status in ('submitted', 'confirmed') limit 1`,
      [task.id],
    );
    if (activeFunding.rowCount) {
      throw conflict("TX_IN_FLIGHT", "a funding transaction is already submitted for this draft");
    }

    const currentAsset = assetFor(config, task.asset_code);
    const hiddenTests = jsHiddenTestsSchema.safeParse(task.hidden_tests);
    const merged = createTaskRequest.safeParse({
      title: patch.title ?? task.title,
      description: patch.description ?? task.description,
      acceptanceCriteria: patch.acceptanceCriteria ?? task.acceptance_criteria,
      category: patch.category ?? task.category,
      spec: patch.spec ?? task.spec,
      ...(patch.hiddenTests !== undefined
        ? { hiddenTests: patch.hiddenTests }
        : hiddenTests.success && hiddenTests.data.length
          ? { hiddenTests: hiddenTests.data }
          : {}),
      reward: {
        asset: patch.reward?.asset ?? task.asset_code,
        amount: patch.reward?.amount ?? fromBaseUnits(BigInt(task.amount), currentAsset.decimals),
      },
      deadline: patch.deadline ?? task.deadline.toISOString(),
      constraints: patch.constraints ?? { maxDurationSeconds: task.max_duration_seconds },
    });
    if (!merged.success) {
      throw badRequest(
        "invalid merged task draft",
        merged.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      );
    }
    const value = merged.data;
    const asset = assetFor(config, value.reward.asset);
    let amount: bigint;
    try {
      amount = toBaseUnits(value.reward.amount, asset.decimals);
    } catch (error) {
      throw badRequest((error as Error).message);
    }
    const deadline = new Date(value.deadline);
    if (deadline.getTime() < Date.now() + 10 * 60_000) {
      throw badRequest("deadline must be at least 10 minutes away");
    }
    if (deadline.getTime() > Date.now() + 89 * 86_400_000) {
      throw badRequest("deadline must be within 89 days");
    }
    if (value.spec.type === "csv-aggregate") {
      try {
        runCsvAggregate(value.spec);
      } catch (error) {
        throw badRequest(`task input is not executable: ${(error as Error).message}`);
      }
    }
    if (value.spec.type === "regex-extract") {
      const result = await runRegexExtractIsolated(value.spec, {
        timeoutMs: CREATE_CHECK_TIMEOUT_MS,
      });
      if ("error" in result) throw badRequest(`task input is not executable: ${result.error}`);
    }
    if (value.spec.type === "json-schema-validate") {
      const result = await runJsonSchemaValidateIsolated(value.spec, {
        timeoutMs: CREATE_CHECK_TIMEOUT_MS,
      });
      if ("error" in result) throw badRequest(`task input is not executable: ${result.error}`);
    }
    const specSha256 = await hashJson(value.spec);
    await tx.query(
      `update tasks set title=$2, description=$3, acceptance_criteria=$4, category=$5, task_type=$6,
         spec=$7, hidden_tests=$8, spec_sha256=$9, asset_code=$10, asset_contract=$11,
         amount=$12, deadline=$13, max_duration_seconds=$14,
         updated_at=greatest(clock_timestamp(), $15::timestamptz + interval '1 microsecond')
       where id=$1 and updated_at=$15::timestamptz`,
      [
        task.id,
        value.title,
        value.description,
        value.acceptanceCriteria,
        value.category,
        value.spec.type,
        JSON.stringify(value.spec),
        value.hiddenTests?.length ? JSON.stringify(value.hiddenTests) : null,
        specSha256,
        asset.code,
        asset.contractId,
        amount.toString(),
        deadline,
        value.constraints.maxDurationSeconds,
        patch.updatedAt,
      ],
    );
    await tx.query(
      "update chain_ops set status='superseded', updated_at=now() where task_id=$1 and status='prepared'",
      [task.id],
    );
    await recordEvent(tx, {
      taskId: task.id,
      actor: { type: "user", id: user.id },
      action: "edit_draft",
      from: "draft",
      to: "draft",
    });
    return getTask(tx, task.id);
  });
}

const TASK_ORDER: Record<
  TaskSort,
  { column: "created_at" | "amount" | "deadline"; direction: "asc" | "desc" }
> = {
  newest: { column: "created_at", direction: "desc" },
  oldest: { column: "created_at", direction: "asc" },
  reward_desc: { column: "amount", direction: "desc" },
  reward_asc: { column: "amount", direction: "asc" },
  deadline_asc: { column: "deadline", direction: "asc" },
  deadline_desc: { column: "deadline", direction: "desc" },
};
const TASK_CURSOR = {
  created_at: { type: "time", cast: "timestamptz", key: "created_at_text" },
  amount: { type: "amount", cast: "numeric", key: "amount" },
  deadline: { type: "time", cast: "timestamptz", key: "deadline_text" },
} as const;

type TaskListQuery = z.infer<typeof taskListQuery>;
type TaskFacet = "category" | "status" | "taskType";

/**
 * The visibility and filter clauses shared by the task list and its facet
 * counts. `omit` leaves one filter out so a facet counts the tasks that would
 * match if that filter were cleared.
 */
function taskFilters(config: Config, who: Principal | null, q: TaskListQuery, omit?: TaskFacet) {
  const where: string[] = [];
  const args: unknown[] = [];
  const arg = (v: unknown) => {
    args.push(v);
    return `$${args.length}`;
  };
  const searchParameter = q.q ? arg(q.q) : null;
  if (q.mine === "client") {
    if (who?.kind !== "user") throw forbidden("sign in as a client to list your tasks");
    const uid = arg(who.id);
    where.push(
      `(t.client_id = ${uid} or t.team_id in (select team_id from team_members where user_id = ${uid} and status = 'active'))`,
    );
  } else if (q.mine === "agent") {
    if (who?.kind !== "agent") throw forbidden("authenticate as an agent to list its tasks");
    where.push(`t.assigned_agent_id = ${arg(who.id)}`);
  } else {
    // Drafts are private to their client (or active team members).
    if (who?.kind === "user") {
      const uid = arg(who.id);
      where.push(
        `(t.status <> 'draft' or t.client_id = ${uid} or t.team_id in (select team_id from team_members where user_id = ${uid} and status = 'active'))`,
      );
    } else {
      where.push("t.status <> 'draft'");
    }
    // Private tasks are visible only to the client, invited agents, assigned agent/operator, and arbiter.
    if (!who) {
      where.push("t.is_private = false");
    } else if (who.kind === "user") {
      if (who.address !== config.ARBITER_ADDRESS) {
        const uid = arg(who.id);
        const uaddr = arg(who.address);
        where.push(
          `(t.is_private = false or t.client_id = ${uid} or a.operator_id = ${uid} or exists (
            select 1 from task_invitations ti
            where ti.task_id = t.id and ti.status <> 'revoked'
              and (ti.agent_address = ${uaddr} or exists (
                select 1 from agents ag where ag.operator_id = ${uid} and ag.payout_address = ti.agent_address
              ))
          ))`,
        );
      }
    } else {
      const aid = arg(who.id);
      const paddr = arg(who.payoutAddress);
      where.push(
        `(t.is_private = false or t.assigned_agent_id = ${aid} or exists (
          select 1 from task_invitations ti
          where ti.task_id = t.id and ti.agent_address = ${paddr} and ti.status <> 'revoked'
        ))`,
      );
    }
  }
  if (omit !== "status" && q.status?.length) where.push(`t.status = any(${arg(q.status)})`);
  if (omit !== "taskType" && q.taskType) where.push(`t.task_type = ${arg(q.taskType)}`);
  if (omit !== "category" && q.category?.length) where.push(`t.category = any(${arg(q.category)})`);
  if (q.asset) where.push(`t.asset_code = ${arg(q.asset)}`);
  if (q.minReward || q.maxReward) {
    const asset = assetFor(config, q.asset ?? config.ASSETS[0]?.code ?? "XLM");
    if (q.minReward)
      where.push(`t.amount >= ${arg(toBaseUnits(q.minReward, asset.decimals).toString())}`);
    if (q.maxReward)
      where.push(`t.amount <= ${arg(toBaseUnits(q.maxReward, asset.decimals).toString())}`);
  }
  if (searchParameter) {
    where.push(`t.search_vector @@ websearch_to_tsquery('english', ${searchParameter})`);
  }
  return { where, args, arg, searchParameter };
}

/** Counts per category, status and task type for the current filters (#216). */
export async function taskFacets(db: Db, config: Config, who: Principal | null, q: TaskListQuery) {
  const columns = { category: "t.category", status: "t.status", taskType: "t.task_type" } as const;
  const entries = await Promise.all(
    (Object.keys(columns) as TaskFacet[]).map(async (facet) => {
      const { where, args } = taskFilters(config, who, q, facet);
      const { rows } = await db.query<{ value: string; count: number }>(
        `select ${columns[facet]} as value, count(*)::int as count ${TASK_FROM}
         where ${where.join(" and ")}
         group by ${columns[facet]} order by count desc, value asc`,
        args,
      );
      return [facet, rows.map((r) => ({ value: r.value, count: r.count }))] as const;
    }),
  );
  return Object.fromEntries(entries) as Record<TaskFacet, { value: string; count: number }[]>;
}

export async function listTasks(db: Db, config: Config, who: Principal | null, q: TaskListQuery) {
  const { where, args, arg, searchParameter } = taskFilters(config, who, q);
  const searchMarkers = searchParameter
    ? {
        start: `AFSTART${randomBytes(16).toString("hex")}AF`,
        stop: `AFSTOP${randomBytes(16).toString("hex")}AF`,
      }
    : null;
  const selectSearch = searchParameter
    ? `, ts_rank_cd(t.search_vector, websearch_to_tsquery('english', ${searchParameter})) as search_rank,
       ts_headline(
         'english',
         concat_ws(' ', t.title, t.description, t.acceptance_criteria,
           case when t.task_type = 'js-function' then t.spec ->> 'prompt' end),
         websearch_to_tsquery('english', ${searchParameter}),
         ${arg(
           `StartSel=${searchMarkers?.start},StopSel=${searchMarkers?.stop},MaxFragments=1,MaxWords=24,MinWords=8`,
         )}
       ) as search_snippet`
    : "";
  // The id tiebreaker keeps the order stable when the sort keys are equal.
  const sorts = q.sort ?? (["newest"] as const);
  const keys = sorts.map((sort) => TASK_ORDER[sort]);
  const order = searchParameter
    ? ["search_rank desc", "t.created_at desc", "t.id asc"]
    : [...keys.map((key) => `t.${key.column} ${key.direction}`), "t.id asc"];
  let offset = q.offset;
  if (q.cursor && searchParameter) {
    // Relevance is not a column to continue from, so a search cursor holds its position.
    offset = Number(decodeCursor(q.cursor, "search", [], "integer").id);
  } else if (q.cursor) {
    const cursor = decodeCursor(
      q.cursor,
      sorts.join(","),
      keys.map((key) => TASK_CURSOR[key.column].type),
      "uuid",
    );
    // Rows after the cursor: equal on the first keys and past it on the next one.
    const equal: string[] = [];
    const after: string[] = [];
    for (const [i, key] of keys.entries()) {
      const value = `${arg(cursor.values[i])}::${TASK_CURSOR[key.column].cast}`;
      const past = `t.${key.column} ${key.direction === "asc" ? ">" : "<"} ${value}`;
      after.push([...equal, past].join(" and "));
      equal.push(`t.${key.column} = ${value}`);
    }
    after.push([...equal, `t.id > ${arg(cursor.id)}::uuid`].join(" and "));
    where.push(`(${after.map((clause) => `(${clause})`).join(" or ")})`);
  }
  const paged = q.cursor !== undefined;
  const { rows } = await db.query<TaskRow & { search_snippet?: string; search_rank?: number }>(
    `select ${TASK_COLUMNS} ${selectSearch} ${TASK_FROM}
     where ${where.join(" and ")} order by ${order.join(", ")}
     limit ${arg(paged ? q.limit + 1 : q.limit)} offset ${arg(offset)}`,
    args,
  );
  const items = rows.slice(0, q.limit).map((r) => ({
    ...taskView(config, r, { includeSpec: false }),
    ...(searchParameter
      ? {
          searchSnippet: safeSearchSnippet(
            r.search_snippet ?? "",
            searchMarkers?.start ?? "",
            searchMarkers?.stop ?? "",
          ),
        }
      : {}),
  }));
  if (!paged) return items;
  const last = rows.length > q.limit ? rows[q.limit - 1] : undefined;
  if (searchParameter) {
    const id = String(offset + q.limit);
    return { items, nextCursor: last ? encodeCursor({ sort: "search", values: [], id }) : null };
  }
  return {
    items,
    nextCursor: last
      ? encodeCursor({
          sort: sorts.join(","),
          values: keys.map((key) => String(last[TASK_CURSOR[key.column].key])),
          id: last.id,
        })
      : null,
  };
}

function safeSearchSnippet(value: string, start: string, stop: string) {
  const escapeHtml = (text: string) =>
    text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  return value
    .split(new RegExp(`(${start}|${stop})`))
    .map((part) => (part === start ? "<mark>" : part === stop ? "</mark>" : escapeHtml(part)))
    .join("");
}

export async function canViewTask(db: Db | Tx, task: TaskRow, who: Principal | null) {
  if (task.status !== "draft") return true;
  if (who?.kind !== "user") return false;
  if (task.team_id) return (await getActiveTeamRole(db, task.team_id, who.id)) !== null;
  return who.id === task.client_id;
}

export async function cancelDraft(db: Db, user: UserPrincipal, taskId: string) {
  return withTx(db, async (tx) => {
    const task = await lockTask(tx, taskId);
    if (task.team_id) {
      await requireActiveTeamRole(tx, task.team_id, user.id, ["owner", "admin"]);
    } else if (task.client_id !== user.id) {
      throw forbidden("only the client can cancel this task");
    }
    const inflight = await tx.query(
      "select 1 from chain_ops where task_id = $1 and status = 'submitted'",
      [taskId],
    );
    if (inflight.rowCount) throw conflict("TX_IN_FLIGHT", "a funding transaction is in flight");
    const to = applyOffchainOr409("cancel_draft", task.status, "client");
    await tx.query("update tasks set status = $2, updated_at = now() where id = $1", [taskId, to]);
    await tx.query(
      "update chain_ops set status = 'superseded', updated_at = now() where task_id = $1 and status = 'prepared'",
      [taskId],
    );
    await recordEvent(tx, {
      taskId,
      actor: { type: "user", id: user.id },
      action: "cancel_draft",
      from: task.status,
      to,
    });
    return getTask(tx, taskId);
  });
}

function applyOffchainOr409(
  action: Parameters<typeof applyOffchain>[0],
  status: TaskStatus,
  role: Role,
) {
  const err = checkAction(action, status, role);
  if (err)
    throw err.code === "FORBIDDEN"
      ? forbidden(err.message)
      : conflict("INVALID_STATE", err.message);
  return applyOffchain(action, status, role);
}

// ----- Applications -----------------------------------------------------------

export async function apply(db: Db, agent: AgentPrincipal, taskId: string, message: string) {
  const selectExisting = () =>
    db.query(
      "select id, task_id, agent_id, message, status, created_at from applications where task_id = $1 and agent_id = $2",
      [taskId, agent.id],
    );
  // Idempotent: applying again returns the existing application.
  const existing = await selectExisting();
  if (existing.rows[0]) return existing.rows[0];
  const task = await getTask(db, taskId);
  if (task.is_private) {
    const invited = await db.query(
      `select 1 from task_invitations
       where task_id = $1 and agent_address = $2 and status in ('pending', 'accepted')
       limit 1`,
      [taskId, agent.payoutAddress],
    );
    if (!invited.rowCount) throw notFound("task");
  }
  if (task.status !== "open") throw conflict("INVALID_STATE", `task is ${task.status}, not open`);
  if (!agent.capabilities.some((c) => c.taskType === task.task_type)) {
    throw forbidden(`agent has no ${task.task_type} capability`);
  }
  if (task.client_id === agent.operatorId)
    throw forbidden("an operator cannot apply to their own task");
  try {
    return await withTx(db, async (tx) => {
      const { rows } = await tx.query(
        `insert into applications (task_id, agent_id, message) values ($1, $2, $3)
       returning id, task_id, agent_id, message, status, created_at`,
        [taskId, agent.id, message],
      );
      await recordEvent(tx, { taskId, actor: { type: "agent", id: agent.id }, action: "apply" });
      await notify(tx, taskId, "application", rows[0].id, [task.client_id], agent.operatorId);
      return rows[0];
    });
  } catch (e) {
    if (isUniqueViolation(e)) return (await selectExisting()).rows[0];
    throw e;
  }
}

export async function listApplications(db: Db, config: Config, who: Principal, taskId: string) {
  const task = await getTask(db, taskId);
  if (!(await canViewPrivateTask(db, config, task, who))) throw notFound("task");
  let isClient = who.kind === "user" && who.id === task.client_id;
  if (!isClient && who.kind === "user" && task.team_id) {
    const teamRole = await getActiveTeamRole(db, task.team_id, who.id);
    isClient = teamRole === "owner" || teamRole === "admin";
  }
  const ownerFilter = isClient
    ? ""
    : who.kind === "agent"
      ? "and ap.agent_id = $2"
      : "and ag.operator_id = $2";
  const { rows } = await db.query(
    `select ap.id, ap.agent_id, ag.name as agent_name, ag.payout_address, ag.description as agent_description,
            ap.message, ap.status, ap.created_at
     from applications ap join agents ag on ag.id = ap.agent_id
     where ap.task_id = $1 ${ownerFilter} order by ap.created_at`,
    isClient ? [taskId] : [taskId, who.id],
  );
  return rows;
}

export async function withdrawApplication(
  db: Db,
  who: Principal,
  taskId: string,
  applicationId: string,
) {
  return withTx(db, async (tx) => {
    const task = await lockTask(tx, taskId);
    const { rows } = await tx.query<{
      id: string;
      agent_id: string;
      operator_id: string;
      status: string;
    }>(
      `select ap.id, ap.agent_id, ag.operator_id, ap.status
       from applications ap join agents ag on ag.id = ap.agent_id
       where ap.id = $1 and ap.task_id = $2
       for update of ap`,
      [applicationId, taskId],
    );
    const application = rows[0];
    if (
      !application ||
      (who.kind === "agent" ? application.agent_id !== who.id : application.operator_id !== who.id)
    ) {
      throw notFound("application");
    }
    if (task.status !== "open") {
      throw conflict("INVALID_STATE", `task is ${task.status}, not open`);
    }
    if (application.status !== "pending") {
      throw conflict("INVALID_STATE", `application is ${application.status}`);
    }

    const accepting = await tx.query(
      `select 1 from chain_ops
       where task_id = $1 and action = 'accept_application'
         and params ->> 'applicationId' = $2 and status in ('prepared', 'submitted')
       limit 1`,
      [taskId, applicationId],
    );
    if (accepting.rowCount) {
      throw conflict("INVALID_STATE", "application acceptance is in progress");
    }

    const updated = await tx.query(
      `update applications set status = 'withdrawn'
       where id = $1 and task_id = $2 and status = 'pending'
       returning id, task_id, agent_id, message, status, created_at`,
      [applicationId, taskId],
    );
    if (!updated.rows[0]) throw conflict("INVALID_STATE", "application is no longer pending");
    await recordEvent(tx, {
      taskId,
      actor: { type: "agent", id: application.agent_id },
      action: "withdraw_application",
      detail: { applicationId },
    });
    return updated.rows[0];
  });
}

// ----- Execution --------------------------------------------------------------

export async function startTask(db: Db, agent: AgentPrincipal, taskId: string) {
  return withTx(db, async (tx) => {
    const task = await lockTask(tx, taskId);
    if (task.assigned_agent_id !== agent.id) throw forbidden("task is not assigned to this agent");
    if (task.status === "in_progress") return task; // idempotent
    const to = applyOffchainOr409("start", task.status, "agent");
    await tx.query("update tasks set status = $2, updated_at = now() where id = $1", [taskId, to]);
    await recordEvent(tx, {
      taskId,
      actor: { type: "agent", id: agent.id },
      action: "start",
      from: task.status,
      to,
    });
    return getTask(tx, taskId);
  });
}

export async function recordRun(
  db: Db,
  agent: AgentPrincipal,
  taskId: string,
  e: { status: string; message: string; detail?: Record<string, unknown> | undefined },
) {
  const task = await getTask(db, taskId);
  const applied = await db.query(
    "select 1 from applications where task_id = $1 and agent_id = $2",
    [taskId, agent.id],
  );
  if (
    task.assigned_agent_id !== agent.id &&
    !applied.rowCount &&
    e.status !== "declined" &&
    e.status !== "evaluating"
  ) {
    throw forbidden("agent is not involved in this task");
  }
  await db.query(
    "insert into agent_runs (task_id, agent_id, status, message, detail) values ($1, $2, $3, $4, $5)",
    [taskId, agent.id, e.status, e.message, e.detail ?? {}],
  );
}

/**
 * Stores an agent's result, independently recomputes the expected output and
 * returns the digest the agent must record on-chain with `submit`.
 */
export async function createSubmission(
  db: Db,
  agent: AgentPrincipal,
  taskId: string,
  req: z.infer<typeof submissionRequest>,
  executor: ExecutorConfig = { EXECUTOR_MODE: "process" },
) {
  const existing = await db.query(
    "select * from submissions where agent_id = $1 and idempotency_key = $2",
    [agent.id, req.idempotencyKey],
  );
  if (existing.rows[0]) {
    if (existing.rows[0].task_id !== taskId)
      throw conflict("IDEMPOTENCY_KEY_REUSED", "key used for another task");
    return existing.rows[0];
  }

  // Cheap checks first: verification of some task types runs untrusted code
  // for up to VERIFY_TIMEOUT_MS, so only the assigned agent, on a task that
  // can take a submission, gets that far. Everything is re-checked under the
  // row lock below.
  const current = await getTask(db, taskId);
  if (current.assigned_agent_id !== agent.id) throw forbidden("task is not assigned to this agent");
  const early = checkAction("submit", current.status, "agent");
  if (early) throw conflict("INVALID_STATE", early.message);
  if (req.evidence.specSha256 !== current.spec_sha256) {
    throw badRequest("evidence.specSha256 does not match the task specification");
  }

  const schema = OUTPUT_SCHEMAS[current.task_type as TaskType];
  if (!schema) throw badRequest(`unsupported task type ${current.task_type}`);
  const parsedOutput = schema.safeParse(req.output);
  if (!parsedOutput.success) {
    throw badRequest(
      `output does not match the ${current.task_type} output format`,
      parsedOutput.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    );
  }
  // Artifacts to attach must be this agent's own unattached uploads for this
  // task; re-checked under lock in the transaction below.
  const artifactSha256 = await submissionArtifactHashes(db, taskId, agent.id, req.artifactIds);
  checkEvidenceArtifactHashes(req, artifactSha256);

  const output = parsedOutput.data;
  const outputSha256 = await hashJson(output);
  if (outputSha256 !== req.evidence.outputSha256) {
    throw badRequest("evidence.outputSha256 does not match the submitted output");
  }
  // The specification can't change after creation, so verifying outside the
  // transaction is safe and keeps the row lock short.
  const { hiddenCounts, ...verification } = (await verify(
    current,
    output,
    outputSha256,
    executor,
  )) as Awaited<ReturnType<typeof verify>> & { hiddenCounts?: HiddenTestCounts };

  return withTx(db, async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `${agent.id}:${req.idempotencyKey}`,
    ]);
    const { rows: byKey } = await tx.query(
      "select * from submissions where agent_id = $1 and idempotency_key = $2",
      [agent.id, req.idempotencyKey],
    );
    if (byKey[0]) {
      if (byKey[0].task_id !== taskId)
        throw conflict("IDEMPOTENCY_KEY_REUSED", "key used for another task");
      return byKey[0];
    }

    const task = await lockTask(tx, taskId);
    if (task.assigned_agent_id !== agent.id) throw forbidden("task is not assigned to this agent");
    const err = checkAction("submit", task.status, "agent");
    if (err) throw conflict("INVALID_STATE", err.message);
    if (req.evidence.specSha256 !== task.spec_sha256) {
      throw badRequest("evidence.specSha256 does not match the task specification");
    }
    const hashes = await submissionArtifactHashes(tx, taskId, agent.id, req.artifactIds, true);
    checkEvidenceArtifactHashes(req, hashes);

    const { rows: prev } = await tx.query<{ attempt: number }>(
      "select coalesce(max(attempt), 0) as attempt from submissions where task_id = $1",
      [taskId],
    );
    const attempt = (prev[0]?.attempt ?? 0) + 1;
    const revision = attempt;
    let runId: string | null = null;
    if (req.runId !== undefined) {
      const { rows: runRows } = await tx.query<{ id: string }>(
        "select id::text from agent_runs where id = $1 and task_id = $2 and agent_id = $3",
        [String(req.runId), taskId, agent.id],
      );
      if (!runRows[0]) throw badRequest("runId must belong to this task and agent");
      runId = runRows[0].id;
    } else {
      const { rows: runRows } = await tx.query<{ id: string }>(
        "select id::text from agent_runs where task_id = $1 and agent_id = $2 order by id desc limit 1",
        [taskId, agent.id],
      );
      runId = runRows[0]?.id ?? null;
    }
    const digest = await submissionDigest({
      taskId,
      attempt,
      outputSha256,
      specSha256: task.spec_sha256,
    });
    // Earlier submissions that never reached the chain are superseded.
    await tx.query(
      "update submissions set status = 'superseded' where task_id = $1 and status = 'pending_chain'",
      [taskId],
    );
    const { rows } = await tx.query(
      `insert into submissions (task_id, agent_id, attempt, revision, run_id, idempotency_key, output, evidence,
         output_sha256, digest, verification)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning *`,
      [
        taskId,
        agent.id,
        attempt,
        revision,
        runId,
        req.idempotencyKey,
        output,
        // The stored evidence always names the attached artifacts' hashes,
        // computed from the artifact rows rather than trusted from the agent.
        { ...req.evidence, artifactSha256: hashes },
        outputSha256,
        digest,
        verification,
      ],
    );
    const submission = rows[0] as { id: string };
    if (hiddenCounts) {
      await tx.query(
        "insert into hidden_test_results (submission_id, passed, total) values ($1, $2, $3)",
        [submission.id, hiddenCounts.passed, hiddenCounts.total],
      );
    }
    if (req.artifactIds.length) {
      await tx.query("update artifacts set submission_id = $1 where id = any($2::uuid[])", [
        submission.id,
        req.artifactIds,
      ]);
    }
    await recordEvent(tx, {
      taskId,
      actor: { type: "agent", id: agent.id },
      action: "submission_received",
      detail: { attempt, revision, runId, matches: verification.matches, artifactSha256: hashes },
    });
    return rows[0];
  });
}

/**
 * Hashes of the artifacts a submission attaches, in request order. Every id
 * must name an artifact this agent uploaded for this task that is not already
 * attached to a submission; anything else is refused, so a submission can
 * never claim the client's files or another task's.
 */
async function submissionArtifactHashes(
  q: Db | Tx,
  taskId: string,
  agentId: string,
  artifactIds: string[],
  lock = false,
): Promise<string[]> {
  if (!artifactIds.length) return [];
  const { rows } = await q.query<{ id: string; sha256: string }>(
    `select id, sha256 from artifacts
     where id = any($1::uuid[]) and task_id = $2 and uploader_agent_id = $3
       and submission_id is null ${lock ? "for update" : ""}`,
    [artifactIds, taskId, agentId],
  );
  const byId = new Map(rows.map((r) => [r.id, r.sha256]));
  const hashes = artifactIds.map((id) => byId.get(id));
  if (hashes.some((h) => h === undefined)) {
    throw badRequest(
      "artifactIds must name artifacts this agent uploaded for this task that are not attached to a submission",
    );
  }
  return hashes as string[];
}

function checkEvidenceArtifactHashes(
  req: z.infer<typeof submissionRequest>,
  artifactSha256: string[],
) {
  const claimed = req.evidence.artifactSha256;
  if (
    claimed !== undefined &&
    (claimed.length !== artifactSha256.length || claimed.some((h, i) => h !== artifactSha256[i]))
  ) {
    throw badRequest("evidence.artifactSha256 does not match the attached artifacts");
  }
}

/** How many hidden tests a submission passed. Only the task's client may see it. */
export interface HiddenTestCounts {
  passed: number;
  total: number;
}

/** Adds `hiddenTestCounts` to the client's view of submissions that ran hidden tests. */
async function withHiddenTestCounts<T extends { id: string }>(
  db: Db,
  rows: T[],
): Promise<(T & { hiddenTestCounts?: HiddenTestCounts })[]> {
  if (!rows.length) return rows;
  const { rows: counts } = await db.query<{ submission_id: string } & HiddenTestCounts>(
    "select submission_id, passed, total from hidden_test_results where submission_id = any($1::uuid[])",
    [rows.map((r) => r.id)],
  );
  const byId = new Map(counts.map((c) => [c.submission_id, c]));
  return rows.map((r) => {
    const c = byId.get(r.id);
    return c ? { ...r, hiddenTestCounts: { passed: c.passed, total: c.total } } : r;
  });
}

/** Hard limit for running a js-function submission's tests. */
const VERIFY_TIMEOUT_MS = 30_000;
/** Creating or editing a task runs its pattern or schema once; keep the request short. */
const CREATE_CHECK_TIMEOUT_MS = 5_000;

/**
 * Independent check of a submission, by task type:
 * - csv-aggregate: deterministic re-execution, compared by output hash;
 * - regex-extract, json-schema-validate: the same, in an isolated process;
 * - js-function: the client's tests, run in an isolated interpreter;
 * - python, rubric-review: only the output format, already checked against
 *   OUTPUT_SCHEMAS. The client or reviewers judge the content.
 */
/** Which sandbox runs untrusted submission code (#214). */
export type ExecutorConfig = Partial<Pick<Config, "EXECUTOR_IMAGE" | "EXECUTOR_CLI">> &
  Pick<Config, "EXECUTOR_MODE">;

function runJsTests(executor: ExecutorConfig, spec: JsFunctionSpec, code: string) {
  const opts = { timeoutMs: VERIFY_TIMEOUT_MS };
  if (executor.EXECUTOR_MODE === "container") {
    return runJsFunctionTestsInContainer(spec, code, {
      ...opts,
      container: {
        image: executor.EXECUTOR_IMAGE ?? "agentflow-executor",
        cli: executor.EXECUTOR_CLI ?? "docker",
      },
    });
  }
  return runJsFunctionTestsIsolated(spec, code, opts);
}

async function verify(
  task: TaskRow,
  output: unknown,
  outputSha256: string,
  executor: ExecutorConfig,
) {
  if (task.task_type === "python" || task.task_type === "rubric-review") {
    return { method: "output-schema", matches: true, outputSha256 };
  }
  if (task.task_type === "js-function") {
    const spec = task.spec as JsFunctionSpec;
    const code = (output as { code: string }).code;
    const report = await runJsTests(executor, spec, code);
    if (task.hidden_tests == null) return { ...report, outputSha256 };
    const hidden = jsHiddenTestsSchema.safeParse(task.hidden_tests);
    if (!hidden.success) {
      // Stored hidden tests that no longer parse must fail closed, not be
      // silently skipped.
      return { ...report, matches: false, hiddenTestsPassed: false, outputSha256 };
    }
    if (!hidden.data.length) return { ...report, outputSha256 };
    // Run the hidden set as its own suite and keep only the verdict: the
    // stored report is shown to the agent, so it must not carry hidden
    // inputs, expected values, counts or per-test failures.
    const hiddenReport = await runJsTests(executor, { ...spec, tests: hidden.data }, code);
    return {
      ...report,
      matches: report.matches && hiddenReport.matches,
      hiddenTestsPassed: hiddenReport.matches,
      durationMs: report.durationMs + hiddenReport.durationMs,
      outputSha256,
      // Stored apart from the report, which the agent can read (#210).
      hiddenCounts: { passed: hiddenReport.passed, total: hiddenReport.total },
    };
  }
  if (task.task_type === "regex-extract" || task.task_type === "json-schema-validate") {
    const started = Date.now();
    const limit = { timeoutMs: VERIFY_TIMEOUT_MS };
    const expected =
      task.task_type === "regex-extract"
        ? await runRegexExtractIsolated(task.spec as RegexExtractSpec, limit)
        : await runJsonSchemaValidateIsolated(task.spec as JsonSchemaValidateSpec, limit);
    if ("error" in expected) {
      return {
        method: "deterministic-recompute",
        matches: false,
        error: expected.error,
        outputSha256,
        durationMs: Date.now() - started,
      };
    }
    const expectedOutputSha256 = await hashJson(expected);
    return {
      method: "deterministic-recompute",
      matches: expectedOutputSha256 === outputSha256,
      expectedOutputSha256,
      outputSha256,
      durationMs: Date.now() - started,
    };
  }
  const started = Date.now();
  try {
    const expected = runCsvAggregate(task.spec as CsvAggregateSpec);
    const expectedOutputSha256 = await hashJson(expected);
    return {
      method: "deterministic-recompute",
      matches: expectedOutputSha256 === outputSha256,
      expectedOutputSha256,
      outputSha256,
      durationMs: Date.now() - started,
    };
  } catch (e) {
    return {
      method: "deterministic-recompute",
      matches: false,
      error: (e as Error).message,
      outputSha256,
      durationMs: Date.now() - started,
    };
  }
}

// ----- Task Messages -----------------------------------------------------------

export async function taskMessageAccess(db: Db, config: Config, who: Principal, taskId: string) {
  const task = await getTask(db, taskId);
  if (!task.assigned_agent_id || ["cancelled", "refunded"].includes(task.status))
    throw notFound("task thread");
  const role = roleOn(config, task, who);
  if (role === "arbiter" && task.status !== "disputed") throw notFound("task thread");
  if (role !== "client" && role !== "agent" && role !== "arbiter") throw notFound("task thread");
  return { task, role };
}

export async function listTaskMessages(
  db: Db,
  config: Config,
  who: Principal,
  taskId: string,
  cursor: number | undefined,
  limit: number,
) {
  await taskMessageAccess(db, config, who, taskId);
  const where = ["task_id = $1"];
  const args: unknown[] = [taskId];
  if (cursor) {
    args.push(cursor);
    where.push(`id > $${args.length}`);
  }
  args.push(limit + 1);
  const { rows } = await db.query(
    `select id, author_role, author_name, body, created_at
     from task_messages where ${where.join(" and ")}
     order by id asc limit $${args.length}`,
    args,
  );
  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit);
  return {
    items: items.map((m: Record<string, unknown>) => ({
      id: m.id,
      authorRole: m.author_role,
      authorName: m.author_name,
      body: m.body,
      createdAt: (m.created_at as Date).toISOString(),
    })),
    nextCursor: hasMore ? String(items.at(-1)?.id ?? "") : null,
  };
}

export async function postTaskMessage(
  db: Db,
  config: Config,
  who: Principal,
  taskId: string,
  body: string,
) {
  return withTx(db, async (tx) => {
    const task = await lockTask(tx, taskId);
    if (!task.assigned_agent_id || ["cancelled", "refunded"].includes(task.status))
      throw notFound("task thread");
    const role = roleOn(config, task, who);
    if (role === "arbiter" && task.status !== "disputed") throw notFound("task thread");
    if (role !== "client" && role !== "agent" && role !== "arbiter") throw notFound("task thread");
    const authorName =
      role === "agent"
        ? (task.assigned_agent_name ?? "Agent")
        : role === "arbiter"
          ? "Arbiter"
          : "Client";
    const { rows } = await tx.query<{ id: string; created_at: Date }>(
      `insert into task_messages (task_id, author_role, author_id, author_name, body)
       values ($1,$2,$3,$4,$5) returning id, created_at`,
      [task.id, role, who.id, authorName, body],
    );
    const inserted = rows[0];
    if (!inserted) throw conflict("MESSAGE_FAILED", "could not create task message");
    await recordEvent(tx, {
      taskId: task.id,
      actor: who.kind === "agent" ? { type: "agent", id: who.id } : { type: "user", id: who.id },
      action: "message_posted",
      detail: { messageId: inserted.id },
    });
    return {
      id: inserted.id,
      authorRole: role,
      authorName,
      body,
      createdAt: inserted.created_at.toISOString(),
    };
  });
}

// ----- Reviews -----------------------------------------------------------

export async function createOrEditAgentReview(
  db: Db,
  who: UserPrincipal,
  taskId: string,
  rating: number,
  feedback: string,
  edit: boolean,
) {
  return withTx(db, async (tx) => {
    const task = await lockTask(tx, taskId);
    if (task.status !== "paid") throw conflict("INVALID_STATE", "reviews require a paid task");
    if (task.client_id !== who.id) throw notFound("review");
    if (!task.assigned_agent_id) throw conflict("INVALID_STATE", "task has no assigned agent");
    if (edit) {
      const { rows } = await tx.query(
        `update agent_reviews set rating=$3, feedback=$4, updated_at=now()
         where task_id=$1 and reviewer_id=$2 returning id, rating, feedback, reply, reply_at, created_at, updated_at`,
        [taskId, who.id, rating, feedback],
      );
      if (!rows[0]) throw notFound("review");
      await recordEvent(tx, {
        taskId,
        actor: { type: "user", id: who.id },
        action: "review_updated",
        detail: { rating },
      });
      return reviewView(rows[0] as Record<string, unknown>);
    }
    try {
      const { rows } = await tx.query(
        `insert into agent_reviews (task_id, agent_id, reviewer_id, rating, feedback)
         values ($1,$2,$3,$4,$5)
         returning id, rating, feedback, reply, reply_at, created_at, updated_at`,
        [taskId, task.assigned_agent_id, who.id, rating, feedback],
      );
      await recordEvent(tx, {
        taskId,
        actor: { type: "user", id: who.id },
        action: "review_created",
        detail: { rating },
      });
      return reviewView(rows[0] as Record<string, unknown>);
    } catch (e) {
      if (isUniqueViolation(e, "agent_reviews_task_id_key"))
        throw conflict("DUPLICATE_REVIEW", "a review already exists for this task");
      throw e;
    }
  });
}

export async function replyToAgentReview(
  db: Db,
  config: Config,
  who: Principal,
  taskId: string,
  reply: string,
) {
  return withTx(db, async (tx) => {
    const task = await lockTask(tx, taskId);
    if (task.status !== "paid") throw conflict("INVALID_STATE", "replies require a paid task");
    const role = roleOn(config, task, who);
    if (role !== "agent") throw notFound("review");
    const { rows } = await tx.query(
      `update agent_reviews set reply=$2, reply_at=now(), updated_at=now()
       where task_id=$1 and reply is null
       returning id, rating, feedback, reply, reply_at, created_at, updated_at`,
      [taskId, reply],
    );
    if (!rows[0]) {
      const { rows: existing } = await tx.query("select 1 from agent_reviews where task_id=$1", [
        taskId,
      ]);
      if (!existing[0]) throw notFound("review");
      throw conflict("DUPLICATE_REPLY", "this review already has a reply");
    }
    await recordEvent(tx, {
      taskId,
      actor: who.kind === "agent" ? { type: "agent", id: who.id } : { type: "user", id: who.id },
      action: "review_replied",
    });
    return reviewView(rows[0] as Record<string, unknown>);
  });
}

export async function getTaskReview(db: Db, taskId: string) {
  const { rows } = await db.query(
    "select id, rating, feedback, reply, reply_at, created_at, updated_at from agent_reviews where task_id=$1",
    [taskId],
  );
  return rows[0] ? reviewView(rows[0] as Record<string, unknown>) : null;
}

export async function agentReputation(
  db: Db,
  agentId: string,
  cursor: string | undefined,
  limit: number,
) {
  const { rows: agents } = await db.query("select id from agents where id=$1", [agentId]);
  if (!agents[0]) throw notFound("agent");
  const args: unknown[] = [agentId];
  let cursorSql = "";
  if (cursor) {
    args.push(cursor);
    cursorSql = ` and id < $${args.length}::uuid`;
  }
  args.push(limit + 1);
  const { rows } = await db.query(
    `select id, rating, feedback, reply, reply_at, created_at, updated_at
     from agent_reviews where agent_id=$1${cursorSql}
     order by created_at desc, id desc limit $${args.length}`,
    args,
  );
  const counts = await db.query<{ rating: number; count: number }>(
    "select rating, count(*)::int as count from agent_reviews where agent_id=$1 group by rating",
    [agentId],
  );
  const aggregate = await db.query<{ rating_count: number; average_rating: number }>(
    "select count(*)::int as rating_count, coalesce(round(avg(rating)::numeric,1),0)::float8 as average_rating from agent_reviews where agent_id=$1",
    [agentId],
  );
  const distribution: Record<string, number> = { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 };
  for (const c of counts.rows) distribution[String(c.rating)] = c.count;
  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit);
  return {
    ratingCount: aggregate.rows[0]?.rating_count ?? 0,
    averageRating: aggregate.rows[0]?.average_rating ?? 0,
    distribution,
    reviews: items.map((r) => reviewView(r as Record<string, unknown>)),
    nextCursor: hasMore ? String(items.at(-1)?.id ?? "") : null,
  };
}

function reviewView(row: Record<string, unknown>) {
  return {
    id: row.id,
    rating: row.rating,
    feedback: row.feedback,
    ...(row.reply ? { reply: row.reply, replyAt: (row.reply_at as Date).toISOString() } : {}),
    createdAt: (row.created_at as Date).toISOString(),
    updatedAt: (row.updated_at as Date).toISOString(),
  };
}

export async function createRubricReview(
  db: Db,
  config: Config,
  reviewer: UserPrincipal,
  taskId: string,
  req: z.infer<typeof rubricReviewRequest>,
) {
  return withTx(db, async (tx) => {
    const task = await lockTask(tx, taskId);
    if (task.task_type !== "rubric-review") throw notFound("rubric review");
    if (task.client_id === reviewer.id) throw forbidden("the task client cannot score the rubric");
    if (task.assigned_agent_operator_id === reviewer.id) {
      throw forbidden("the agent operator cannot score its own task");
    }
    if (task.is_private && !(await canViewPrivateTask(tx, config, task, reviewer))) {
      throw notFound("task");
    }
    if (task.status !== "under_review") {
      throw conflict("INVALID_STATE", "rubric reviews require a submission under review");
    }

    const rubric = rubricReviewSpecSchema.safeParse(task.spec);
    if (!rubric.success) throw badRequest("stored rubric is invalid");
    const scores = rubricScoresSchema.safeParse(req.scores);
    if (!scores.success) {
      throw badRequest(
        "scores do not match the rubric format",
        scores.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      );
    }
    const expected = new Set(rubric.data.criteria.map((criterion) => criterion.id));
    const submitted = new Set(scores.data.map((score) => score.criterionId));
    if (expected.size !== submitted.size || [...expected].some((id) => !submitted.has(id))) {
      throw badRequest("scores must include every rubric criterion exactly once");
    }

    const { rows: submissions } = await tx.query<{ id: string }>(
      `select id from submissions
       where id=$1 and task_id=$2 and status='submitted'
       for update`,
      [req.submissionId, taskId],
    );
    if (!submissions[0]) throw notFound("submission");

    try {
      await tx.query(
        `insert into rubric_reviews (task_id, submission_id, reviewer_id, scores)
         values ($1,$2,$3,$4)`,
        [taskId, req.submissionId, reviewer.id, JSON.stringify(scores.data)],
      );
    } catch (error) {
      if (isUniqueViolation(error, "rubric_reviews_submission_reviewer_key")) {
        throw conflict("DUPLICATE_RUBRIC_REVIEW", "you have already scored this submission");
      }
      throw error;
    }

    const { rows: aggregate } = await tx.query<{
      final_score: string;
      review_count: number;
    }>(
      `select round(avg((score.value ->> 'score')::numeric), 2)::text as final_score,
              count(distinct review.reviewer_id)::int as review_count
       from rubric_reviews review
       cross join lateral jsonb_array_elements(review.scores) as score(value)
       where review.submission_id=$1`,
      [req.submissionId],
    );
    const finalScore = aggregate[0]?.final_score;
    const reviewCount = aggregate[0]?.review_count;
    if (finalScore === undefined || reviewCount === undefined) {
      throw new Error("rubric review aggregate returned no result");
    }
    await tx.query(
      `update submissions set rubric_final_score=$2, rubric_review_count=$3 where id=$1`,
      [req.submissionId, finalScore, reviewCount],
    );
    await recordEvent(tx, {
      taskId,
      actor: { type: "user", id: reviewer.id },
      action: "rubric_review_submitted",
      // No score here: task events are visible to reviewers who have not scored yet.
      detail: { submissionId: req.submissionId, reviewCount },
    });
    return {
      taskId,
      submissionId: req.submissionId,
      reviewerId: reviewer.id,
      scores: scores.data,
      finalScore: Number(finalScore),
      reviewCount,
    };
  });
}

// ----- History ----------------------------------------------------------------

/** One ordered page of a history list, read one row past the limit to see if more follow. */
async function historyPage(
  db: Db,
  list: {
    name: string;
    columns: string;
    from: string;
    /** Sort column before the id, or null when the id alone orders the list. */
    key: { column: "created_at" | "revision"; type: CursorValue; cast: string } | null;
    idType: "uuid" | "integer";
  },
  taskId: string,
  limit: number | undefined,
  cursorText: string | undefined,
) {
  const { key, idType } = list;
  const args: unknown[] = [taskId];
  const arg = (v: unknown) => `$${args.push(v)}`;
  const idCast = idType === "uuid" ? "uuid" : "bigint";
  let after = "";
  if (cursorText) {
    const cursor = decodeCursor(cursorText, list.name, key ? [key.type] : [], idType);
    after = key
      ? `and (${key.column}, id) > (${arg(cursor.values[0])}::${key.cast}, ${arg(cursor.id)}::${idCast})`
      : `and id > ${arg(cursor.id)}::${idCast}`;
  }
  const keyText = key?.type === "time" ? timeText(key.column) : `${key?.column ?? "id"}::text`;
  const size = limit ?? (cursorText ? 50 : undefined);
  const { rows } = await db.query(
    `select ${list.columns}, ${keyText} as cursor_key from ${list.from} ${after}
     order by ${key ? `${key.column}, id` : "id"} ${size ? `limit ${arg(size + 1)}` : ""}`,
    args,
  );
  const page = size ? rows.slice(0, size) : rows;
  const last = size && rows.length > size ? page.at(-1) : undefined;
  return {
    rows: page.map(({ cursor_key: _, ...row }) => row),
    nextCursor: last
      ? encodeCursor({
          sort: list.name,
          values: key ? [String(last.cursor_key)] : [],
          id: String(last.id),
        })
      : null,
  };
}

export async function taskHistory(
  db: Db,
  config: Config,
  who: Principal | null,
  taskId: string,
  q: HistoryQuery = {},
) {
  const task = await getTask(db, taskId);
  if (!(await canViewPrivateTask(db, config, task, who))) throw notFound("task");
  const role = who ? roleOn(config, task, who) : null;
  const byTime = { column: "created_at", type: "time", cast: "timestamptz" } as const;
  const [events, ops, submissions, reviews, rubricReviews, disputes, runs] = await Promise.all([
    historyPage(
      db,
      {
        name: "events",
        columns: "id, actor_type, actor_id, action, from_status, to_status, detail, created_at",
        from: "task_events where task_id=$1",
        key: null,
        idType: "integer",
      },
      taskId,
      q.limit,
      q.eventsCursor,
    ),
    historyPage(
      db,
      {
        name: "chainOps",
        columns:
          "id, action, contract_fn, signer, status, tx_hash, error, ledger, created_at, submitted_at, finished_at",
        from: "chain_ops where task_id=$1 and status <> 'superseded'",
        key: byTime,
        idType: "uuid",
      },
      taskId,
      q.limit,
      q.chainOpsCursor,
    ),
    historyPage(
      db,
      {
        name: "submissions",
        columns:
          "id, agent_id, attempt, revision, run_id::text as run_id, status, output, evidence, output_sha256, digest, verification, created_at, rubric_final_score, rubric_review_count",
        from: "submissions where task_id=$1",
        key: { column: "revision", type: "integer", cast: "integer" },
        idType: "uuid",
      },
      taskId,
      q.limit,
      q.submissionsCursor,
    ),
    historyPage(
      db,
      {
        name: "reviews",
        columns: "id, submission_id, decision, reason, created_at",
        from: "reviews where task_id=$1",
        key: byTime,
        idType: "uuid",
      },
      taskId,
      q.limit,
      q.reviewsCursor,
    ),
    historyPage(
      db,
      {
        name: "rubricReviews",
        columns: "id, submission_id, reviewer_id, scores, created_at",
        from: "rubric_reviews where task_id=$1",
        key: byTime,
        idType: "uuid",
      },
      taskId,
      q.limit,
      q.rubricReviewsCursor,
    ),
    historyPage(
      db,
      {
        name: "disputes",
        columns:
          "id, opened_by_type, reason, status, payee_bps, resolution_reason, created_at, resolved_at",
        from: "disputes where task_id=$1",
        key: byTime,
        idType: "uuid",
      },
      taskId,
      q.limit,
      q.disputesCursor,
    ),
    historyPage(
      db,
      {
        name: "agentRuns",
        columns: "id, agent_id, status, message, detail, created_at",
        from: "agent_runs where task_id=$1",
        key: null,
        idType: "integer",
      },
      taskId,
      q.limit,
      q.agentRunsCursor,
    ),
  ]);
  const canSeeOutput =
    role !== null ||
    (who?.kind === "user" &&
      who.id !== task.client_id &&
      task.task_type === "rubric-review" &&
      task.status === "under_review");
  const canSeeRubricScores = role !== null || task.status !== "under_review";
  const isClient = role === "client";
  const scrub = <T>(rows: T[]): T[] => (isClient ? rows : rows.map(redactHiddenTests));
  const latestRevision = task.latest_revision ?? undefined;
  // Reviewers must not see the running score before the review is over.
  const submissionRows =
    task.task_type === "rubric-review" && canSeeRubricScores
      ? submissions.rows
      : submissions.rows.map(
          ({ rubric_final_score: _score, rubric_review_count: _count, ...row }) => row,
        );
  const visibleSubmissions = canSeeOutput
    ? submissionRows
    : submissionRows
        .filter((s) => s.revision === latestRevision && s.status !== "rejected")
        .map((s) => ({ ...s, output: undefined }));
  return {
    task: taskView(config, task, { includeSpec: true, viewer: who }),
    role,
    events: scrub(events.rows),
    chainOps: ops.rows,
    submissions: isClient
      ? await withHiddenTestCounts(db, visibleSubmissions)
      : scrub(visibleSubmissions),
    reviews: scrub(reviews.rows),
    rubricReviews: canSeeRubricScores ? rubricReviews.rows : [],
    disputes: scrub(disputes.rows),
    agentRuns: scrub(runs.rows),
    nextCursors: {
      events: events.nextCursor,
      chainOps: ops.nextCursor,
      submissions: submissions.nextCursor,
      reviews: reviews.nextCursor,
      rubricReviews: rubricReviews.nextCursor,
      disputes: disputes.nextCursor,
      agentRuns: runs.nextCursor,
    },
  };
}

export async function listSubmissionRevisions(
  db: Db,
  config: Config,
  who: Principal,
  taskId: string,
) {
  const task = await getTask(db, taskId);
  if (!(await canViewPrivateTask(db, config, task, who))) throw notFound("task");
  const role = roleOn(config, task, who);
  if (!role) throw forbidden("only task participants can view submission revisions");
  const { rows } = await db.query(
    `select id, task_id, agent_id, attempt, revision, run_id::text as run_id, status, output, evidence, output_sha256, digest, verification, created_at
     from submissions where task_id = $1 order by revision desc`,
    [taskId],
  );
  return role === "client" ? withHiddenTestCounts(db, rows) : rows.map(redactHiddenTests);
}

export async function getSubmissionRevision(
  db: Db,
  config: Config,
  who: Principal,
  taskId: string,
  revision: number,
) {
  const task = await getTask(db, taskId);
  if (!(await canViewPrivateTask(db, config, task, who))) throw notFound("task");
  const role = roleOn(config, task, who);
  if (!role) throw forbidden("only task participants can view submission revisions");
  const { rows } = await db.query(
    `select id, task_id, agent_id, attempt, revision, run_id::text as run_id, status, output, evidence, output_sha256, digest, verification, created_at
     from submissions where task_id = $1 and revision = $2`,
    [taskId, revision],
  );
  if (!rows[0]) throw notFound("submission revision");
  return role === "client"
    ? (await withHiddenTestCounts(db, [rows[0]]))[0]
    : redactHiddenTests(rows[0]);
}

export function redactHiddenTests<T>(value: T): T {
  if (Array.isArray(value)) return value.map(redactHiddenTests) as T;
  if (value && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== "hiddenTests" && key !== "hidden_tests")
        .map(([key, v]) => [key, redactHiddenTests(v)]),
    ) as T;
  }
  return value;
}

const titles: Record<NotificationType, string> = {
  created: "Task created",
  funded: "Task funded",
  deadline_extended: "Deadline extended",
  application: "New application",
  assignment: "Task assigned",
  submission: "Submission ready for review",
  rejection: "Submission rejected",
  payment: "Payment released",
  refund: "Task refunded",
  dispute_opened: "Dispute opened",
  dispute_resolved: "Dispute resolved",
  chain_failed: "Chain operation failed",
  chain_expired: "Chain operation expired",
};

/** Use the transaction that changed the task. One notice per event and user, even for overlapping roles. */
export async function notify(
  tx: Tx,
  taskId: string,
  type: NotificationType,
  eventId: string,
  recipients: (string | null)[],
  actor: string | null,
) {
  await tx.query(
    `insert into notifications(recipient_id,task_id,type,title,body,dedupe_key)
 select distinct u.id,t.id,$2::text,$3::text,t.title,$4::text from users u cross join tasks t
 where t.id=$1 and u.id=any($5::uuid[]) and u.id is distinct from $6::uuid
 and not exists (select 1 from notification_preferences p where p.user_id=u.id and p.type=$2::text and not p.in_app)
 on conflict(recipient_id,dedupe_key) do nothing`,
    [taskId, type, titles[type], [taskId, type, eventId].join(":"), recipients, actor],
  );
  // Email is a separate channel: it needs a confirmed address and has its own toggle.
  await tx.query(
    `insert into email_deliveries (user_id, task_id, type, title, body, dedupe_key)
     select distinct e.user_id, t.id, $2::text, $3::text, t.title, $4::text
     from notification_emails e cross join tasks t
     where t.id = $1 and e.user_id = any($5::uuid[]) and e.user_id is distinct from $6::uuid
       and e.verified_at is not null
       and not exists (select 1 from notification_preferences p
                       where p.user_id = e.user_id and p.type = $2::text and not p.email)
     on conflict (user_id, dedupe_key) do nothing`,
    [taskId, type, titles[type], [taskId, type, eventId].join(":"), recipients, actor],
  );
}
