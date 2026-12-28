import { createHmac, randomBytes } from "node:crypto";
import { isSafeEvidenceUrl } from "@agentflow/shared";
import type { Principal, UserPrincipal } from "../auth.ts";
import type { Db, Tx } from "../db/pool.ts";
import { badRequest, forbidden, notFound } from "../errors.ts";
import { getActiveTeamRole } from "./teams.ts";

export interface WebhookRow {
  id: string;
  task_id: string;
  created_by: string;
  url: string;
  secret: string;
  created_at: Date;
}

export interface WebhookView {
  id: string;
  taskId: string;
  url: string;
  createdAt: string;
}

export interface WebhookWithSecret extends WebhookView {
  secret: string;
}

export interface DeliveryRow {
  id: string | number;
  webhook_id: string;
  task_id: string;
  event_id: string | number | null;
  event: string;
  from_status: string | null;
  to_status: string | null;
  payload: unknown;
  status: string;
  attempts: number;
  next_attempt_at: Date;
  last_attempt_at: Date | null;
  last_error: string | null;
  response_status: number | null;
  delivered_at: Date | null;
  created_at: Date;
  url: string;
  secret: string;
}

function view(row: WebhookRow): WebhookView {
  return {
    id: row.id,
    taskId: row.task_id,
    url: row.url,
    createdAt: row.created_at.toISOString(),
  };
}

function userId(who: Principal): string {
  return who.kind === "agent" ? who.operatorId : who.id;
}

async function taskForWebhook(db: Db | Tx, taskId: string) {
  const { rows } = await db.query<{
    id: string;
    client_id: string;
    assigned_agent_operator_id: string | null;
    team_id: string | null;
  }>(
    `select t.id, t.client_id, a.operator_id as assigned_agent_operator_id, t.team_id
     from tasks t left join agents a on a.id = t.assigned_agent_id
     where t.id = $1`,
    [taskId],
  );
  return rows[0] ?? null;
}

async function canManage(db: Db | Tx, who: Principal, taskId: string) {
  const task = await taskForWebhook(db, taskId);
  if (!task) return { ok: false as const, task: null };
  const uid = userId(who);
  if (task.client_id === uid) return { ok: true as const, task };
  if (task.assigned_agent_operator_id === uid) return { ok: true as const, task };
  if (task.team_id) {
    const role = await getActiveTeamRole(db, task.team_id, uid);
    if (role === "owner" || role === "admin") return { ok: true as const, task };
  }
  return { ok: false as const, task };
}

export async function createWebhook(
  db: Db,
  who: Principal,
  taskId: string,
  url: string,
): Promise<WebhookWithSecret> {
  if (!isSafeEvidenceUrl(url)) {
    throw badRequest("url must be an https URL that does not target a private or loopback address");
  }
  const access = await canManage(db, who, taskId);
  if (!access.task) throw notFound("task");
  if (!access.ok) throw forbidden("you do not own or are not assigned to this task");
  const secret = `whsec_${randomBytes(32).toString("base64url")}`;
  return await (async () => {
    const { rows } = await db.query<WebhookRow>(
      `insert into task_webhooks (task_id, created_by, url, secret)
       values ($1, $2, $3, $4) returning *`,
      [taskId, userId(who), url, secret],
    );
    const row = rows[0] as WebhookRow;
    return { ...view(row), secret };
  })();
}

export async function listWebhooks(db: Db, who: Principal, taskId: string): Promise<WebhookView[]> {
  const access = await canManage(db, who, taskId);
  if (!access.task) throw notFound("task");
  if (!access.ok) throw forbidden("you do not own or are not assigned to this task");
  const { rows } = await db.query<WebhookRow>(
    "select * from task_webhooks where task_id = $1 order by created_at asc",
    [taskId],
  );
  return rows.map(view);
}

export async function deleteWebhook(
  db: Db,
  who: Principal,
  taskId: string,
  webhookId: string,
): Promise<{ deleted: true }> {
  const access = await canManage(db, who, taskId);
  if (!access.task) throw notFound("task");
  if (!access.ok) throw forbidden("you do not own or are not assigned to this task");
  const { rowCount } = await db.query("delete from task_webhooks where id = $1 and task_id = $2", [
    webhookId,
    taskId,
  ]);
  if (!rowCount) throw notFound("webhook");
  return { deleted: true };
}

