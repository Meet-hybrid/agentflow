/** Request/response schemas shared by the API, web app and agents. */
import { z } from "zod";
import {
  CSV_AGGREGATE,
  csvAggregateOutputSchema,
  csvAggregateSpecSchema,
  MAX_CSV_BYTES,
} from "./csv-aggregate.ts";
import { canonicalJson } from "./digest.ts";
import {
  JS_FUNCTION,
  jsFunctionOutputSchema,
  jsFunctionSpecSchema,
  jsHiddenTestsSchema,
  jsTestCaseSchema,
  MAX_JS_SPEC_BYTES,
  MAX_JS_TESTS,
} from "./js-function.ts";
import {
  jsonSchemaValidateOutputSchema,
  jsonSchemaValidateSpecSchema,
} from "./json-schema-validate.ts";
import { TASK_STATUSES } from "./lifecycle.ts";
import { pythonOutputSchema, pythonSpecSchema } from "./python.ts";
import {
  REGEX_EXTRACT,
  regexExtractOutputSchema,
  regexExtractSpecSchema,
} from "./regex-extract.ts";
import { rubricReviewOutputSchema, rubricReviewSpecSchema } from "./rubric-review.ts";
import { MAX_TEMPLATE_VARIABLES, taskTemplateVariableNames } from "./task-templates.ts";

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

export const capAmount = z
  .string()
  .regex(/^(?:0|[1-9]\d*)(?:\.\d{1,7})?$/, "amount must be a decimal with at most 7 places")
  .refine(
    (value) => (value.split(".")[0] ?? "").length <= 32,
    "amount exceeds the supported range",
  );

export const spendingCapPeriod = z.enum(["daily", "weekly", "total"]);
export const spendingCapRequest = z.object({
  asset: z.string().min(1).max(12),
  period: spendingCapPeriod,
  amount: capAmount,
});

// ----- Auth -------------------------------------------------------------------

export const challengeRequest = z.object({ address: stellarAddress });
export const tokenRequest = z.object({ transaction: z.string().min(1).max(10_000) });

// ----- Agents -----------------------------------------------------------------

export const TASK_TYPES = [
  "csv-aggregate",
  "js-function",
  "regex-extract",
  "json-schema-validate",
  "python",
  "rubric-review",
] as const;
export type TaskType = (typeof TASK_TYPES)[number];

/** Suggested marketplace categories; task creators may also use their own. */
export const TASK_CATEGORIES = [
  "general",
  "data",
  "coding",
  "research",
  "writing",
  "design",
  "automation",
  "other",
] as const;
export const DEFAULT_TASK_CATEGORY = "general";
export const taskCategorySchema = z.string().trim().min(1).max(50);

export const capabilitySchema = z.discriminatedUnion("taskType", [
  z.object({
    taskType: z.literal("csv-aggregate"),
    maxRows: z.number().int().positive().max(10_000).optional(),
  }),
  z.object({ taskType: z.literal("js-function") }),
  z.object({ taskType: z.literal("regex-extract") }),
  z.object({ taskType: z.literal("json-schema-validate") }),
  z.object({ taskType: z.literal("python") }),
  z.object({ taskType: z.literal("rubric-review") }),
]);

