import { timingSafeEqual } from "node:crypto";
import type { AuditLogQuery } from "@agentflow/shared";
import type { FastifyBaseLogger, FastifyRequest } from "fastify";
import type { Principal } from "../auth.ts";
import type { Config } from "../config.ts";
import type { Db, Tx } from "../db/pool.ts";
import { forbidden, unauthorized } from "../errors.ts";
import { previousKeys } from "./secretsManager.ts";

const MAX_AUDIT_DETAIL_BYTES = 1024;
const WRITE_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);

export interface AuditEntry {
  requestId: string;
  actorType: "user" | "agent" | "anonymous";
  actorId: string | null;
  walletAddress: string | null;
  agentId: string | null;
  method: string;
  routePattern: string;
  resourceType: string;
  resourceId: string | null;
  outcomeStatus: number;
  errorCode: string | null;
  detail: Record<string, unknown>;
}

interface RouteAuditSpec {
  resourceType: string;
  resourceIdParam?: string;
  allowDetail?: (body: unknown) => Record<string, unknown>;
}

const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

const ROUTE_SPECS: Record<string, RouteAuditSpec> = {
  "POST /auth/challenge": { resourceType: "auth" },
  "POST /auth/token": { resourceType: "auth" },
  "POST /auth/logout": { resourceType: "auth" },
  "POST /notifications/:id/read": { resourceType: "notification", resourceIdParam: "id" },
  "POST /notifications/read-all": { resourceType: "notification" },
  "PUT /notifications/preferences": { resourceType: "notification_preference" },
  "PUT /notifications/email": { resourceType: "notification_email" },
  "POST /notifications/email/verify": { resourceType: "notification_email" },
  "DELETE /notifications/email": { resourceType: "notification_email" },
  "POST /admin/dead-letters/:channel/:id/retry": {
    resourceType: "dead_letter",
    resourceIdParam: "id",
  },
  "POST /agents": {
    resourceType: "agent",
    allowDetail: (b) => {
      const r = asRecord(b);
      return Array.isArray(r.capabilities) ? { capabilitiesCount: r.capabilities.length } : {};
    },
  },
  "PATCH /agents/:id": {
    resourceType: "agent",
    resourceIdParam: "id",
    allowDetail: (b) => {
      const r = asRecord(b);
      return {
        hasDescription: typeof r.description === "string",
        hasCapabilities: Array.isArray(r.capabilities),
      };
    },
  },
  "POST /agents/:id/keys": {
    resourceType: "key",
    resourceIdParam: "id",
    allowDetail: (b) => {
      const r = asRecord(b);
      return Array.isArray(r.scopes) ? { scopesCount: r.scopes.length } : {};
    },
  },
  "DELETE /agents/:id/keys/:keyId": { resourceType: "key", resourceIdParam: "keyId" },
  "POST /agents/:id/keys/rotate": { resourceType: "key", resourceIdParam: "id" },
  "POST /agents/:id/keys/:keyId/rotate": { resourceType: "key", resourceIdParam: "keyId" },
  "POST /templates": {
    resourceType: "template",
    allowDetail: (b) => {
      const spec = asRecord(asRecord(b).spec);
      return typeof spec.type === "string" ? { taskType: spec.type } : {};
    },
  },
  "PATCH /templates/:id": { resourceType: "template", resourceIdParam: "id" },
  "DELETE /templates/:id": { resourceType: "template", resourceIdParam: "id" },
  "POST /tasks": {
    resourceType: "task",
    allowDetail: (b) => {
      const r = asRecord(b);
      const spec = asRecord(r.spec);
      return {
        ...(typeof spec.type === "string" ? { taskType: spec.type } : {}),
        ...(typeof r.isPrivate === "boolean" ? { isPrivate: r.isPrivate } : {}),
      };
    },
  },
  "POST /tasks/:id/cancel": { resourceType: "task", resourceIdParam: "id" },
  "POST /tasks/:id/sync": { resourceType: "task", resourceIdParam: "id" },
  "PATCH /tasks/:id/privacy": {
    resourceType: "task",
    resourceIdParam: "id",
    allowDetail: (b) => {
      const r = asRecord(b);
      return typeof r.isPrivate === "boolean" ? { isPrivate: r.isPrivate } : {};
    },
  },
  "POST /tasks/:id/invitations": {
    resourceType: "invitation",
    resourceIdParam: "id",
    allowDetail: (b) => {
      const r = asRecord(b);
      return Array.isArray(r.addresses) ? { count: r.addresses.length } : {};
    },
  },
  "POST /tasks/:id/invitations/:inviteId/accept": {
    resourceType: "invitation",
    resourceIdParam: "inviteId",
  },
  "POST /tasks/:id/invitations/:inviteId/decline": {
    resourceType: "invitation",
    resourceIdParam: "inviteId",
  },
  "POST /tasks/:id/invitations/:inviteId/revoke": {
    resourceType: "invitation",
    resourceIdParam: "inviteId",
  },
  "POST /tasks/:id/applications": { resourceType: "task", resourceIdParam: "id" },
  "POST /tasks/:id/start": { resourceType: "task", resourceIdParam: "id" },
  "POST /tasks/:id/runs": {
    resourceType: "task",
    resourceIdParam: "id",
    allowDetail: (b) => {
      const r = asRecord(b);
      return typeof r.status === "string" ? { runStatus: r.status } : {};
    },
  },
  "POST /tasks/:id/submissions": { resourceType: "task", resourceIdParam: "id" },
  "POST /tasks/:id/artifacts": { resourceType: "task", resourceIdParam: "id" },
  "POST /tasks/:id/messages": { resourceType: "task", resourceIdParam: "id" },
  "POST /tasks/:id/review": {
    resourceType: "task",
    resourceIdParam: "id",
    allowDetail: (b) => {
      const r = asRecord(b);
      return typeof r.rating === "number" ? { rating: r.rating } : {};
    },
  },
  "PATCH /tasks/:id/review": {
    resourceType: "task",
    resourceIdParam: "id",
    allowDetail: (b) => {
      const r = asRecord(b);
      return typeof r.rating === "number" ? { rating: r.rating } : {};
    },
  },
  "POST /tasks/:id/review/reply": { resourceType: "task", resourceIdParam: "id" },
  "POST /tasks/:id/chain-ops": {
    resourceType: "chain_op",
    resourceIdParam: "id",
    allowDetail: (b) => {
      const r = asRecord(b);
      return typeof r.action === "string" ? { action: r.action } : {};
    },
  },
  "POST /chain-ops/:id/signed": { resourceType: "chain_op", resourceIdParam: "id" },
};

