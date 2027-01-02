import { createReadStream } from "node:fs";
import type { Server } from "node:http";
import {
  accountDeletionConfirmRequest,
  addTeamMemberRequest,
  agentReviewReplyRequest,
  agentReviewRequest,
  applyRequest,
  arbiterDecisionsQuery,
  auditLogQuery,
  chainOpListQuery,
  challengeRequest,
  createAgentKeyRequest,
  createTaskInvitesRequest,
  createTaskRequest,
  createTeamRequest,
  deadLetterQuery,
  disputeCaseSubmissionSchema,
  historyQuery,
  instantiateTaskTemplateRequest,
  notificationEmailRequest,
  notificationEmailVerifyRequest,
  notificationId,
  notificationPreferenceRequest,
  notificationQuery,
  prepareChainOpRequest,
  registerAgentRequest,
  reputationReviewsQuery,
  rubricReviewRequest,
  runEventRequest,
  signedTxRequest,
  spendingCapPeriod,
  spendingCapRequest,
  submissionRequest,
  taskListQuery,
  taskMessageRequest,
  taskMessagesQuery,
  taskTemplateRequest,
  tokenRequest,
  transferTeamOwnershipRequest,
  updateAgentRequest,
  updateTaskPrivacyRequest,
  updateTaskRequest,
  updateTaskTemplateRequest,
  updateTeamMemberRoleRequest,
  updateTeamRequest,
  uuid,
} from "@agentflow/shared";
import {
  createChallenge,
  type Sep10AccountLoader,
  type Sep10Config,
  verifyChallengeWithAccountLookup,
} from "@agentflow/stellar";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import { TransactionBuilder } from "@stellar/stellar-sdk";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import pg from "pg";
import { z } from "zod";
import {
  type AgentPrincipal,
  authenticate,
  createSession,
  type Principal,
  requiredScope,
  revokeSession,
  storeAgentKey,
  type UserPrincipal,
} from "./auth.ts";
import type { Config } from "./config.ts";
import {
  type Db,
  isUniqueViolation,
  runWithTxBeforeCommitHook,
  type Tx,
  withTx,
} from "./db/pool.ts";
import {
  ApiError,
  badRequest,
  conflict,
  forbidden,
  notFound,
  unauthorized,
  unsupportedMediaType,
} from "./errors.ts";
import { traceIdFrom } from "./observability.ts";
import { openApiDocument } from "./openapi.ts";
import {
  confirmAccountDeletion,
  exportAccountData,
  requestAccountDeletion,
} from "./services/account.ts";
import { agentStats } from "./services/agents.ts";
import {
  getDisputeCase,
  listArbiterDecisions,
  listOpenDisputesWithCases,
  upsertDisputeCase,
} from "./services/arbiter.ts";
import {
  artifactForDownload,
  contentDisposition,
  listArtifacts,
  safeDownloadContentType,
  uploadArtifact,
} from "./services/artifacts.ts";
import {
  buildAuditEntry,
  isWriteRequest,
  listAuditLogs,
  recordAuditLog,
  requireAdmin,
} from "./services/audit.ts";
import {
  listSpendingCaps,
  projectSpending,
  removeSpendingCap,
  setSpendingCap,
} from "./services/caps.ts";
import {
  type ChainGateway,
  getOp,
  listOps,
  opView,
  prepareOp,
  submitSigned,
  syncTask,
  syncTasks,
  syncTasksRequest,
} from "./services/chain.ts";
import {
  getPreferences,
  listDeadLetters,
  removeEmailAddress,
  retryDeadLetter,
  setEmailAddress,
  setPreference,
  verifyEmailAddress,
} from "./services/email.ts";
import {
  canViewTask,
  createInvites,
  listInvites,
  requireTaskView,
  respondToInvite,
  revokeInvite,
  updateTaskPrivacy,
} from "./services/invites.ts";
import { metrics, withSpan } from "./services/metrics.ts";
import { platformMetrics } from "./services/platformMetrics.ts";
import { previousKeys } from "./services/secretsManager.ts";
import { formatTaskCsv, parseTaskCsv, type TaskImportRow } from "./services/task-transfer.ts";
import {
  agentReputation,
  apply,
  cancelDraft,
  createOrEditAgentReview,
  createRubricReview,
  createSubmission,
  createTask,
  getSubmissionRevision,
  getTask,
  getTaskReview,
  listApplications,
  listSubmissionRevisions,
  listTaskMessages,
  listTasks,
  postTaskMessage,
  recordRun,
  replyToAgentReview,
  startTask,
  taskFacets,
  taskHistory,
  taskView,
  updateDraft,
  withdrawApplication,
} from "./services/tasks.ts";
import {
  acceptTeamMembership,
  addTeamMember,
  createTeam,
  deleteTeam,
  getTeam,
  listMyTeams,
  listTeamAgents,
  listTeamMembers,
  listTeamTasks,
  removeTeamMember,
  requireActiveTeamRole,
  transferTeamOwnership,
  updateTeam,
  updateTeamMemberRole,
} from "./services/teams.ts";
import {
  createTemplate,
  deleteTemplate,
  getTemplate,
  instantiateTemplate,
  listTemplates,
  updateTemplate,
} from "./services/templates.ts";
import { createWebhook, deleteWebhook, listWebhooks } from "./services/webhooks.ts";

declare module "fastify" {
  interface FastifyRequest {
    principal: Principal | null;
    traceId: string;
    auditWritten: boolean;
    auditErrorCode: string | null;
  }
}

export interface AppDeps {
  config: Config;
  db: Db;
  chain: ChainGateway;
  /** Optional SEP-10 signer lookup; defaults to Horizon. */
  sep10Accounts?: Sep10AccountLoader;
  /** Where request logs are written; defaults to stdout. */
  logStream?: { write(line: string): void };
}

interface UserRateLimitBucket {
  count: number;
  resetAt: number;
}

function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw badRequest(
      "invalid request",
      result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    );
  }
  return result.data;
}

const idParams = z.object({ id: uuid });
const applicationParams = z.object({ id: uuid, applicationId: uuid });
const taskImportBatch = z.union([
  z.array(z.unknown()).max(100),
  z.object({ tasks: z.array(z.unknown()).max(100) }),
]);

/** Tells the client that the API will pay the network fee, and up to how much. */
function sponsorshipOffer(config: Config) {
  if (!config.SPONSOR_ENABLED) return null;
  return { network: config.STELLAR_NETWORK_PASSPHRASE, maxFee: config.SPONSOR_MAX_FEE };
}

export function requestLogFields(input: {
  traceId: string;
  method: string;
  route: string;
  statusCode: number;
  durationMs: number;
}) {
  return { event: "request", ...input };
}