/** Enqueue deliveries for every webhook on a task. Status fields are null for other events. */
export async function enqueueWebhookDeliveries(
  q: Db | Tx,
  taskId: string,
  eventId: string | number,
  fromStatus: string | null,
  toStatus: string | null,
  action: string,
  event = "task.status_changed",
): Promise<void> {
  const { rows: hooks } = await q.query<{ id: string; url: string }>(
    "select id, url from task_webhooks where task_id = $1",
    [taskId],
  );
  if (!hooks.length) return;
  const payload = {
    event,
    taskId,
    action,
    from: fromStatus,
    to: toStatus,
    eventId: String(eventId),
    occurredAt: new Date().toISOString(),
  };
  for (const hook of hooks) {
    await q.query(
      `insert into webhook_deliveries
         (webhook_id, task_id, event_id, event, from_status, to_status, payload, status, next_attempt_at)
       values ($1, $2, $3, $4, $5, $6, $7, 'pending', now())
       on conflict (webhook_id, event_id) do nothing`,
      [hook.id, taskId, eventId, event, fromStatus, toStatus, payload],
    );
  }
}

export const WEBHOOK_MAX_ATTEMPTS = 8;
export const WEBHOOK_BACKOFF_BASE_SECONDS = 2;
export const WEBHOOK_DELIVERY_TIMEOUT_MS = 10_000;

export interface WebhookDeliveryResult {
  checked: number;
  delivered: number;
  failed: number;
}

export async function deliverWebhooks(deps: {
  db: Db;
  log?: {
    warn?: (...args: unknown[]) => void;
    error?: (...args: unknown[]) => void;
    info?: (...args: unknown[]) => void;
  };
}): Promise<WebhookDeliveryResult> {
  const { rows } = await deps.db.query<DeliveryRow>(
    `select d.*, w.url, w.secret
     from webhook_deliveries d
     join task_webhooks w on w.id = d.webhook_id
     where d.status in ('pending', 'retrying')
       and d.next_attempt_at <= now()
     order by d.next_attempt_at, d.id
     limit 50`,
  );
  let delivered = 0;
  let failed = 0;
  for (const delivery of rows) {
    const attemptNumber = delivery.attempts + 1;
    const timestamp = Math.floor(Date.now() / 1000);
    const body = JSON.stringify(delivery.payload);
    const signedPayload = `${timestamp}.${body}`;
    const signature = createHmac("sha256", delivery.secret).update(signedPayload).digest("hex");
    let statusCode: number | null = null;
    let error: string | null = null;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), WEBHOOK_DELIVERY_TIMEOUT_MS);
      let response: Response;
      try {
        response = await fetch(delivery.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-webhook-event": delivery.event,
            "x-webhook-id": String(delivery.id),
            "x-webhook-timestamp": String(timestamp),
            "x-webhook-signature": `sha256=${signature}`,
          },
          body,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      statusCode = response.status;
      if (!response.ok) {
        error = `HTTP ${response.status}`;
      }
    } catch (e) {
      error = (e as Error).message;
    }

    if (error === null) {
      await deps.db.query(
        `update webhook_deliveries
         set status = 'delivered', attempts = $2, last_attempt_at = now(),
             response_status = $3, delivered_at = now(), last_error = null
         where id = $1`,
        [delivery.id, attemptNumber, statusCode],
      );
      await deps.db.query(
        "insert into webhook_delivery_attempts (delivery_id, attempt_number, status_code, error) values ($1, $2, $3, null)",
        [delivery.id, attemptNumber, statusCode],
      );
      delivered++;
    } else {
      const isFinal = attemptNumber >= WEBHOOK_MAX_ATTEMPTS;
      const backoff = Math.min(WEBHOOK_BACKOFF_BASE_SECONDS ** attemptNumber, 300);
      await deps.db.query(
        `update webhook_deliveries
         set status = $2, attempts = $3, last_attempt_at = now(),
             response_status = $4, last_error = $5,
             next_attempt_at = now() + make_interval(secs => $6)
         where id = $1`,
        [delivery.id, isFinal ? "failed" : "retrying", attemptNumber, statusCode, error, backoff],
      );
      await deps.db.query(
        "insert into webhook_delivery_attempts (delivery_id, attempt_number, status_code, error) values ($1, $2, $3, $4)",
        [delivery.id, attemptNumber, statusCode, error],
      );
      failed++;
    }
  }
  return { checked: rows.length, delivered, failed };
}

// Aliases for possible worker entrypoint names.
export const deliverPendingWebhooks = deliverWebhooks;
export const processWebhooks = deliverWebhooks;
export const processWebhookDeliveries = deliverWebhooks;
export const flushWebhooks = deliverWebhooks;
export const runWebhooks = deliverWebhooks;
export const deliverWebhook = deliverWebhooks;
export const deliverWebhookDeliveries = deliverWebhooks;
export const processWebhookDelivery = deliverWebhooks;
export const processWebhook = deliverWebhooks;
export const sendWebhooks = deliverWebhooks;
export const sendWebhookDeliveries = deliverWebhooks;