/** A task's input, by task type. */
export const taskSpecSchema = z.discriminatedUnion("type", [
  csvAggregateSpecSchema,
  jsFunctionSpecSchema,
  regexExtractSpecSchema,
  jsonSchemaValidateSpecSchema,
  pythonSpecSchema,
  rubricReviewSpecSchema,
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
  "regex-extract": regexExtractOutputSchema,
  "json-schema-validate": jsonSchemaValidateOutputSchema,
  python: pythonOutputSchema,
  "rubric-review": rubricReviewOutputSchema,
} as const;

export const registerAgentRequest = z.object({
  name: z.string().trim().min(3).max(60),
  description: z.string().trim().max(1000).default(""),
  payoutAddress: stellarAddress,
  capabilities: z.array(capabilitySchema).min(1).max(10),
  teamId: uuid.optional(),
});

export const updateAgentRequest = registerAgentRequest
  .pick({ description: true, capabilities: true })
  .partial();

// ----- Tasks ------------------------------------------------------------------

const createTaskFields = z.object({
  title: z.string().trim().min(3).max(120),
  description: z.string().trim().min(1).max(4000),
  acceptanceCriteria: z.string().trim().min(1).max(4000),
  category: taskCategorySchema.optional(),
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
  teamId: uuid.optional(),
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

export const createTaskRequest = createTaskFields
  .extend({ category: taskCategorySchema.default(DEFAULT_TASK_CATEGORY) })
  .refine((req) => !req.hiddenTests?.length || req.spec.type === "js-function", {
    message: "hiddenTests are only supported for js-function tasks",
    path: ["hiddenTests"],
  });
export type CreateTaskRequest = z.infer<typeof createTaskRequest>;

export const taskBasicsSchema = createTaskFields.pick({
  title: true,
  description: true,
  acceptanceCriteria: true,
  category: true,
});
export const taskRewardDeadlineSchema = createTaskFields.pick({ reward: true, deadline: true });
/** Visibility, invitations and team have their own routes. */
export const updateTaskRequest = createTaskFields
  .omit({ constraints: true, isPrivate: true, invitedAddresses: true, teamId: true })
  .partial()
  .extend({
    // Without the creation default, which would reset the limit on unrelated edits.
    constraints: z.object({ maxDurationSeconds: z.number().int().min(1).max(600) }).optional(),
    updatedAt: z.iso.datetime({ offset: true }),
  })
  .refine(
    (request) => Object.keys(request).some((key) => key !== "updatedAt"),
    "at least one task field must be updated",
  );
export type UpdateTaskRequest = z.infer<typeof updateTaskRequest>;

const templateColumnName = z.string().min(1).max(64);
const templateSpecSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal(CSV_AGGREGATE),
    version: z.literal(1),
    csv: z
      .string()
      .min(1)
      .refine((s) => new TextEncoder().encode(s).length <= MAX_CSV_BYTES, {
        message: `CSV must be at most ${MAX_CSV_BYTES} bytes`,
      }),
    groupBy: templateColumnName,
    metrics: z
      .array(
        z.object({
          column: templateColumnName,
          op: z.enum(["count", "sum", "avg", "min", "max"]),
        }),
      )
      .min(1)
      .max(10),
    decimals: z.number().int().min(0).max(8),
  }),
  z
    .object({
      type: z.literal(JS_FUNCTION),
      version: z.literal(1),
      functionName: z.string().min(1).max(64),
      prompt: z.string().min(1).max(8000),
      tests: z.array(jsTestCaseSchema).min(1).max(MAX_JS_TESTS),
    })
    .refine((spec) => new TextEncoder().encode(canonicalJson(spec)).length <= MAX_JS_SPEC_BYTES, {
      message: `specification must be at most ${MAX_JS_SPEC_BYTES / 1024} KiB`,
    }),
  z.object({
    type: z.literal(REGEX_EXTRACT),
    version: z.literal(1),
    text: z.string().min(1),
    pattern: z.string().min(1),
    flags: z.string().optional().default(""),
  }),
]);

const templateRewardAmount = z
  .string()
  .min(1)
  .max(128)
  .superRefine((amount, ctx) => {
    try {
      if (taskTemplateVariableNames(amount).length === 0) {
        const result = decimalAmount.safeParse(amount);
        if (!result.success) {
          ctx.addIssue({
            code: "custom",
            message: result.error.issues[0]?.message ?? "invalid amount",
          });
        }
      }
    } catch (error) {
      ctx.addIssue({ code: "custom", message: (error as Error).message });
    }
  });