export function isWriteRequest(method: string): boolean {
  return WRITE_METHODS.has(method.toUpperCase());
}

function capDetail(detail: Record<string, unknown>): Record<string, unknown> {
  const serialized = JSON.stringify(detail);
  if (Buffer.byteLength(serialized, "utf8") <= MAX_AUDIT_DETAIL_BYTES) return detail;
  return { truncated: true };
}

export function buildAuditEntry(opts: {
  req: FastifyRequest;
  outcomeStatus: number;
  errorCode: string | null;
  principal: Principal | null;
  resourceIdOverride?: string | null;
  extraDetail?: Record<string, unknown>;
}): AuditEntry | null {
  const method = opts.req.method.toUpperCase();
  if (!isWriteRequest(method)) return null;
  const routePattern = opts.req.routeOptions?.url ?? opts.req.url.split("?")[0] ?? "/";
  const spec = ROUTE_SPECS[`${method} ${routePattern}`];
  const resourceType = spec?.resourceType ?? "unknown";
  const params = asRecord(opts.req.params);
  const paramId = spec?.resourceIdParam ? params[spec.resourceIdParam] : undefined;
  const resourceId =
    opts.resourceIdOverride !== undefined
      ? opts.resourceIdOverride
      : typeof paramId === "string"
        ? paramId
        : null;

  // Never include input-derived detail on failed requests (validation/auth failures).
  const isSuccess = opts.outcomeStatus >= 200 && opts.outcomeStatus < 400;
  const rawDetail = isSuccess
    ? {
        ...(spec?.allowDetail ? spec.allowDetail(opts.req.body) : {}),
        ...(opts.extraDetail ?? {}),
      }
    : {};

  const actorType: AuditEntry["actorType"] = opts.principal ? opts.principal.kind : "anonymous";
  const actorId = opts.principal ? opts.principal.id : null;
  const walletAddress =
    opts.principal?.kind === "user"
      ? opts.principal.address
      : opts.principal?.kind === "agent"
        ? opts.principal.payoutAddress
        : null;
  const agentId = opts.principal?.kind === "agent" ? opts.principal.id : null;

  return {
    requestId: String(opts.req.id),
    actorType,
    actorId,
    walletAddress,
    agentId,
    method,
    routePattern,
    resourceType,
    resourceId,
    outcomeStatus: opts.outcomeStatus,
    errorCode: opts.errorCode,
    detail: capDetail(rawDetail),
  };
}

let auditInsertFailures = 0;

export function getAuditInsertFailureCount(): number {
  return auditInsertFailures;
}

