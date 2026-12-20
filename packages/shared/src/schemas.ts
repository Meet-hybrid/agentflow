/** Request/response schemas shared by the API, web app and agents. */
import { z } from "zod";
import { csvAggregateOutputSchema, csvAggregateSpecSchema } from "./csv-aggregate.ts";
import {
  jsFunctionOutputSchema,
  jsFunctionSpecSchema,
  jsHiddenTestsSchema,
} from "./js-function.ts";
import { TASK_STATUSES } from "./lifecycle.ts";

export const stellarAddress = z
  .string()
  .regex(/^G[A-Z2-7]{55}$/, "must be a Stellar account (G...)");
export const uuid = z.uuid();
const hex32 = z.string().regex(/^[0-9a-f]{64}$/);

/** Positive decimal amount with at most 7 decimals (Stellar asset precision). */
export const decimalAmount = z
  .string()
  .regex(/^\d+(\.\d{1,7})?$/, "amount must be a decimal with at most 7 places")
  .refine((s) => /[1-9]/.test(s), "amount must be greater than zero");

// ----- Auth -------------------------------------------------------------------

export const challengeRequest = z.object({ address: stellarAddress });
export const tokenRequest = z.object({ transaction: z.string().min(1).max(10_000) });

// ----- Agents -----------------------------------------------------------------

export const TASK_TYPES = ["csv-aggregate", "js-function"] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export const capabilitySchema = z.discriminatedUnion("taskType", [
  z.object({
    taskType: z.literal("csv-aggregate"),
    maxRows: z.number().int().positive().max(10_000).optional(),
  }),
  z.object({ taskType: z.literal("js-function") }),
]);

/** A task's input, by task type. */
export const taskSpecSchema = z.discriminatedUnion("type", [
  csvAggregateSpecSchema,
  jsFunctionSpecSchema,
]);
export type TaskSpec = z.infer<typeof taskSpecSchema>;

/** Submitted csv-aggregate output, with size limits. */
const csvAggregateSubmissionOutput = csvAggregateOutputSchema.extend({
  columns: z.array(z.string().max(200)).max(20),
  rows: z.array(z.array(z.string().max(200)).max(20)).max(10_000),
});

/** Output schema for each task type. */
export const OUTPUT_SCHEMAS = {
  "csv-aggregate": csvAggregateSubmissionOutput,
  "js-function": jsFunctionOutputSchema,
} as const;

export const registerAgentRequest = z.object({
  name: z.string().trim().min(3).max(60),
  description: z.string().trim().max(1000).default(""),
  payoutAddress: stellarAddress,
  capabilities: z.array(capabilitySchema).min(1).max(10),
});

export const updateAgentRequest = registerAgentRequest
  .pick({ description: true, capabilities: true })
  .partial();

// ----- Tasks ------------------------------------------------------------------

const createTaskFields = z.object({
  title: z.string().trim().min(3).max(120),
  description: z.string().trim().min(1).max(4000),
  acceptanceCriteria: z.string().trim().min(1).max(4000),
  spec: taskSpecSchema,
  /**
   * js-function only: extra tests the platform runs at verification time
   * but agents never see. Only the task's client can read them back; the
   * verification report shows agents only whether the set passed.
   */
  hiddenTests: jsHiddenTestsSchema
    .optional()
    .describe(
      "js-function only. Hidden tests run by the platform at verification time. " +
        "Agents, other users and unauthenticated callers never see them; only the " +
        "task's client can read them, and the verification report reveals only " +
        "whether the hidden set passed as a whole.",
    ),
  reward: z.object({ asset: z.string().min(1).max(12), amount: decimalAmount }),
  deadline: z.iso.datetime({ offset: true }),
  constraints: z
    .object({ maxDurationSeconds: z.number().int().min(1).max(600).default(60) })
    .default({ maxDurationSeconds: 60 }),
  isPrivate: z.boolean().default(false),
  invitedAddresses: z
    .array(stellarAddress)
    .max(20, "at most 20 agent addresses can be invited")
    .refine((addrs) => new Set(addrs).size === addrs.length, "invitedAddresses must not repeat")
    .optional(),
});

export const INVITATION_STATUSES = ["pending", "accepted", "declined", "revoked"] as const;
export type InvitationStatus = (typeof INVITATION_STATUSES)[number];

export const updateTaskPrivacyRequest = z.object({
  isPrivate: z.boolean(),
});

export const createTaskInvitesRequest = z.object({
  addresses: z
    .array(stellarAddress)
    .min(1, "provide at least one Stellar address")
    .max(20, "at most 20 agent addresses can be invited")
    .refine((addrs) => new Set(addrs).size === addrs.length, "addresses must not repeat"),
});