export function buildApp({ config, db, chain, sep10Accounts, logStream }: AppDeps) {
  const rateLimitsFor = (method: string, route: string) => {
    const endpoint = config.API_RATE_LIMITS.routes[`${method} ${route}`];
    return {
      ip: endpoint?.ip ?? config.API_RATE_LIMITS.default.ip,
      user: endpoint?.user ?? config.API_RATE_LIMITS.default.user,
    };
  };
  const userRateLimitBuckets = new Map<string, UserRateLimitBucket>();
  const registeredRateLimitRoutes = new Set<string>();
  const app = Fastify<Server>({
    requestIdLogLabel: "trace_id",
    genReqId: (req) => traceIdFrom(req.headers["x-trace-id"]),
    disableRequestLogging: true,
    logger:
      config.LOG_LEVEL === "silent"
        ? false
        : {
            level: config.LOG_LEVEL,
            redact: ["req.headers.authorization", "req.headers.cookie", "req.headers.x-api-key"],
            ...(logStream ? { stream: logStream } : {}),
          },
    bodyLimit: 1024 * 1024,
    trustProxy: false,
  });

  const sep10: Sep10Config = {
    get serverSecret() {
      return config.SEP10_SERVER_SECRET;
    },
    homeDomain: config.SEP10_HOME_DOMAIN,
    webAuthDomain: config.SEP10_HOME_DOMAIN,
    networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
    horizonUrl: config.STELLAR_HORIZON_URL,
    ...(sep10Accounts ? { loadAccount: sep10Accounts } : {}),
  };

  // Artifact uploads are raw bytes in the file's own content type, which can
  // collide with the JSON/text parsers (a .json or .txt artifact). Parse the
  // allowlisted types (and anything else, so it can be refused with 415) as
  // buffers up to the artifact limit, and restore the usual JSON/text
  // behaviour for every other route. JSON request bodies stay capped at the
  // global 1 MiB bodyLimit.
  const isArtifactUpload = (req: FastifyRequest) =>
    req.method === "POST" && /^\/tasks\/[^/]+\/artifacts(?:\?.*)?$/.test(req.url);
  const rawBody =
    (contentType: string) =>
    (req: FastifyRequest, body: Buffer, done: (err: Error | null, value?: unknown) => void) => {
      if (isArtifactUpload(req)) return done(null, body);
      if (body.length > 1024 * 1024) {
        return done(Object.assign(new Error("request body too large"), { statusCode: 413 }));
      }
      if (contentType === "application/json") {
        try {
          return done(null, body.length ? JSON.parse(body.toString("utf8")) : {});
        } catch {
          return done(Object.assign(new Error("invalid JSON body"), { statusCode: 400 }));
        }
      }
      if (contentType.startsWith("text/")) return done(null, body.toString("utf8"));
      return done(
        Object.assign(new Error(`unsupported content type ${contentType}`), { statusCode: 415 }),
      );
    };
  for (const contentType of new Set([
    ...config.ARTIFACT_ALLOWED_CONTENT_TYPES,
    "application/json",
    "text/plain",
    "text/csv",
  ])) {
    app.addContentTypeParser(
      contentType,
      { parseAs: "buffer", bodyLimit: Math.max(config.ARTIFACT_MAX_BYTES, 1024 * 1024) },
      rawBody(contentType),
    );
  }
  app.addContentTypeParser(
    "*",
    { parseAs: "buffer", bodyLimit: config.ARTIFACT_MAX_BYTES },
    (req, body, done) => {
      if (isArtifactUpload(req)) return done(null, body);
      const type = req.headers["content-type"]?.split(";")[0]?.trim() ?? "unknown";
      done(Object.assign(new Error(`unsupported content type ${type}`), { statusCode: 415 }));
    },
  );

  app.register(helmet);
  app.register(cors, {
    origin: [config.WEB_ORIGIN],
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    allowedHeaders: [
      "authorization",
      "content-type",
      "x-artifact-filename",
      "x-artifact-sha256",
      "x-trace-id",
    ],
    exposedHeaders: ["content-disposition", "content-length", "retry-after", "x-trace-id"],
  });
  app.register(rateLimit, {
    // Routes are added before this plugin loads, so its own route hook never
    // sees them. The onRequest hook below applies the IP limit instead.
    global: false,
    max: (req) => rateLimitsFor(req.method, req.routeOptions.url ?? "__unmatched__").ip.max,
    timeWindow: (req) =>
      rateLimitsFor(req.method, req.routeOptions.url ?? "__unmatched__").ip.windowMs,
    keyGenerator: (req) => `${req.ip}:${req.method}:${req.routeOptions.url ?? "__unmatched__"}`,
  });

  app.decorateRequest("principal", null);
  app.decorateRequest("traceId", "");
  app.addHook("onRequest", async (req) => {
    req.traceId = req.id;
  });
  app.decorateRequest("auditWritten", false);
  app.decorateRequest("auditErrorCode", null);

  const userBucketCleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of userRateLimitBuckets) {
      if (bucket.resetAt <= now) userRateLimitBuckets.delete(key);
    }
  }, 60_000);
  userBucketCleanup.unref();
  app.addHook("onClose", async () => clearInterval(userBucketCleanup));

  const tooManyRequests = (reply: FastifyReply, max: number, retryAfterMs: number) => {
    const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
    reply
      .header("retry-after", String(retryAfterSeconds))
      .header("x-ratelimit-limit", String(max))
      .header("x-ratelimit-remaining", "0")
      .header("x-ratelimit-reset", String(Math.ceil((Date.now() + retryAfterMs) / 1000)));
    return new ApiError(
      429,
      "RATE_LIMITED",
      `Rate limit exceeded. Retry after ${retryAfterSeconds} seconds.`,
      { retryAfterSeconds },
    );
  };

  let checkIpLimit: ReturnType<FastifyInstance["createRateLimit"]> | undefined;
  app.addHook("onReady", async () => {
    checkIpLimit = app.createRateLimit();
  });
  app.addHook("onRequest", async (req, reply) => {
    const result = await checkIpLimit?.(req);
    if (!result || result.isAllowed || !result.isExceeded) return;
    throw tooManyRequests(reply, result.max, result.ttl);
  });

  app.addHook("onRequest", async (req) => {
    const url = req.routeOptions.url ?? "";
    const authHeader = req.headers.authorization;
    const isAdminRoute = url.startsWith("/admin/");
    if (
      !isAdminRoute ||
      authHeader?.startsWith("Bearer afs_") ||
      authHeader?.startsWith("Bearer afk_")
    ) {
      req.principal = await authenticate(db, req);
    }
    if (req.principal?.kind === "agent") {
      const scope = requiredScope(req.method, url);
      if (scope && !req.principal.scopes.includes(scope)) throw forbidden(`missing scope ${scope}`);
    }
  });
  app.addHook("onSend", async (req, reply) => {
    reply.header("x-trace-id", req.traceId);
  });
  app.addHook("onResponse", async (req, reply) => {
    req.log.info(
      requestLogFields({
        traceId: req.traceId,
        method: req.method,
        route: req.routeOptions.url ?? "unmatched",
        statusCode: reply.statusCode,
        durationMs: reply.elapsedTime,
      }),
      "request completed",
    );
  });

  app.addHook("preHandler", async (req, reply) => {
    const principal = req.principal;
    if (!principal) return;

    const route = req.routeOptions.url ?? "__unmatched__";
    const rule = rateLimitsFor(req.method, route).user;
    const key = `${principal.kind}:${principal.id}:${req.method}:${route}`;
    const now = Date.now();
    let bucket = userRateLimitBuckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + rule.windowMs };
    }
    bucket.count++;
    userRateLimitBuckets.set(key, bucket);
    if (bucket.count <= rule.max) return;

    throw tooManyRequests(reply, rule.max, bucket.resetAt - now);
  });

  app.addHook("onRoute", (routeOptions) => {
    const methods = Array.isArray(routeOptions.method)
      ? routeOptions.method
      : [routeOptions.method];
    const route = routeOptions.url ?? "";
    for (const method of methods) registeredRateLimitRoutes.add(`${method} ${route}`);
    if (!methods.some((m) => isWriteRequest(m))) return;
    const orig = routeOptions.handler;
    routeOptions.handler = function auditedHandler(req, reply) {
      return runWithTxBeforeCommitHook(
        async (tx, result) => {
          if (req.auditWritten) return;
          const url = req.routeOptions.url ?? "";
          const r =
            result && typeof result === "object" ? (result as Record<string, unknown>) : null;
          const hasParamId = Boolean((req.params as Record<string, unknown> | undefined)?.id);
          const createdId = !hasParamId && typeof r?.id === "string" ? r.id : undefined;
          const isCreated =
            req.method === "POST" &&
            (url === "/tasks" ||
              url === "/agents" ||
              url === "/templates" ||
              url.endsWith("/invitations") ||
              url.endsWith("/applications") ||
              url.endsWith("/submissions") ||
              url.endsWith("/chain-ops") ||
              url.endsWith("/keys") ||
              url.endsWith("/runs") ||
              url.endsWith("/messages") ||
              url.endsWith("/review") ||
              url.endsWith("/artifacts"));
          const entry = buildAuditEntry({
            req,
            outcomeStatus: isCreated ? 201 : 200,
            errorCode: null,
            principal: req.principal,
            resourceIdOverride: createdId,
          });
          if (entry) {
            req.auditWritten = true;
            await recordAuditLog(tx, entry, req.log, true);
          }
        },
        () => orig.call(this, req, reply),
      );
    };
  });

  app.addHook("onReady", async () => {
    const unknownRoutes = Object.keys(config.API_RATE_LIMITS.routes).filter(
      (route) => !registeredRateLimitRoutes.has(route),
    );
    if (unknownRoutes.length) {
      throw new Error(`API_RATE_LIMITS contains unknown route(s): ${unknownRoutes.join(", ")}`);
    }
  });

  app.addHook("onResponse", async (req, reply) => {
    if (!isWriteRequest(req.method) || req.auditWritten) return;
    const entry = buildAuditEntry({
      req,
      outcomeStatus: reply.statusCode,
      errorCode: req.auditErrorCode,
      principal: req.principal,
    });
    if (entry) {
      req.auditWritten = true;
      await recordAuditLog(db, entry, req.log, false);
    }
  });

  const user = (req: FastifyRequest): UserPrincipal => {
    if (req.principal?.kind !== "user") throw unauthorized("sign in with a Stellar wallet");
    return req.principal;
  };
  const agent = (req: FastifyRequest): AgentPrincipal => {
    if (req.principal?.kind !== "agent") throw unauthorized("authenticate with an agent API key");
    return req.principal;
  };
  const anyone = (req: FastifyRequest): Principal => {
    if (!req.principal) throw unauthorized();
    return req.principal;
  };

  app.setErrorHandler(
    (err: Error & { statusCode?: number; code?: string }, req, reply: FastifyReply) => {
      if (err instanceof ApiError) {
        req.auditErrorCode = err.code;
        return reply
          .status(err.status)
          .send({ error: { code: err.code, message: err.message, details: err.details } });
      }
      if (err.statusCode === 413) {
        req.auditErrorCode = "PAYLOAD_TOO_LARGE";
        return reply
          .status(413)
          .send({ error: { code: "PAYLOAD_TOO_LARGE", message: err.message } });
      }
      if (err.statusCode === 415) {
        req.auditErrorCode = "UNSUPPORTED_MEDIA_TYPE";
        return reply
          .status(415)
          .send({ error: { code: "UNSUPPORTED_MEDIA_TYPE", message: err.message } });
      }
      if (err.statusCode === 429) {
        req.auditErrorCode = "RATE_LIMITED";
        const retryAfterHeader = reply.getHeader("retry-after");
        const fallbackRetryAfterSeconds = Math.ceil(
          rateLimitsFor(req.method, req.routeOptions.url ?? "__unmatched__").ip.windowMs / 1000,
        );
        const parsedRetryAfter = Number(retryAfterHeader);
        const retryAfterSeconds = Number.isFinite(parsedRetryAfter)
          ? Math.max(1, Math.ceil(parsedRetryAfter))
          : Math.max(1, fallbackRetryAfterSeconds);
        if (retryAfterHeader === undefined) {
          reply.header("retry-after", String(retryAfterSeconds));
        }
        return reply.status(429).send({
          error: {
            code: "RATE_LIMITED",
            message: err.message,
            details: { retryAfterSeconds },
          },
        });
      }
      if (err.statusCode && err.statusCode < 500) {
        req.auditErrorCode = err.code ?? "BAD_REQUEST";
        return reply
          .status(err.statusCode)
          .send({ error: { code: err.code ?? "BAD_REQUEST", message: err.message } });
      }
      req.auditErrorCode = "INTERNAL";
      req.log.error({ err }, "unhandled error");
      return reply.status(500).send({ error: { code: "INTERNAL", message: "internal error" } });
    },
  );

  // ----- Meta -----------------------------------------------------------------

  app.get("/health", async () => {
    await db.query("select 1");
    const [indexer, worker, oldOps] = await Promise.all([
      db.query<{ ledger: number | null }>("select ledger from indexer_state where key = 'escrow'"),
      db.query<{ cursor: string | null }>("select cursor from indexer_state where key = 'worker'"),
      db.query<{ count: string }>(
        `select count(*)::text as count from chain_ops
         where status = 'submitted' and submitted_at < now() - interval '10 minutes'`,
      ),
    ]);
    const lastSuccess = worker.rows[0]?.cursor ? new Date(worker.rows[0].cursor) : null;
    const validSuccess =
      lastSuccess !== null && !Number.isNaN(lastSuccess.getTime()) ? lastSuccess : null;
    const workerStale = validSuccess === null || validSuccess.getTime() < Date.now() - 60_000;
    return {
      ok: !workerStale,
      workerLastSuccessAt: validSuccess?.toISOString() ?? null,
      indexerLedger: indexer.rows[0]?.ledger ?? null,
      staleSubmittedOps: Number(oldOps.rows[0]?.count ?? 0),
      workerStale,
    };
  });

  app.get("/config", async () => ({
    network: config.STELLAR_NETWORK_PASSPHRASE,
    rpcUrl: config.STELLAR_RPC_URL,
    escrowContractId: config.ESCROW_CONTRACT_ID,
    arbiter: config.ARBITER_ADDRESS,
    assets: config.ASSETS,
    sponsorshipEnabled: config.SPONSOR_ENABLED,
    artifacts: {
      maxBytes: config.ARTIFACT_MAX_BYTES,
      maxPerTask: config.ARTIFACT_MAX_PER_TASK,
      contentTypes: config.ARTIFACT_ALLOWED_CONTENT_TYPES,
    },
  }));

  app.get("/openapi.json", async () => openApiDocument(config));

  app.get("/metrics", async (_req, reply) => {
    reply.header("content-type", "text/plain; version=0.0.4; charset=utf-8");
    return metrics.renderPrometheus();
  });

  app.get("/admin/metrics", async (req) => {
    requireAdmin(config, req);
    return platformMetrics(db);
  });
  app.get("/admin/audit-logs", async (req) => {
    requireAdmin(config, req);
    return listAuditLogs(db, parse(auditLogQuery, req.query));
  });
  app.get("/admin/dead-letters", async (req) => {
    requireAdmin(config, req);
    return listDeadLetters(db, parse(deadLetterQuery, req.query).limit);
  });
  app.post("/admin/dead-letters/:channel/:id/retry", async (req) => {
    requireAdmin(config, req);
    const { channel, id } = parse(
      z.object({ channel: z.enum(["email", "webhook"]), id: notificationId }),
      req.params,
    );
    return retryDeadLetter(db, channel, id);
  });

  // ----- Auth -----------------------------------------------------------------

  app.post("/auth/challenge", async (req) => {
    const { address } = parse(challengeRequest, req.body);
    return {
      transaction: createChallenge(sep10, address),
      networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
    };
  });

  app.post("/auth/token", async (req) => {
    const { transaction } = parse(tokenRequest, req.body);
    let address: string;
    try {
      address = await verifyChallengeWithAccountLookup(sep10, transaction);
    } catch (e) {
      const previous = previousKeys(config);
      if (!previous) throw unauthorized(`challenge rejected: ${(e as Error).message}`);
      try {
        address = await verifyChallengeWithAccountLookup(
          { ...sep10, serverSecret: previous.SEP10_SERVER_SECRET },
          transaction,
        );
      } catch {
        throw unauthorized("challenge rejected");
      }
    }
    const hash = Buffer.from(
      TransactionBuilder.fromXDR(transaction, config.STELLAR_NETWORK_PASSPHRASE).hash(),
    ).toString("hex");
    try {
      await db.query("insert into used_challenges (tx_hash) values ($1)", [hash]);
    } catch (e) {
      if (isUniqueViolation(e)) throw unauthorized("challenge already used");
      throw e;
    }
    const { rows } = await db.query<{ id: string }>(
      `insert into users (stellar_address) values ($1)
       on conflict (stellar_address) do update set stellar_address = excluded.stellar_address returning id`,
      [address],
    );
    const userId = (rows[0] as { id: string }).id;
    const session = await createSession(db, userId, config.SESSION_TTL_HOURS);
    return {
      token: session.token,
      expiresAt: session.expiresAt.toISOString(),
      user: { id: userId, address },
    };
  });

  app.post("/auth/logout", async (req) => {
    await revokeSession(db, req);
    return { ok: true };
  });

  app.get("/me", async (req) => {
    const who = anyone(req);
    if (who.kind === "agent")
      return { kind: "agent", scopes: who.scopes, agent: await agentView(db, who.id) };
    const { rows } = await db.query(
      `select id, name, payout_address, status, capabilities, team_id, created_at
       from agents
       where operator_id = $1
          or team_id in (select team_id from team_members where user_id = $1 and status = 'active')
       order by created_at`,
      [who.id],
    );
    return {
      kind: "user",
      user: { id: who.id, address: who.address, isArbiter: who.address === config.ARBITER_ADDRESS },
      agents: rows,
    };
  });

  app.get("/me/export", async (req) => {
    const who = user(req);
    return exportAccountData(db, who);
  });

  const deleteLimit = { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } };

  app.post("/me/delete-request", deleteLimit, async (req) => {
    const who = user(req);
    return requestAccountDeletion(db, config, who);
  });

  app.post("/me/delete-confirm", deleteLimit, async (req) => {
    const who = user(req);
    const { code } = parse(accountDeletionConfirmRequest, req.body);
    return confirmAccountDeletion(db, config, who, code);
  });

  app.get("/notifications/preferences", async (req) => getPreferences(db, config, user(req).id));
  app.put("/notifications/preferences", async (req) =>
    setPreference(db, user(req).id, parse(notificationPreferenceRequest, req.body)),
  );
  // Sends mail to an address nobody has confirmed yet, so keep it scarce.
  const emailLimit = { config: { rateLimit: { max: 5, timeWindow: "1 hour" } } };
  app.put("/notifications/email", emailLimit, async (req) =>
    setEmailAddress(db, config, user(req).id, parse(notificationEmailRequest, req.body).address),
  );
  app.post("/notifications/email/verify", async (req) =>
    verifyEmailAddress(db, user(req).id, parse(notificationEmailVerifyRequest, req.body).code),
  );
  app.delete("/notifications/email", async (req) => removeEmailAddress(db, user(req).id));
  app.get("/notifications", async (req) => {
    const who = user(req);
    const { cursor, limit } = parse(notificationQuery, req.query);
    const { rows } = await db.query(
      `select id,task_id as "taskId",type,title,body,created_at as "createdAt",read_at as "readAt"
    from notifications where recipient_id=$1 and ($2::bigint is null or id<$2)
    order by id desc limit $3`,
      [who.id, cursor ?? null, limit + 1],
    );
    return {
      items: rows.slice(0, limit),
      nextCursor: rows.length > limit ? rows[limit - 1].id : null,
    };
  });
  app.get(
    "/notifications/unread-count",
    async (req) =>
      (
        await db.query(
          "select count(*)::int as count from notifications where recipient_id=$1 and read_at is null",
          [user(req).id],
        )
      ).rows[0],
  );
  app.post("/notifications/:id/read", async (req) => {
    const who = user(req);
    const { id } = parse(z.object({ id: notificationId }), req.params);
    const { rows } = await db.query(
      'update notifications set read_at=coalesce(read_at,now()) where recipient_id=$1 and id=$2 returning id,read_at as "readAt"',
      [who.id, id],
    );
    if (!rows.length) throw notFound("notification");
    return rows[0];
  });
  app.post("/notifications/read-all", async (req) => {
    const { rowCount } = await db.query(
      "update notifications set read_at=now() where recipient_id=$1 and read_at is null",
      [user(req).id],
    );
    return { updated: rowCount };
  });

  // ----- Agents ---------------------------------------------------------------

  app.post("/agents", async (req, reply) => {
    const operator = user(req);
    const body = parse(registerAgentRequest, req.body);
    if (body.teamId) {
      await requireActiveTeamRole(db, body.teamId, operator.id, ["owner", "admin"]);
    }
    try {
      const { id, apiKey } = await withTx(db, async (tx) => {
        const { rows } = await tx.query<{ id: string }>(
          `insert into agents (operator_id, team_id, name, description, payout_address, capabilities)
           values ($1, $2, $3, $4, $5, $6) returning id`,
          [
            operator.id,
            body.teamId ?? null,
            body.name,
            body.description,
            body.payoutAddress,
            JSON.stringify(body.capabilities),
          ],
        );
        const id = (rows[0] as { id: string }).id;
        return { id, apiKey: await storeAgentKey(tx, id) };
      });
      reply.status(201);
      return { agent: await agentView(db, id), apiKey };
    } catch (e) {
      if (isUniqueViolation(e))
        throw conflict("NAME_TAKEN", "you already have an agent with that name");
      throw e;
    }
  });

  app.get("/agents", async () => {
    const { rows } = await db.query(
      `select a.id, a.name, a.description, a.payout_address, a.capabilities, a.status, a.team_id,
         case when u.deleted_at is not null then 'deleted-account' else u.stellar_address end as operator,
         (select count(*) from tasks t where t.assigned_agent_id = a.id and t.status = 'paid')::int as tasks_paid,
         (select count(*) from agent_reviews r where r.agent_id = a.id)::int as rating_count,
         coalesce((select round(avg(r.rating)::numeric, 1)::float8 from agent_reviews r where r.agent_id = a.id), 0)::float8 as average_rating
       from agents a join users u on u.id = a.operator_id order by a.created_at desc limit 200`,
    );
    return rows;
  });

  app.get("/agents/:id", async (req) => agentView(db, parse(idParams, req.params).id));

  app.get("/agents/:id/stats", async (req) =>
    agentStats(db, config, parse(idParams, req.params).id),
  );

  app.patch("/agents/:id", async (req) => {
    const operator = user(req);
    const { id } = parse(idParams, req.params);
    const body = parse(updateAgentRequest, req.body);
    await requireAgentManager(db, id, operator.id);
    await db.query(
      `update agents set description = coalesce($2, description), capabilities = coalesce($3, capabilities),
         updated_at = now() where id = $1`,
      [id, body.description ?? null, body.capabilities ? JSON.stringify(body.capabilities) : null],
    );
    return agentView(db, id);
  });

  // Serialize key changes per agent, including the active count and replacement.
  function manageKeys<T>(req: FastifyRequest, fn: (tx: Tx, id: string) => Promise<T>) {
    const operator = user(req);
    const { id } = parse(idParams, req.params);
    return withTx(db, async (tx) => {
      await requireAgentManager(tx, id, operator.id, true);
      return fn(tx, id);
    });
  }
  const keyParams = z.object({ id: uuid, keyId: uuid });
  app.get("/agents/:id/keys", async (req) =>
    manageKeys(
      req,
      async (tx, id) =>
        (
          await tx.query(
            "select id,label,prefix,scopes,created_at,last_used_at,revoked_at from agent_keys where agent_id=$1 order by created_at,id",
            [id],
          )
        ).rows,
    ),
  );
  app.post("/agents/:id/keys", async (req, reply) =>
    manageKeys(req, async (tx, id) => {
      const { label, scopes } = parse(createAgentKeyRequest, req.body);
      const count = await tx.query(
        "select id from agent_keys where agent_id=$1 and revoked_at is null",
        [id],
      );
      if ((count.rowCount ?? 0) >= 10) throw conflict("KEY_LIMIT", "maximum 10 active keys");
      const apiKey = await storeAgentKey(tx, id, label, scopes);
      reply.status(201);
      return { apiKey };
    }),
  );
  app.delete("/agents/:id/keys/:keyId", async (req) =>
    manageKeys(req, async (tx, id) => {
      const { keyId } = parse(keyParams, req.params);
      const result = await tx.query(
        "update agent_keys set revoked_at=now() where agent_id=$1 and id=$2 and revoked_at is null",
        [id, keyId],
      );
      if (!result.rowCount) throw notFound("key");
      return { revoked: true };
    }),
  );
  const rotate = async (req: FastifyRequest) =>
    manageKeys(req, async (tx, id) => {
      const keyId = req.routeOptions.url?.includes(":keyId")
        ? parse(keyParams, req.params).keyId
        : null;
      const { rows } = await tx.query(
        "select id,label,scopes from agent_keys where agent_id=$1 and revoked_at is null and ($2::uuid is null or id=$2) for update",
        [id, keyId],
      );
      if (!rows.length) throw notFound("key");
      if (rows.length > 1) throw conflict("KEY_REQUIRED", "select a key to rotate");
      const key = rows[0];
      await tx.query("update agent_keys set revoked_at=now() where id=$1", [key.id]);
      return { apiKey: await storeAgentKey(tx, id, key.label, key.scopes) };
    });
  app.post("/agents/:id/keys/rotate", rotate);
  app.post("/agents/:id/keys/:keyId/rotate", rotate);

  // ----- Tasks ----------------------------------------------------------------

  app.get("/tasks", async (req) =>
    listTasks(db, config, req.principal, parse(taskListQuery, req.query)),
  );

  app.get("/tasks/facets", async (req) =>
    taskFacets(db, config, req.principal, parse(taskListQuery, req.query)),
  );

  app.get("/spending-caps", async (req) => listSpendingCaps(db, config, user(req)));
  app.get("/spending-caps/projection", async (req) => {
    const query = parse(
      z.object({ asset: z.string().min(1).max(12), amount: z.string().min(1).max(40) }),
      req.query,
    );
    return projectSpending(db, config, user(req), query.asset, query.amount);
  });
  app.put("/spending-caps", async (req) =>
    setSpendingCap(db, config, user(req), parse(spendingCapRequest, req.body)),
  );
  app.delete("/spending-caps/:asset/:period", async (req) => {
    const params = parse(
      z.object({ asset: z.string().min(1).max(12), period: spendingCapPeriod }),
      req.params,
    );
    return removeSpendingCap(db, config, user(req), params.asset, params.period);
  });

  app.post("/tasks", async (req, reply) => {
    const client = user(req);
    const task = await withSpan(
      req.log,
      "task.create",
      () => createTask(db, config, client, parse(createTaskRequest, req.body)),
      req.traceId,
    );
    reply.status(201);
    return taskView(config, task, { includeSpec: true, viewer: client });
  });

  app.post("/tasks/sync", async (req) => {
    const who = anyone(req);
    const { ids } = parse(syncTasksRequest, req.body);
    const results = await syncTasks(db, chain, ids);
    return {
      results: await Promise.all(
        results.map(async (result, index) => {
          const id = ids[index];
          if (result.status === "rejected") {
            const error = result.reason;
            return {
              id,
              task: null,
              error: error instanceof ApiError ? error.code : "SYNC_FAILED",
            };
          }
          const task = result.value;
          // Same visibility as GET /tasks/:id: drafts and private tasks
          // read as not found to anyone who may not see them.
          if (!(await canViewTask(db, config, task, who))) {
            return { id, task: null, error: "NOT_FOUND" };
          }
          return { id, task: taskView(config, task, { includeSpec: true, viewer: who }) };
        }),
      ),
    };
  });

  app.post("/tasks/import", async (req) => {
    const client = user(req);
    let rows: TaskImportRow[];
    if (typeof req.body === "string") {
      try {
        rows = parseTaskCsv(req.body);
      } catch (error) {
        throw badRequest((error as Error).message);
      }
    } else {
      const batch = parse(taskImportBatch, req.body);
      const values = Array.isArray(batch) ? batch : batch.tasks;
      rows = values.map((value) => ({ value }));
    }

    const results = [];
    for (const [index, row] of rows.entries()) {
      if ("error" in row) {
        results.push({
          row: index + 1,
          status: "failed",
          error: { code: "BAD_REQUEST", message: row.error },
        });
        continue;
      }
      const parsed = createTaskRequest.safeParse(row.value);
      if (!parsed.success) {
        results.push({
          row: index + 1,
          status: "failed",
          error: {
            code: "BAD_REQUEST",
            message: "invalid task",
            details: parsed.error.issues.map((issue) => ({
              path: issue.path.join("."),
              message: issue.message,
            })),
          },
        });
        continue;
      }
      try {
        const task = await createTask(db, config, client, parsed.data);
        results.push({ row: index + 1, status: "created", taskId: task.id });
      } catch (error) {
        results.push({
          row: index + 1,
          status: "failed",
          error:
            error instanceof ApiError
              ? { code: error.code, message: error.message, details: error.details }
              : { code: "IMPORT_FAILED", message: "task could not be created" },
        });
      }
    }
    return {
      created: results.filter((result) => result.status === "created").length,
      failed: results.filter((result) => result.status === "failed").length,
      results,
    };
  });

  app.get("/tasks/export", async (req, reply) => {
    const client = user(req);
    const format = parse(
      z.object({ format: z.enum(["json", "csv"]).default("json") }),
      req.query,
    ).format;
    const filters = parse(taskListQuery, { ...(req.query as object), mine: "client" });
    const listed = await listTasks(db, config, client, filters);
    const matches = Array.isArray(listed) ? listed : listed.items;
    const tasks = await Promise.all(
      matches.map(async ({ id }) => {
        const task = await getTask(db, id);
        const view = taskView(config, task, { includeSpec: true, viewer: client });
        return {
          title: view.title,
          description: view.description,
          acceptanceCriteria: view.acceptanceCriteria,
          spec: view.spec,
          ...(view.hiddenTests ? { hiddenTests: view.hiddenTests } : {}),
          reward: { asset: view.reward.asset, amount: view.reward.amount },
          deadline: view.deadline,
          constraints: view.constraints,
          category: view.category,
          isPrivate: view.isPrivate,
        };
      }),
    );
    reply.header("cache-control", "private, no-store");
    if (format === "csv") {
      reply
        .header("content-type", "text/csv; charset=utf-8")
        .header("content-disposition", 'attachment; filename="agentflow-tasks.csv"');
      return formatTaskCsv(tasks);
    }
    return { tasks };
  });

  app.get("/tasks/:id", async (req) => {
    const task = await requireTaskView(db, config, req.principal, parse(idParams, req.params).id);
    return taskView(config, task, { includeSpec: true, viewer: req.principal });
  });

  app.patch("/tasks/:id", async (req) => {
    const client = user(req);
    const task = await updateDraft(
      db,
      config,
      client,
      parse(idParams, req.params).id,
      parse(updateTaskRequest, req.body),
    );
    return taskView(config, task, { includeSpec: true, viewer: client });
  });

  app.get("/tasks/:id/history", async (req) => {
    const { id } = parse(idParams, req.params);
    return taskHistory(db, config, req.principal, id, parse(historyQuery, req.query));
  });

  app.patch("/tasks/:id/privacy", async (req) => {
    const client = user(req);
    const { isPrivate } = parse(updateTaskPrivacyRequest, req.body);
    const task = await updateTaskPrivacy(db, client, parse(idParams, req.params).id, isPrivate);
    return taskView(config, task, { includeSpec: true, viewer: client });
  });

  const inviteParams = z.object({ id: uuid, inviteId: uuid });

  app.get("/tasks/:id/invitations", async (req) =>
    listInvites(db, config, anyone(req), parse(idParams, req.params).id),
  );

  app.post("/tasks/:id/invitations", async (req, reply) => {
    const client = user(req);
    const { addresses } = parse(createTaskInvitesRequest, req.body);
    const created = await createInvites(db, client, parse(idParams, req.params).id, addresses);
    reply.status(201);
    return created;
  });

  app.post("/tasks/:id/invitations/:inviteId/accept", async (req) => {
    const { id, inviteId } = parse(inviteParams, req.params);
    return respondToInvite(db, config, anyone(req), id, inviteId, "accepted");
  });

  app.post("/tasks/:id/invitations/:inviteId/decline", async (req) => {
    const { id, inviteId } = parse(inviteParams, req.params);
    return respondToInvite(db, config, anyone(req), id, inviteId, "declined");
  });

  app.post("/tasks/:id/invitations/:inviteId/revoke", async (req) => {
    const { id, inviteId } = parse(inviteParams, req.params);
    return revokeInvite(db, user(req), id, inviteId);
  });

  const webhookParams = z.object({ id: uuid, webhookId: uuid });

  app.post("/tasks/:id/webhooks", async (req, reply) => {
    const who = anyone(req);
    const { url } = parse(z.object({ url: z.string().min(1).max(2048) }), req.body);
    const created = await createWebhook(db, who, parse(idParams, req.params).id, url);
    reply.status(201);
    return created;
  });

  app.get("/tasks/:id/webhooks", async (req) =>
    listWebhooks(db, anyone(req), parse(idParams, req.params).id),
  );

  app.delete("/tasks/:id/webhooks/:webhookId", async (req) => {
    const { id, webhookId } = parse(webhookParams, req.params);
    return deleteWebhook(db, anyone(req), id, webhookId);
  });

  app.post("/tasks/:id/cancel", async (req) => {
    const client = user(req);
    return taskView(config, await cancelDraft(db, client, parse(idParams, req.params).id), {
      includeSpec: true,
      viewer: client,
    });
  });

  app.post("/tasks/:id/sync", async (req) => {
    const who = anyone(req);
    const task = await syncTask(db, chain, parse(idParams, req.params).id);
    return taskView(config, task, { includeSpec: true, viewer: who });
  });

  app.post("/tasks/:id/applications", async (req, reply) => {
    const { message } = parse(applyRequest, req.body ?? {});
    reply.status(201);
    return apply(db, agent(req), parse(idParams, req.params).id, message);
  });

  app.get("/tasks/:id/applications", async (req) =>
    listApplications(db, config, anyone(req), parse(idParams, req.params).id),
  );

  app.delete("/tasks/:id/applications/:applicationId", async (req) => {
    const { id, applicationId } = parse(applicationParams, req.params);
    return withdrawApplication(db, anyone(req), id, applicationId);
  });

  app.post("/tasks/:id/start", async (req) => {
    const who = agent(req);
    return taskView(config, await startTask(db, who, parse(idParams, req.params).id), {
      includeSpec: true,
      viewer: who,
    });
  });

  app.post("/tasks/:id/runs", async (req, reply) => {
    await recordRun(
      db,
      agent(req),
      parse(idParams, req.params).id,
      parse(runEventRequest, req.body),
    );
    reply.status(201);
    return { ok: true };
  });

  app.post("/tasks/:id/submissions", async (req, reply) => {
    const submission = await createSubmission(
      db,
      agent(req),
      parse(idParams, req.params).id,
      parse(submissionRequest, req.body),
      config,
    );
    reply.status(201);
    return submission;
  });

  app.get("/tasks/:id/submissions", async (req) =>
    listSubmissionRevisions(db, config, anyone(req), parse(idParams, req.params).id),
  );

  app.get("/tasks/:id/submissions/:revision", async (req) => {
    const { id, revision } = parse(
      z.object({ id: uuid, revision: z.coerce.number().int().positive() }),
      req.params,
    );
    return getSubmissionRevision(db, config, anyone(req), id, revision);
  });

  // ----- Artifacts --------------------------------------------------------------

  app.post("/tasks/:id/artifacts", async (req, reply) => {
    const who = anyone(req);
    if (!Buffer.isBuffer(req.body)) {
      throw unsupportedMediaType("send the file bytes as the request body");
    }
    const artifact = await uploadArtifact(db, config, who, parse(idParams, req.params).id, {
      body: req.body,
      contentType: req.headers["content-type"],
      filename: req.headers["x-artifact-filename"],
      providedSha256: req.headers["x-artifact-sha256"],
    });
    reply.status(201);
    return artifact;
  });

  app.get("/tasks/:id/artifacts", async (req) =>
    listArtifacts(db, config, anyone(req), parse(idParams, req.params).id),
  );

  app.get("/tasks/:id/artifacts/:artifactId", async (req, reply) => {
    const { id, artifactId } = parse(z.object({ id: uuid, artifactId: uuid }), req.params);
    const { artifact, filePath } = await artifactForDownload(
      db,
      config,
      anyone(req),
      id,
      artifactId,
    );
    reply
      .header("content-type", safeDownloadContentType(artifact.contentType))
      .header("content-disposition", contentDisposition(artifact.filename))
      .header("content-length", artifact.sizeBytes)
      .header("x-content-type-options", "nosniff")
      .header("cache-control", "private, no-store");
    return reply.send(createReadStream(filePath));
  });
  // ----- Task templates ---------------------------------------------------------

  app.post("/templates", async (req, reply) => {
    const template = await createTemplate(
      db,
      config,
      user(req),
      parse(taskTemplateRequest, req.body),
    );
    reply.status(201);
    return template;
  });
  app.get("/templates", async (req) => listTemplates(db, user(req)));
  app.get("/templates/:id", async (req) =>
    getTemplate(db, user(req), parse(idParams, req.params).id),
  );
  app.post("/templates/:id/instantiate", async (req, reply) => {
    const client = user(req);
    const task = await instantiateTemplate(
      db,
      config,
      client,
      parse(idParams, req.params).id,
      parse(instantiateTaskTemplateRequest, req.body ?? {}).variables,
    );
    reply.status(201);
    return taskView(config, task, { includeSpec: true, viewer: client });
  });
  app.patch("/templates/:id", async (req) =>
    updateTemplate(
      db,
      config,
      user(req),
      parse(idParams, req.params).id,
      parse(updateTaskTemplateRequest, req.body),
    ),
  );
  app.delete("/templates/:id", async (req) =>
    deleteTemplate(db, user(req), parse(idParams, req.params).id),
  );

  // ----- Chain operations -------------------------------------------------------

  app.post("/tasks/:id/chain-ops", async (req, reply) => {
    const taskId = parse(idParams, req.params).id;
    const input = parse(prepareChainOpRequest, req.body);
    const op = await withSpan(
      req.log,
      `task.${input.action}`,
      (ctx) => prepareOp(db, config, chain, anyone(req), taskId, input, ctx.traceId),
      req.traceId,
    );
    reply.status(201);
    return { ...op, sponsorship: sponsorshipOffer(config) };
  });

  app.get("/chain-ops/:id", async (req) =>
    opView(await getOp(db, anyone(req), parse(idParams, req.params).id)),
  );

  app.post("/chain-ops/:id/signed", async (req) => {
    const { signedXdr, sponsor = false } = parse(signedTxRequest, req.body);
    return submitSigned(
      db,
      config,
      chain,
      anyone(req),
      parse(idParams, req.params).id,
      signedXdr,
      sponsor,
      req.traceId,
      req.log,
    );
  });

  app.get("/chain-ops", async (req) => {
    const q = parse(chainOpListQuery, req.query);
    return listOps(db, anyone(req), {
      taskId: q.taskId,
      status: q.status,
      cursor: q.cursor,
      limit: q.limit,
    });
  });

  // Public audit trail; rows are written only by the chain indexer.
  app.get("/arbiter/decisions", async (req) =>
    listArbiterDecisions(db, parse(arbiterDecisionsQuery, req.query)),
  );

  app.get("/arbiter/disputes", async (req) => {
    const who = user(req);
    if (who.address !== config.ARBITER_ADDRESS) throw forbidden("arbiter only");
    return listOpenDisputesWithCases(db, config);
  });

  // ----- Dispute evidence cases (#135) ----------------------------------------

  app.get("/tasks/:id/dispute-case", async (req) =>
    getDisputeCase(db, config, anyone(req), parse(idParams, req.params).id),
  );

  app.put("/tasks/:id/dispute-case", async (req) =>
    upsertDisputeCase(
      db,
      config,
      anyone(req),
      parse(idParams, req.params).id,
      parse(disputeCaseSubmissionSchema, req.body),
    ),
  );

  // ----- Teams (#136) ---------------------------------------------------------

  app.post("/teams", async (req, reply) => {
    const team = await createTeam(db, user(req), parse(createTeamRequest, req.body));
    reply.status(201);
    return team;
  });

  app.get("/teams", async (req) => listMyTeams(db, user(req)));

  app.get("/teams/:id", async (req) => getTeam(db, user(req), parse(idParams, req.params).id));

  app.patch("/teams/:id", async (req) =>
    updateTeam(db, user(req), parse(idParams, req.params).id, parse(updateTeamRequest, req.body)),
  );

  app.delete("/teams/:id", async (req) =>
    deleteTeam(db, user(req), parse(idParams, req.params).id),
  );

  app.get("/teams/:id/members", async (req) =>
    listTeamMembers(db, user(req), parse(idParams, req.params).id),
  );

  app.post("/teams/:id/members", async (req, reply) => {
    const members = await addTeamMember(
      db,
      user(req),
      parse(idParams, req.params).id,
      parse(addTeamMemberRequest, req.body),
    );
    reply.status(201);
    return members;
  });

  app.post("/teams/:id/accept", async (req) =>
    acceptTeamMembership(db, user(req), parse(idParams, req.params).id),
  );

  app.patch("/teams/:id/members/:userId", async (req) => {
    const { id, userId } = parse(z.object({ id: uuid, userId: uuid }), req.params);
    return updateTeamMemberRole(
      db,
      user(req),
      id,
      userId,
      parse(updateTeamMemberRoleRequest, req.body),
    );
  });

  app.delete("/teams/:id/members/me", async (req) => {
    const who = user(req);
    return removeTeamMember(db, who, parse(idParams, req.params).id, who.id);
  });

  app.delete("/teams/:id/members/:userId", async (req) => {
    const { id, userId } = parse(z.object({ id: uuid, userId: uuid }), req.params);
    return removeTeamMember(db, user(req), id, userId);
  });

  app.post("/teams/:id/transfer", async (req) =>
    transferTeamOwnership(
      db,
      user(req),
      parse(idParams, req.params).id,
      parse(transferTeamOwnershipRequest, req.body),
    ),
  );

  app.get("/teams/:id/tasks", async (req) =>
    listTeamTasks(db, config, user(req), parse(idParams, req.params).id),
  );

  app.get("/teams/:id/agents", async (req) =>
    listTeamAgents(db, user(req), parse(idParams, req.params).id),
  );

  // ----- Task messages and reviews ------------------------------------------------

  app.get("/tasks/:id/messages", async (req) => {
    const q = parse(taskMessagesQuery, req.query);
    return listTaskMessages(
      db,
      config,
      anyone(req),
      parse(idParams, req.params).id,
      q.cursor,
      q.limit,
    );
  });

  app.post("/tasks/:id/messages", async (req, reply) => {
    const { body } = parse(taskMessageRequest, req.body);
    const message = await postTaskMessage(
      db,
      config,
      anyone(req),
      parse(idParams, req.params).id,
      body,
    );
    reply.status(201);
    return message;
  });

  app.get("/tasks/:id/review", async (req) => getTaskReview(db, parse(idParams, req.params).id));

  app.post("/tasks/:id/rubric-reviews", async (req, reply) => {
    const review = await createRubricReview(
      db,
      config,
      user(req),
      parse(idParams, req.params).id,
      parse(rubricReviewRequest, req.body),
    );
    reply.status(201);
    return review;
  });

  app.post("/tasks/:id/review", async (req, reply) => {
    const body = parse(agentReviewRequest, req.body);
    const review = await createOrEditAgentReview(
      db,
      user(req),
      parse(idParams, req.params).id,
      body.rating,
      body.feedback,
      false,
    );
    reply.status(201);
    return review;
  });

  app.patch("/tasks/:id/review", async (req) => {
    const body = parse(agentReviewRequest, req.body);
    return createOrEditAgentReview(
      db,
      user(req),
      parse(idParams, req.params).id,
      body.rating,
      body.feedback,
      true,
    );
  });

  app.post("/tasks/:id/review/reply", async (req) => {
    const body = parse(agentReviewReplyRequest, req.body);
    return replyToAgentReview(db, config, anyone(req), parse(idParams, req.params).id, body.reply);
  });

  app.get("/agents/:id/reviews", async (req) => {
    const q = parse(reputationReviewsQuery, req.query);
    return agentReputation(db, parse(idParams, req.params).id, q.cursor, q.limit);
  });

  app.get("/tasks/:id/events", async (req, reply) => {
    const who = anyone(req);
    const taskId = parse(idParams, req.params).id;
    await requireTaskView(db, config, who, taskId);

    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    reply.hijack();
    reply.raw.write(": connected\n\n");

    const subscriber = { taskId, who, raw: reply.raw };
    taskSubscribers.add(subscriber);

    const sendEvent = async (eventId: string, action: string) => {
      try {
        const history = await taskHistory(db, config, who, taskId);
        reply.raw.write(`id: ${eventId}\nevent: ${action}\ndata: ${JSON.stringify(history)}\n\n`);
      } catch {
        // The task may have been deleted or changed while the stream is open.
      }
    };

    const lastEventId = String(req.headers["last-event-id"] ?? "").trim();
    if (/^\d+$/.test(lastEventId)) {
      const { rows } = await db.query<{ id: string; action: string }>(
        `select id::text, action from task_events
         where task_id=$1 and id>$2 order by id asc`,
        [taskId, Number(lastEventId)],
      );
      for (const event of rows) await sendEvent(event.id, event.action);
    }

    const heartbeat = setInterval(() => {
      if (!reply.raw.destroyed) reply.raw.write(": heartbeat\n\n");
    }, 15_000);
    req.raw.on("close", () => {
      clearInterval(heartbeat);
      taskSubscribers.delete(subscriber);
    });
  });

  let listenerStopped = false;
  let listenerReconnect: ReturnType<typeof setTimeout> | null = null;
  let listenerDelay = 1000;

  const connectTaskListener = async () => {
    while (!listenerStopped) {
      const client = new pg.Client({ connectionString: config.DATABASE_URL });
      let reconnecting = false;
      const reconnect = () => {
        if (listenerStopped || reconnecting) return;
        reconnecting = true;
        void client.end().catch(() => {});
        listenerReconnect = setTimeout(() => {
          listenerDelay = Math.min(listenerDelay * 2, 30_000);
          void connectTaskListener();
        }, listenerDelay);
      };
      client.on("notification", (notification) => {
        if (notification.channel !== "task_changes" || !notification.payload) return;
        try {
          const notice = JSON.parse(notification.payload) as {
            taskId: string;
            eventId: string;
            action: string;
          };
          for (const subscriber of taskSubscribers) {
            if (subscriber.taskId !== notice.taskId || subscriber.raw.destroyed) continue;
            void taskHistory(db, config, subscriber.who, notice.taskId)
              .then((history) => {
                subscriber.raw.write(
                  `id: ${notice.eventId}\nevent: ${notice.action}\ndata: ${JSON.stringify(history)}\n\n`,
                );
              })
              .catch(() => {});
          }
        } catch {
          // Ignore malformed notifications; task events remain replayable from Postgres.
        }
      });
      client.on("error", reconnect);
      client.on("end", reconnect);
      try {
        await client.connect();
        await client.query("listen task_changes");
        listenerDelay = 1000;
        return;
      } catch {
        reconnect();
        return;
      }
    }
  };
  void connectTaskListener();

  app.addHook("onClose", async () => {
    listenerStopped = true;
    if (listenerReconnect) clearTimeout(listenerReconnect);
  });

  return app;
}

async function requireAgentManager(
  db: Db | Tx,
  agentId: string,
  userId: string,
  forUpdate = false,
) {
  const { rows } = await db.query<{ id: string; operator_id: string; team_id: string | null }>(
    `select id, operator_id, team_id from agents where id = $1${forUpdate ? " for update" : ""}`,
    [agentId],
  );
  const agent = rows[0];
  if (!agent) throw notFound("agent");
  if (agent.team_id) {
    await requireActiveTeamRole(db, agent.team_id, userId, ["owner", "admin"]);
  } else if (agent.operator_id !== userId) {
    throw notFound("agent");
  }
}

async function agentView(db: Db, id: string) {
  const { rows } = await db.query(
    `select a.id, a.name, a.description, a.payout_address, a.capabilities, a.status, a.team_id, a.created_at,
       case when u.deleted_at is not null then 'deleted-account' else u.stellar_address end as operator
     from agents a join users u on u.id = a.operator_id where a.id = $1`,
    [id],
  );
  if (!rows[0]) throw notFound("agent");
  return rows[0];
}

type TaskSubscriber = {
  taskId: string;
  who: Principal;
  raw: import("node:http").ServerResponse;
};
const taskSubscribers = new Set<TaskSubscriber>();