const taskTemplateFields = z.object({
  title: z.string().trim().min(3).max(120),
  description: z.string().trim().min(1).max(4000),
  acceptanceCriteria: z.string().trim().min(1).max(4000),
  category: taskCategorySchema.optional(),
  spec: templateSpecSchema,
  reward: z.object({ asset: z.string().min(1).max(12), amount: templateRewardAmount }),
  deadlineLengthSeconds: z
    .number()
    .int()
    .min(600)
    .max(89 * 86_400),
});

function validateTemplateVariables(value: unknown, ctx: z.RefinementCtx) {
  try {
    taskTemplateVariableNames(value);
  } catch (error) {
    ctx.addIssue({ code: "custom", message: (error as Error).message });
  }
}

/**
 * A reusable task template. Placeholders are stored in string fields and
 * resolved before the result is validated as a task-creation request.
 */
export const taskTemplateRequest = taskTemplateFields
  .extend({ category: taskCategorySchema.default(DEFAULT_TASK_CATEGORY) })
  .superRefine(validateTemplateVariables);
export type TaskTemplateRequest = z.infer<typeof taskTemplateRequest>;

export const updateTaskTemplateRequest = taskTemplateFields
  .partial()
  .superRefine(validateTemplateVariables);

export const instantiateTaskTemplateRequest = z
  .object({
    variables: z
      .record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), z.string().max(256 * 1024))
      .default({}),
  })
  .superRefine((request, ctx) => {
    const entries = Object.entries(request.variables);
    if (entries.length > MAX_TEMPLATE_VARIABLES) {
      ctx.addIssue({
        code: "custom",
        path: ["variables"],
        message: `at most ${MAX_TEMPLATE_VARIABLES} variables may be supplied`,
      });
    }
    if (
      entries.reduce((bytes, [name, value]) => bytes + name.length + value.length, 0) >
      512 * 1024
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["variables"],
        message: "template variable values are too large",
      });
    }
  });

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

/** One category, a comma-separated list, or repeated `category` parameters. */
const categoryFilter = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform((v) => {
    const raw = v === undefined ? [] : Array.isArray(v) ? v : [v];
    return raw
      .flatMap((s) => s.split(","))
      .map((s) => s.trim())
      .filter(Boolean);
  })
  .pipe(z.array(taskCategorySchema).max(20))
  .transform((v) => (v.length ? v : undefined));

export const taskListQuery = z
  .object({
    q: z
      .string()
      .max(200)
      .transform((value) => value.trim() || undefined)
      .optional(),
    offset: z.coerce.number().int().min(0).max(10_000).default(0),
    sort: sortFilter.optional(),
    status: statusFilter.optional(),
    taskType: z.enum(TASK_TYPES).optional(),
    category: categoryFilter,
    asset: z.string().max(12).optional(),
    minReward: decimalAmount.optional(),
    maxReward: decimalAmount.optional(),
    mine: z.enum(["client", "agent"]).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    /** Asks for `{items, nextCursor}`; empty for the first page. */
    cursor: z.string().max(2000).optional(),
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

const historyCursor = z.string().min(1).max(2000).optional();
export const historyQuery = z.object({
  /** Page size of every sub-list; without it (or a cursor) the lists are complete. */
  limit: z.coerce.number().int().min(1).max(100).optional(),
  eventsCursor: historyCursor,
  chainOpsCursor: historyCursor,
  submissionsCursor: historyCursor,
  reviewsCursor: historyCursor,
  rubricReviewsCursor: historyCursor,
  disputesCursor: historyCursor,
  agentRunsCursor: historyCursor,
});
export type HistoryQuery = z.infer<typeof historyQuery>;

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
  "extend_deadline",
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
  z.object({ action: z.literal("extend_deadline"), newDeadline: z.string().datetime() }),
]);
export type PrepareChainOpRequest = z.infer<typeof prepareChainOpRequest>;

export const signedTxRequest = z.object({
  signedXdr: z.string().min(1).max(20_000),
  sponsor: z.boolean().optional(),
});