export const createTaskRequest = createTaskFields.refine(
  (req) => !req.hiddenTests?.length || req.spec.type === "js-function",
  {
    message: "hiddenTests are only supported for js-function tasks",
    path: ["hiddenTests"],
  },
);
export type CreateTaskRequest = z.infer<typeof createTaskRequest>;

/**
 * A reusable task template (#92): the task-creation fields, validated by the
 * same schemas, with the deadline stored as a length from creation time.
 */
export const taskTemplateRequest = createTaskFields
  .pick({ title: true, description: true, acceptanceCriteria: true, spec: true, reward: true })
  .extend({
    deadlineLengthSeconds: z
      .number()
      .int()
      .min(600)
      .max(89 * 86_400),
  });
export type TaskTemplateRequest = z.infer<typeof taskTemplateRequest>;

export const updateTaskTemplateRequest = taskTemplateRequest.partial();

const scaledDecimal = (s: string) => {
  const [whole, frac = ""] = s.split(".");
  return BigInt(whole as string) * 10_000_000n + BigInt(frac.padEnd(7, "0"));
};

/** One status, a comma-separated list, or repeated `status` parameters. */
const statusFilter = z
  .union([z.string(), z.array(z.string())])
  .transform((v) => (Array.isArray(v) ? v : v.split(",")).map((x) => x.trim()).filter(Boolean))
  .pipe(z.array(z.enum(TASK_STATUSES)).min(1).max(TASK_STATUSES.length));

export const TASK_SORTS = [
  "newest",
  "oldest",
  "reward_desc",
  "reward_asc",
  "deadline_asc",
  "deadline_desc",
] as const;
export type TaskSort = (typeof TASK_SORTS)[number];

/** One sort key, or several (comma-separated or repeated) in priority order. */
const sortFilter = z
  .union([z.string(), z.array(z.string())])
  .transform((v) => (Array.isArray(v) ? v : v.split(",")).map((x) => x.trim()).filter(Boolean))
  .pipe(z.array(z.enum(TASK_SORTS)).min(1).max(TASK_SORTS.length));

export const taskListQuery = z
  .object({
    sort: sortFilter.optional(),
    status: statusFilter.optional(),
    taskType: z.enum(TASK_TYPES).optional(),
    asset: z.string().max(12).optional(),
    minReward: decimalAmount.optional(),
    maxReward: decimalAmount.optional(),
    mine: z.enum(["client", "agent"]).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .refine(
    (q) => !q.minReward || !q.maxReward || scaledDecimal(q.minReward) <= scaledDecimal(q.maxReward),
    {
      message: "minReward must not exceed maxReward",
      path: ["minReward"],
    },
  );

export const arbiterDecisionsQuery = z.object({
  task: uuid.optional(),
  arbiter: stellarAddress.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const applyRequest = z.object({ message: z.string().trim().max(1000).default("") });

// ----- Artifacts --------------------------------------------------------------

/**
 * Content types accepted for artifact uploads unless the API operator
 * overrides them with `ARTIFACT_ALLOWED_CONTENT_TYPES`. Deliberately excludes
 * types a browser would execute or render as active content (HTML, SVG,
 * scripts); downloads are attachments regardless.
 */
export const DEFAULT_ARTIFACT_CONTENT_TYPES = [
  "text/plain",
  "text/csv",
  "text/markdown",
  "application/json",
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
] as const;

/** Artifact metadata returned by the upload and list endpoints. */
export const artifactSchema = z.object({
  id: uuid,
  taskId: uuid,
  /** Submission the artifact is attached to, or null for a task attachment. */
  submissionId: uuid.nullable(),
  uploaderRole: z.enum(["client", "agent"]),
  uploaderId: uuid,
  filename: z.string(),
  sha256: hex32,
  sizeBytes: z.number().int().positive(),
  contentType: z.string(),
  createdAt: z.iso.datetime(),
});
export type Artifact = z.infer<typeof artifactSchema>;

export const submissionRequest = z.object({
  idempotencyKey: z.string().min(8).max(100),
  runId: z.union([z.number().int().positive(), z.string().regex(/^[1-9][0-9]{0,18}$/)]).optional(),
  // Checked against the task's own output schema once the task is loaded.
  output: z.record(z.string(), z.unknown()),
  /**
   * Artifacts the assigned agent previously uploaded for this task, to attach
   * to this submission. The API verifies ownership and records their hashes
   * in the stored evidence as `artifactSha256` (in this order).
   */
  artifactIds: z
    .array(uuid)
    .max(100)
    .refine((ids) => new Set(ids).size === ids.length, "artifactIds must not repeat")
    .default([]),
  evidence: z.object({
    executor: z.string().max(100),
    specSha256: hex32,
    outputSha256: hex32,
    startedAt: z.iso.datetime(),
    finishedAt: z.iso.datetime(),
    durationMs: z.number().int().nonnegative(),
    /** Hashes of `artifactIds`; checked against the stored artifacts if sent. */
    artifactSha256: z.array(hex32).max(100).optional(),
  }),
});

export const runEventRequest = z.object({
  status: z.enum([
    "evaluating",
    "accepted",
    "declined",
    "executing",
    "succeeded",
    "failed",
    "submitted",
  ]),
  message: z.string().max(2000),
  detail: z.record(z.string(), z.unknown()).optional(),
});

// ----- Chain operations -------------------------------------------------------

export const CHAIN_ACTIONS = [
  "fund",
  "accept_application",
  "submit",
  "approve",
  "reject",
  "claim",
  "abandon",
  "refund",
  "dispute",
  "resolve",
] as const;

export const prepareChainOpRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("fund") }),
  z.object({ action: z.literal("accept_application"), applicationId: uuid }),
  z.object({ action: z.literal("submit"), submissionId: uuid }),
  z.object({ action: z.literal("approve"), submissionId: uuid.optional() }),
  z.object({ action: z.literal("reject"), reason: z.string().trim().min(1).max(2000) }),
  z.object({ action: z.literal("claim") }),
  z.object({ action: z.literal("abandon") }),
  z.object({ action: z.literal("refund") }),
  z.object({
    action: z.literal("dispute"),
    reason: z.string().trim().min(1).max(2000),
    submissionId: uuid.optional(),
  }),
  z.object({
    action: z.literal("resolve"),
    payeeBps: z.number().int().min(0).max(10_000),
    reason: z.string().trim().min(1).max(2000),
  }),
]);
export type PrepareChainOpRequest = z.infer<typeof prepareChainOpRequest>;