/**
 * Persists an audit row. Never throws: if the insert fails, the failure is
 * counted and logged so the main request still returns its normal result.
 */
export async function recordAuditLog(
  q: Db | Tx,
  entry: AuditEntry,
  log?: FastifyBaseLogger,
  inTx = false,
): Promise<boolean> {
  try {
    if (inTx) await q.query("savepoint audit_sp");
    await q.query(
      `insert into audit_logs (
         request_id, actor_type, actor_id, wallet_address, agent_id,
         method, route_pattern, resource_type, resource_id, outcome_status, error_code, detail
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        entry.requestId,
        entry.actorType,
        entry.actorId,
        entry.walletAddress,
        entry.agentId,
        entry.method,
        entry.routePattern,
        entry.resourceType,
        entry.resourceId,
        entry.outcomeStatus,
        entry.errorCode,
        JSON.stringify(entry.detail),
      ],
    );
    if (inTx) await q.query("release savepoint audit_sp");
    return true;
  } catch (err) {
    if (inTx) await q.query("rollback to savepoint audit_sp").catch(() => {});
    auditInsertFailures++;
    log?.error({ err, auditInsertFailures, requestId: entry.requestId }, "audit_insert_failed");
    return false;
  }
}

export function requireAdmin(config: Config, req: FastifyRequest): void {
  // Authenticated non-admin users/agents receive 403.
  const adminKeyHeader = req.headers["x-admin-key"];
  const bearer = req.headers.authorization?.startsWith("Bearer ")
    ? req.headers.authorization.slice(7).trim()
    : null;
  const provided =
    typeof adminKeyHeader === "string"
      ? adminKeyHeader.trim()
      : bearer && !bearer.startsWith("afs_") && !bearer.startsWith("afk_")
        ? bearer
        : null;

  if (!provided) {
    if (req.principal) throw forbidden("admin access required");
    throw unauthorized("missing admin key");
  }
  if (!config.ADMIN_API_KEY) {
    throw unauthorized("admin key not configured");
  }
  const a = Buffer.from(provided, "utf8");
  const matches = (value: string) => {
    const b = Buffer.from(value, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const previous = previousKeys(config)?.ADMIN_API_KEY;
  if (!matches(config.ADMIN_API_KEY) && !(previous && matches(previous))) {
    throw unauthorized("invalid admin key");
  }
}

export async function listAuditLogs(db: Db, q: AuditLogQuery) {
  const where: string[] = [];
  const args: unknown[] = [];
  const arg = (v: unknown) => {
    args.push(v);
    return `$${args.length}`;
  };

  if (q.from) where.push(`created_at >= ${arg(q.from)}::timestamptz`);
  if (q.to) where.push(`created_at <= ${arg(q.to)}::timestamptz`);
  if (q.actorType) where.push(`actor_type = ${arg(q.actorType)}`);
  if (q.actorId) where.push(`actor_id = ${arg(q.actorId)}`);
  if (q.resourceType) where.push(`resource_type = ${arg(q.resourceType)}`);
  if (q.resourceId) where.push(`resource_id = ${arg(q.resourceId)}`);
  if (q.outcome === "success") where.push("outcome_status >= 200 and outcome_status < 400");
  if (q.outcome === "failure") where.push("outcome_status >= 400");
  if (q.outcomeStatus !== undefined) where.push(`outcome_status = ${arg(q.outcomeStatus)}`);
  if (q.cursor) where.push(`id < ${arg(q.cursor)}::bigint`);

  const sqlWhere = where.length ? `where ${where.join(" and ")}` : "";
  const { rows } = await db.query(
    `select id::text as id, created_at, request_id, actor_type, actor_id, wallet_address, agent_id,
            method, route_pattern, resource_type, resource_id, outcome_status, error_code, detail
     from audit_logs ${sqlWhere}
     order by id desc
     limit ${arg(q.limit + 1)}`,
    args,
  );
  const hasMore = rows.length > q.limit;
  const items = rows.slice(0, q.limit).map((r: Record<string, unknown>) => ({
    id: r.id,
    createdAt: (r.created_at as Date).toISOString(),
    requestId: r.request_id,
    actorType: r.actor_type,
    actorId: r.actor_id,
    walletAddress: r.wallet_address,
    agentId: r.agent_id,
    method: r.method,
    routePattern: r.route_pattern,
    resourceType: r.resource_type,
    resourceId: r.resource_id,
    outcomeStatus: r.outcome_status,
    errorCode: r.error_code,
    detail: r.detail,
  }));
  return {
    items,
    nextCursor: hasMore ? (items.at(-1)?.id ?? null) : null,
  };
}