export const CHAIN_OP_STATUSES = [
  "prepared",
  "submitted",
  "confirmed",
  "failed",
  "expired",
] as const;
export type ChainOpStatus = (typeof CHAIN_OP_STATUSES)[number];

// ----- Admin metrics ----------------------------------------------------------

/** Platform health metrics returned by GET /admin/metrics (#169). */
export const platformMetricsSchema = z.object({
  generatedAt: z.iso.datetime(),
  tasks: z.object({
    total: z.number().int().nonnegative(),
    byStatus: z.record(z.enum(TASK_STATUSES), z.number().int().nonnegative()),
    byType: z.record(z.enum(TASK_TYPES), z.number().int().nonnegative()),
    active: z.number().int().nonnegative(),
    completionRate: z.number().min(0).max(1),
    disputeRate: z.number().min(0).max(1),
  }),
  agents: z.object({
    total: z.number().int().nonnegative(),
    active: z.number().int().nonnegative(),
    suspended: z.number().int().nonnegative(),
    assignedTasks: z.number().int().nonnegative(),
    completedTasks: z.number().int().nonnegative(),
    completionRate: z.number().min(0).max(1),
  }),
  worker: z.object({
    chainOps: z.object({
      total: z.number().int().nonnegative(),
      prepared: z.number().int().nonnegative(),
      submitted: z.number().int().nonnegative(),
      confirmed: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
      expired: z.number().int().nonnegative(),
      superseded: z.number().int().nonnegative(),
    }),
    staleSubmittedOps: z.number().int().nonnegative(),
    confirmationRate: z.number().min(0).max(1),
    lastIterationAt: z.iso.datetime().nullable(),
    indexer: z.object({
      cursor: z.string().nullable(),
      ledger: z.number().int().nullable(),
      updatedAt: z.iso.datetime().nullable(),
    }),
    healthy: z.boolean(),
  }),
});
export type PlatformMetrics = z.infer<typeof platformMetricsSchema>;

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
  "created",
  "funded",
  "deadline_extended",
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
export const notificationPreferenceRequest = z
  .object({
    type: z.enum(notificationTypes),
    inApp: z.boolean().optional(),
    email: z.boolean().optional(),
  })
  .strict()
  .refine((p) => p.inApp !== undefined || p.email !== undefined, "set inApp, email or both");
export const notificationEmailRequest = z
  .object({ address: z.string().trim().max(254).pipe(z.email()) })
  .strict();
export const notificationEmailVerifyRequest = z
  .object({ code: z.string().trim().min(1).max(32) })
  .strict();
export const deadLetterQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export interface NotificationPreference {
  type: NotificationType;
  inApp: boolean;
  email: boolean;
}
export interface NotificationPreferences {
  preferences: NotificationPreference[];
  /** False when this deployment has no email provider configured. */
  emailAvailable: boolean;
  email: { address: string; verified: boolean } | null;
}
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

// ----- Dispute evidence cases (#135) -----------------------------------------