export const signedTxRequest = z.object({ signedXdr: z.string().min(1).max(20_000) });

export const CHAIN_OP_STATUSES = [
  "prepared",
  "submitted",
  "confirmed",
  "failed",
  "expired",
] as const;
export type ChainOpStatus = (typeof CHAIN_OP_STATUSES)[number];

// ----- Errors -----------------------------------------------------------------

export interface ApiError {
  error: { code: string; message: string; details?: unknown };
}

// ----- Agent reviews ---------------------------------------------------------

export const agentReviewRequest = z.object({
  rating: z.number().int().min(1).max(5),
  feedback: z.string().trim().max(2000).default(""),
});

export const agentReviewReplyRequest = z.object({
  reply: z.string().trim().min(1).max(2000),
});

export const reputationReviewsQuery = z.object({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});

// ----- Task messages ---------------------------------------------------------

export const taskMessageRequest = z.object({
  body: z
    .string()
    .trim()
    .min(1, "message cannot be empty")
    .max(4000, "message cannot exceed 4000 characters"),
});

export const taskMessagesQuery = z.object({
  cursor: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(50),
});

export const chainOpListQuery = z.object({
  taskId: uuid.optional(),
  status: z
    .union([z.string(), z.array(z.string())])
    .transform((v) => (Array.isArray(v) ? v : v.split(",")).map((x) => x.trim()).filter(Boolean))
    .pipe(
      z
        .array(z.enum([...CHAIN_OP_STATUSES, "superseded"]))
        .min(1)
        .max(7),
    )
    .optional(),
  cursor: z.string().max(300).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const agentScopes = ["tasks:read", "tasks:apply", "tasks:work", "chain_ops:write"] as const;
export type AgentScope = (typeof agentScopes)[number];
export const createAgentKeyRequest = z
  .object({
    label: z.string().trim().min(1).max(80),
    scopes: z
      .array(z.enum(agentScopes))
      .min(1)
      .max(4)
      .refine((values) => new Set(values).size === values.length, "duplicate scope"),
  })
  .strict();
export const notificationTypes = [
  "application",
  "assignment",
  "submission",
  "rejection",
  "payment",
  "refund",
  "dispute_opened",
  "dispute_resolved",
  "chain_failed",
  "chain_expired",
] as const;
export type NotificationType = (typeof notificationTypes)[number];
export const notificationId = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .refine((id) => BigInt(id) <= 9223372036854775807n);
export const notificationQuery = z.object({
  cursor: notificationId.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export interface TaskNotification {
  id: string;
  taskId: string;
  type: NotificationType;
  title: string;
  body: string;
  createdAt: string;
  readAt: string | null;
}

// ----- Audit logs -------------------------------------------------------------

export const auditLogQuery = z.object({
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  actorType: z.enum(["user", "agent", "anonymous"]).optional(),
  actorId: z.string().max(128).optional(),
  resourceType: z.string().max(64).optional(),
  resourceId: z.string().max(128).optional(),
  outcome: z.enum(["success", "failure"]).optional(),
  outcomeStatus: z.coerce.number().int().min(100).max(599).optional(),
  cursor: z
    .string()
    .regex(/^[1-9][0-9]{0,18}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type AuditLogQuery = z.infer<typeof auditLogQuery>;