function isPrivateIpv4(octets: number[]): boolean {
  const [a = 0, b = 0] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function parseIpv4(host: string): number[] | null {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return null;
  const parts = host.split(".").map(Number);
  return parts.every((n) => n >= 0 && n <= 255) ? parts : null;
}

function isPrivateIpv6(raw: string): boolean {
  const addr = raw.toLowerCase();
  if (addr === "::" || addr === "::1") return true;
  // IPv4-mapped IPv6 (dotted or hex form normalized by URL parser)
  if (addr.startsWith("::ffff:")) {
    const tail = addr.slice(7);
    const v4 = parseIpv4(tail);
    if (v4) return isPrivateIpv4(v4);
    const hexPair = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexPair) {
      const hi = Number.parseInt(hexPair[1] as string, 16);
      const lo = Number.parseInt(hexPair[2] as string, 16);
      return isPrivateIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
    }
    return true;
  }
  const first = addr.split(":")[0] ?? "";
  if (!first) return false;
  const val = Number.parseInt(first, 16);
  if (Number.isNaN(val)) return true;
  if ((val & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((val & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((val & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/**
 * Validates that a dispute evidence URL uses `https:` without credentials and
 * does not target localhost, single-label internal names, or private/reserved
 * IP ranges.
 */
export function isSafeEvidenceUrl(raw: string): boolean {
  if (raw.length > 2048) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  let host = parsed.hostname.toLowerCase();
  if (!host) return false;
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (host.startsWith("[") && host.endsWith("]")) {
    return !isPrivateIpv6(host.slice(1, -1));
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host === "ip6-localhost" ||
    host === "ip6-loopback"
  ) {
    return false;
  }
  // Reject integer or hex IP obfuscations and single-label internal hostnames.
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return false;
  const v4 = parseIpv4(host);
  if (v4) return !isPrivateIpv4(v4);
  if (!host.includes(".")) return false;
  return true;
}

export const DISPUTE_STATEMENT_MIN = 1;
export const DISPUTE_STATEMENT_MAX = 5000;
export const DISPUTE_MAX_LINKS = 5;

export const disputeEvidenceLinkSchema = z.object({
  url: z
    .string()
    .trim()
    .min(1, "URL is required")
    .max(2048, "URL cannot exceed 2048 characters")
    .refine(isSafeEvidenceUrl, "URL must use https and cannot point to a local or private host"),
  label: z
    .string()
    .trim()
    .min(1, "label is required")
    .max(120, "label cannot exceed 120 characters"),
  sha256: hex32.optional(),
});
export type DisputeEvidenceLink = z.infer<typeof disputeEvidenceLinkSchema>;

export const disputeCaseSubmissionSchema = z.object({
  statement: z
    .string()
    .trim()
    .min(DISPUTE_STATEMENT_MIN, "statement must be between 1 and 5000 characters")
    .max(DISPUTE_STATEMENT_MAX, "statement must be between 1 and 5000 characters"),
  links: z
    .array(disputeEvidenceLinkSchema)
    .max(DISPUTE_MAX_LINKS, `at most ${DISPUTE_MAX_LINKS} evidence links are allowed`)
    .default([]),
});
export type DisputeCaseSubmission = z.infer<typeof disputeCaseSubmissionSchema>;

export interface DisputePartyEvidence {
  statement: string | null;
  links: DisputeEvidenceLink[];
  updatedAt: string | null;
}

export interface DisputeCaseView {
  task: {
    id: string;
    title: string;
    status: string;
    taskType: string;
    reward: { asset: string; amount: string };
    deadline: string;
    onchainId: string;
    client: { id: string; address: string };
    assignedAgent: { id: string; name: string | null; payoutAddress: string | null } | null;
  };
  disputedAt: string | null;
  resolvedAt: string | null;
  disputeStatus: "open" | "resolved" | null;
  disputeReason: string | null;
  onchainEvidenceDigest: string | null;
  client: DisputePartyEvidence;
  payee: DisputePartyEvidence;
  myParty: "client" | "payee" | null;
  canEdit: boolean;
  locked: boolean;
}

// ----- Teams (#136) ----------------------------------------------------------

export const TEAM_ROLES = ["owner", "admin", "member"] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];

export const TEAM_MEMBER_STATUSES = ["pending", "active"] as const;
export type TeamMemberStatus = (typeof TEAM_MEMBER_STATUSES)[number];

export const createTeamRequest = z.object({
  name: z.string().trim().min(1, "Team name is required").max(80),
  description: z.string().trim().max(500).default(""),
});
export type CreateTeamRequest = z.infer<typeof createTeamRequest>;

export const updateTeamRequest = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().trim().max(500).optional(),
  })
  .refine((v) => v.name !== undefined || v.description !== undefined, {
    message: "at least one field (name or description) must be provided",
  });
export type UpdateTeamRequest = z.infer<typeof updateTeamRequest>;

export const addTeamMemberRequest = z.object({
  address: stellarAddress,
  role: z.enum(TEAM_ROLES).default("member"),
});
export type AddTeamMemberRequest = z.infer<typeof addTeamMemberRequest>;

export const updateTeamMemberRoleRequest = z.object({
  role: z.enum(TEAM_ROLES),
});
export type UpdateTeamMemberRoleRequest = z.infer<typeof updateTeamMemberRoleRequest>;

export const transferTeamOwnershipRequest = z
  .object({
    userId: uuid.optional(),
    address: stellarAddress.optional(),
  })
  .refine((v) => Boolean(v.userId || v.address), {
    message: "userId or address is required",
  });
export type TransferTeamOwnershipRequest = z.infer<typeof transferTeamOwnershipRequest>;

export interface TeamSummary {
  id: string;
  name: string;
  description: string;
  myRole: TeamRole;
  myStatus: TeamMemberStatus;
  memberCount: number;
  createdAt: string;
  updatedAt: string;
}

export const DELETED_ACCOUNT_MARKER = "deleted-account";

export const accountDeletionConfirmRequest = z.object({
  code: z.string().trim().min(4, "Deletion code is required").max(32),
});
export type AccountDeletionConfirmRequest = z.infer<typeof accountDeletionConfirmRequest>;

export type AccountDeletionBlockerType =
  "active_agent" | "open_task" | "pending_chain_op" | "open_dispute" | "unpaid_reward";

export interface AccountDeletionBlocker {
  type: AccountDeletionBlockerType;
  resourceId: string;
  reason: string;
}

export interface AccountDeletionRequestResult {
  code: string;
  expiresAt: string;
}

export interface AccountDeletionConfirmResult {
  deleted: true;
  anonymizedRecords: boolean;
}

export interface AccountExport {
  exportedAt: string;
  profile: {
    id: string;
    stellarAddress: string;
    createdAt: string;
    deletedAt: string | null;
  };
  agents: Array<{
    id: string;
    name: string;
    description: string;
    payoutAddress: string;
    capabilities: unknown;
    status: string;
    createdAt: string;
    updatedAt: string;
    keys: Array<{
      id: string;
      label: string | null;
      prefix: string;
      scopes: string[];
      createdAt: string;
      lastUsedAt: string | null;
      revokedAt: string | null;
    }>;
  }>;
  tasks: Array<{
    id: string;
    onchainId: string;
    title: string;
    description: string;
    acceptanceCriteria: string;
    taskType: string;
    assetCode: string;
    amount: string;
    status: string;
    deadline: string;
    createdAt: string;
    updatedAt: string;
  }>;
  applications: Array<{
    id: string;
    taskId: string;
    agentId: string;
    message: string;
    status: string;
    createdAt: string;
  }>;
  submissions: Array<{
    id: string;
    taskId: string;
    agentId: string;
    attempt: number;
    digest: string;
    status: string;
    createdAt: string;
  }>;
  templates: Array<{
    id: string;
    title: string;
    description: string;
    acceptanceCriteria: string;
    taskType: string;
    rewardAsset: string;
    rewardAmount: string;
    deadlineLengthSeconds: number;
    createdAt: string;
    updatedAt: string;
  }>;
  reviews: Array<{
    id: string;
    taskId: string;
    rating: number;
    comment: string;
    reply: string | null;
    reviewerId: string;
    agentId: string;
    createdAt: string;
  }>;
  notifications: Array<{
    id: string;
    type: string;
    title: string;
    body: string;
    readAt: string | null;
    createdAt: string;
  }>;
}

export interface TeamMemberView {
  userId: string;
  address: string;
  role: TeamRole;
  status: TeamMemberStatus;
  createdAt: string;
  acceptedAt: string | null;
}

export interface TeamDetail extends TeamSummary {
  members: TeamMemberView[];
}
