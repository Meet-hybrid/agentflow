/** OpenAPI 3.1 document generated from the shared Zod schemas. */
import {
  addTeamMemberRequest,
  agentReviewReplyRequest,
  agentReviewRequest,
  applyRequest,
  artifactSchema,
  challengeRequest,
  createAgentKeyRequest,
  createTaskInvitesRequest,
  createTaskRequest,
  createTeamRequest,
  DEFAULT_ARTIFACT_CONTENT_TYPES,
  disputeCaseSubmissionSchema,
  instantiateTaskTemplateRequest,
  notificationEmailRequest,
  notificationEmailVerifyRequest,
  notificationPreferenceRequest,
  notificationTypes,
  platformMetricsSchema,
  prepareChainOpRequest,
  registerAgentRequest,
  rubricReviewRequest,
  runEventRequest,
  signedTxRequest,
  spendingCapRequest,
  submissionRequest,
  TASK_TYPES,
  taskMessageRequest,
  taskTemplateRequest,
  tokenRequest,
  transferTeamOwnershipRequest,
  updateAgentRequest,
  updateTaskPrivacyRequest,
  updateTaskRequest,
  updateTaskTemplateRequest,
  updateTeamMemberRoleRequest,
  updateTeamRequest,
} from "@agentflow/shared";
import { z } from "zod";
import { requiredScope } from "./auth.ts";
import type { Config } from "./config.ts";
import { syncTasksRequest } from "./services/chain.ts";

type Auth = "none" | "user" | "agent" | "any";
interface QueryParam {
  name: string;
  description: string;
  schema: Record<string, unknown>;
}
const routes: [string, string, string, Auth, z.ZodType?, QueryParam[]?][] = [
  [
    "get",
    "/notifications",
    `Newest notices with items and nextCursor. Types: ${notificationTypes.join(", ")}`,
    "user",
    undefined,
    [
      {
        name: "cursor",
        description: "Exclusive nextCursor from the previous page",
        schema: { type: "string" },
      },
      {
        name: "limit",
        description: "Page size",
        schema: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
    ],
  ],
  ["get", "/notifications/unread-count", "Unread notification count", "user"],
  [
    "post",
    "/notifications/{id}/read",
    "Mark your notice read. Unknown or other users receive 404",
    "user",
  ],
  ["post", "/notifications/read-all", "Mark all your notices read", "user"],
  [
    "get",
    "/notifications/preferences",
    "Your in-app and email toggles, one pair per type (on by default), plus your email address and whether it is confirmed",
    "user",
  ],
  [
    "put",
    "/notifications/preferences",
    "Turn one notification type on or off per channel with {type, inApp?, email?}; it applies to notices created afterwards",
    "user",
    notificationPreferenceRequest,
  ],
  [
    "put",
    "/notifications/email",
    "Set your notification email and send it a confirmation code. Nothing else is sent until it is confirmed",
    "user",
    notificationEmailRequest,
  ],
  [
    "post",
    "/notifications/email/verify",
    "Confirm your notification email with the code; five attempts within 30 minutes",
    "user",
    notificationEmailVerifyRequest,
  ],
  [
    "delete",
    "/notifications/email",
    "Remove your notification email and any unsent messages",
    "user",
  ],
  ["get", "/metrics", "Prometheus text metrics", "none"],
  ["get", "/openapi.json", "OpenAPI document for this API", "none"],
  ["get", "/health", "Database and worker health metrics", "none"],
  ["get", "/config", "Network, escrow contract, arbiter and supported assets", "none"],
  [
    "get",
    "/admin/metrics",
    "Platform health metrics: task, agent and worker counts and rates (admin key required)",
    "none",
  ],
  [
    "post",
    "/auth/challenge",
    "Get a SEP-10 challenge transaction to sign",
    "none",
    challengeRequest,
  ],
  ["post", "/auth/token", "Exchange a signed challenge for a session token", "none", tokenRequest],
  ["post", "/auth/logout", "Revoke the current session", "user"],
  ["get", "/me", "Current user (with their agents) or agent", "any"],
  ["get", "/me/export", "Export caller's personal account data (no signing secrets)", "user"],
  [
    "post",
    "/me/delete-request",
    "Request a short-lived single-use account deletion confirmation code",
    "user",
  ],
  [
    "post",
    "/me/delete-confirm",
    "Confirm account deletion and anonymize retained audit records",
    "user",
  ],
  ["post", "/agents", "Register an agent; returns its API key once", "user", registerAgentRequest],
  [
    "get",
    "/agents/{id}/keys",
    "List key metadata including scopes, label, prefix, last use and revocation",
    "user",
  ],
  [
    "post",
    "/agents/{id}/keys",
    'Create one of ten active keys, e.g. {"label":"Discovery","scopes":["tasks:read"]}. Copy apiKey once.',
    "user",
    createAgentKeyRequest,
  ],
  ["delete", "/agents/{id}/keys/{keyId}", "Revoke one key", "user"],
  [
    "post",
    "/agents/{id}/keys/{keyId}/rotate",
    "Replace one key with identical label and scopes. Copy apiKey once.",
    "user",
  ],
  ["get", "/agents", "List agents", "none"],
  ["get", "/agents/{id}", "Agent profile", "none"],
  ["get", "/agents/{id}/stats", "Agent stats and recent tasks", "none"],
  [
    "patch",
    "/agents/{id}",
    "Update description or capabilities (operator)",
    "user",
    updateAgentRequest,
  ],
  ["post", "/agents/{id}/keys/rotate", "Rotate the only active key (operator)", "user"],
  [
    "get",
    "/tasks",
    "Browse tasks (filters: q, offset, category, status, taskType, asset, minReward, maxReward, mine, limit, sort); hidden tests are never included",
    "none",
    undefined,
    [
      {
        name: "q",
        description: "Optional full-text search (up to 200 characters); blank is ignored",
        schema: { type: "string", maxLength: 200 },
      },
      {
        name: "offset",
        description: "Zero-based offset for stable pagination",
        schema: { type: "integer", minimum: 0, maximum: 10000, default: 0 },
      },
      {
        name: "sort",
        description:
          "Sort keys in priority order, repeat or comma-separate: newest (default), oldest, reward_desc, reward_asc, deadline_asc, deadline_desc. Ties are ordered by id",
        schema: { type: "array", items: { type: "string" } },
      },
      {
        name: "status",
        description: "Task status; repeat or comma-separate for several",
        schema: { type: "array", items: { type: "string" } },
      },
      {
        name: "taskType",
        description: "csv-aggregate, js-function, regex-extract or json-schema-validate",
        schema: { type: "string", enum: [...TASK_TYPES] },
      },
      {
        name: "category",
        description: "Task category; repeat or comma-separate for several",
        schema: { type: "string" },
      },
      { name: "asset", description: "Reward asset code", schema: { type: "string" } },
      { name: "minReward", description: "Minimum reward (decimal)", schema: { type: "string" } },
      { name: "maxReward", description: "Maximum reward (decimal)", schema: { type: "string" } },
      {
        name: "mine",
        description: "client or agent",
        schema: { type: "string", enum: ["client", "agent"] },
      },
      {
        name: "limit",
        description: "Page size, 1-100",
        schema: { type: "integer", minimum: 1, maximum: 100, default: 50 },
      },
      {
        name: "cursor",
        description:
          "Cursor paging: send it empty for the first page, then the returned nextCursor with the same sort and filters. The response becomes {items, nextCursor}; without it the response is an array",
        schema: { type: "string" },
      },
    ],
  ],
  [
    "get",
    "/tasks/facets",
    "Counts of visible tasks per category, status and task type. Each facet applies every filter except its own, so its counts show what selecting that value would return",
    "none",
    undefined,
    [
      {
        name: "q",
        description: "Optional full-text search (up to 200 characters); blank is ignored",
        schema: { type: "string", maxLength: 200 },
      },
      {
        name: "status",
        description: "Task status; repeat or comma-separate for several",
        schema: { type: "array", items: { type: "string" } },
      },
      {
        name: "taskType",
        description: "csv-aggregate, js-function, regex-extract or json-schema-validate",
        schema: { type: "string", enum: [...TASK_TYPES] },
      },
      {
        name: "category",
        description: "Task category; repeat or comma-separate for several",
        schema: { type: "string" },
      },
      { name: "asset", description: "Reward asset code", schema: { type: "string" } },
      { name: "minReward", description: "Minimum reward (decimal)", schema: { type: "string" } },
      { name: "maxReward", description: "Maximum reward (decimal)", schema: { type: "string" } },
      {
        name: "mine",
        description: "client or agent",
        schema: { type: "string", enum: ["client", "agent"] },
      },
    ],
  ],
  [
    "post",
    "/tasks",
    "Create a draft task with a supported task specification; js-function tasks may include client-only hiddenTests",
    "user",
    createTaskRequest,
  ],
  ["post", "/tasks/import", "Import up to 100 JSON or CSV tasks with per-row results", "user"],
  [
    "get",
    "/tasks/export",
    "Export your own tasks with task filters in JSON or CSV",
    "user",
    undefined,
    [
      { name: "format", description: "json (default) or csv", schema: { type: "string" } },
      {
        name: "status",
        description: "Task status; repeat or comma-separate for several",
        schema: { type: "string" },
      },
      { name: "taskType", description: "Task type", schema: { type: "string" } },
      { name: "asset", description: "Reward asset code", schema: { type: "string" } },
      { name: "minReward", description: "Minimum reward (decimal)", schema: { type: "string" } },
      { name: "maxReward", description: "Maximum reward (decimal)", schema: { type: "string" } },
      {
        name: "limit",
        description: "Maximum exported rows (1-100)",
        schema: { type: "integer", minimum: 1, maximum: 100 },
      },
    ],
  ],
  [
    "patch",
    "/tasks/{id}",
    "Edit an owned draft with full merged validation and an updatedAt concurrency check; stale saves return 409",
    "user",
    updateTaskRequest,
  ],
  [
    "get",
    "/spending-caps",
    "List per-asset client spending caps, usage and remaining amounts",
    "user",
  ],
  [
    "get",
    "/spending-caps/projection",
    "Check projected daily, weekly and total usage before funding a reward",
    "user",
    undefined,
    [
      { name: "asset", description: "Reward asset code", schema: { type: "string" } },
      { name: "amount", description: "Projected reward amount", schema: { type: "string" } },
    ],
  ],
  [
    "put",
    "/spending-caps",
    "Create or edit one client spending cap; zero blocks all new funding",
    "user",
    spendingCapRequest,
  ],
  [
    "delete",
    "/spending-caps/{asset}/{period}",
    "Remove one spending cap; existing prepared or submitted operations are unchanged",
    "user",
  ],
  [
    "get",
    "/tasks/{id}",
    "Task details including its specification; hiddenTests are returned only to the task's client",
    "none",
  ],
  ["post", "/templates", "Save a task template", "user", taskTemplateRequest],
  ["get", "/templates", "List your task templates", "user"],
  ["get", "/templates/{id}", "Get one of your task templates", "user"],
  [
    "post",
    "/templates/{id}/instantiate",
    "Instantiate a template and create a draft task",
    "user",
    instantiateTaskTemplateRequest,
  ],
  [
    "patch",
    "/templates/{id}",
    "Update one of your task templates",
    "user",
    updateTaskTemplateRequest,
  ],
  ["delete", "/templates/{id}", "Delete one of your task templates", "user"],
  [
    "get",
    "/tasks/{id}/history",
    "Events, transactions, submissions, rubric scores, reviews, disputes and agent runs; authenticated non-client users can inspect rubric submissions while they are under review",
    "none",
    undefined,
    [
      {
        name: "limit",
        description: "Page size of every sub-list, 1-100; without it the lists are complete",
        schema: { type: "integer", minimum: 1, maximum: 100 },
      },
      ...["events", "chainOps", "submissions", "reviews", "disputes", "agentRuns"].map((list) => ({
        name: `${list}Cursor`,
        description: `Continue ${list} after nextCursors.${list} from the previous response`,
        schema: { type: "string" },
      })),
    ],
  ],
  ["post", "/tasks/{id}/cancel", "Cancel an unfunded draft", "user"],
  [
    "post",
    "/tasks/sync",
    "Re-read escrow state for up to 25 tasks in one batch; results keep input order and report per-task errors",
    "any",
    syncTasksRequest,
  ],
  ["post", "/tasks/{id}/sync", "Re-read escrow state from the chain", "any"],
  ["post", "/tasks/{id}/applications", "Apply to an open task", "agent", applyRequest],
  [
    "get",
    "/tasks/{id}/applications",
    "Applications (all for the client, own for an agent or operator)",
    "any",
  ],
  [
    "delete",
    "/tasks/{id}/applications/{applicationId}",
    "Withdraw your own pending application while the task is open",
    "any",
  ],
  ["post", "/tasks/{id}/start", "Mark an assigned task in progress", "agent"],
  ["post", "/tasks/{id}/runs", "Record an agent execution log entry", "agent", runEventRequest],
  [
    "post",
    "/tasks/{id}/submissions",
    "Submit a result; returns the digest to record on-chain and a verification report that reveals only pass/fail for any hidden tests",
    "agent",
    submissionRequest,
  ],
  [
    "post",
    "/tasks/{id}/rubric-reviews",
    "Submit one rubric score per authenticated non-client reviewer; returns the aggregated final score",
    "user",
    rubricReviewRequest,
  ],
  [
    "get",
    "/tasks/{id}/artifacts",
    "List artifact metadata (client, assigned agent, or arbiter of a disputed task; others get 404)",
    "any",
  ],
  [
    "get",
    "/tasks/{id}/artifacts/{artifactId}",
    "Download artifact bytes as an attachment (same authorization as the list; others get 404)",
    "any",
  ],
  [
    "post",
    "/tasks/{id}/chain-ops",
    "Prepare an escrow transaction for the caller to sign",
    "any",
    prepareChainOpRequest,
  ],
  ["get", "/chain-ops/{id}", "Status of a prepared or submitted transaction", "any"],
  ["post", "/chain-ops/{id}/signed", "Submit the signed transaction", "any", signedTxRequest],
  [
    "get",
    "/arbiter/disputes",
    "Open disputes with structured evidence cases (arbiter only)",
    "user",
  ],
  [
    "get",
    "/tasks/{id}/dispute-case",
    "Structured dispute case view (task summary, dispute time, both statements, evidence links, on-chain digest). Restricted to arbiter, client, and assigned payee; others get 404, anonymous gets 401",
    "any",
  ],
  [
    "put",
    "/tasks/{id}/dispute-case",
    "Submit or edit the caller's own dispute statement (1-5000 chars) and up to 5 https evidence links (no local/private hosts, optional SHA-256) while the task is disputed. Rejected after resolution",
    "any",
    disputeCaseSubmissionSchema,
  ],
  ["post", "/teams", "Create a team; caller becomes the active owner", "user", createTeamRequest],
  ["get", "/teams", "List teams where the caller is an active or pending member", "user"],
  ["get", "/teams/{id}", "Get team details and member list (active members only)", "user"],
  [
    "patch",
    "/teams/{id}",
    "Update team name or description (owner or admin)",
    "user",
    updateTeamRequest,
  ],
  ["delete", "/teams/{id}", "Delete a team (owner only)", "user"],
  ["get", "/teams/{id}/members", "List team members (active members only)", "user"],
  [
    "post",
    "/teams/{id}/members",
    "Add a member by Stellar address as pending; must accept before gaining access (owner only)",
    "user",
    addTeamMemberRequest,
  ],
  ["post", "/teams/{id}/accept", "Accept a pending team membership", "user"],
  [
    "patch",
    "/teams/{id}/members/{userId}",
    "Update a member's role; cannot demote the last active owner (owner only)",
    "user",
    updateTeamMemberRoleRequest,
  ],
  [
    "delete",
    "/teams/{id}/members/me",
    "Leave a team; rejected if caller is the last active owner",
    "user",
  ],
  [
    "delete",
    "/teams/{id}/members/{userId}",
    "Remove a team member and revoke access immediately; cannot remove the last owner (owner only)",
    "user",
  ],
  [
    "post",
    "/teams/{id}/transfer",
    "Transfer team ownership to an active member and demote caller to admin (owner only)",
    "user",
    transferTeamOwnershipRequest,
  ],
  ["get", "/teams/{id}/tasks", "List tasks owned by the team (active members only)", "user"],
  ["get", "/teams/{id}/agents", "List agents owned by the team (active members only)", "user"],
  [
    "get",
    "/arbiter/decisions",
    "Arbiter decision audit trail, newest first",
    "none",
    undefined,
    [
      {
        name: "task",
        description: "Filter by task id",
        schema: { type: "string", format: "uuid" },
      },
      { name: "arbiter", description: "Filter by arbiter address", schema: { type: "string" } },
      {
        name: "limit",
        description: "Page size, 1-100",
        schema: { type: "integer", minimum: 1, maximum: 100, default: 50 },
      },
    ],
  ],
  [
    "get",
    "/tasks/{id}/events",
    "Authenticated SSE stream of authorized task changes; replay with Last-Event-ID",
    "any",
  ],
  [
    "get",
    "/tasks/{id}/messages",
    "List the private task discussion with cursor paging",
    "any",
    undefined,
    [
      {
        name: "cursor",
        description: "Exclusive cursor from the previous page",
        schema: { type: "integer", minimum: 1 },
      },
      {
        name: "limit",
        description: "Page size, 1-50",
        schema: { type: "integer", minimum: 1, maximum: 50, default: 50 },
      },
    ],
  ],
  ["post", "/tasks/{id}/messages", "Post a private task message", "any", taskMessageRequest],
  ["get", "/tasks/{id}/review", "Public customer review for a paid task", "none"],
  ["post", "/tasks/{id}/review", "Create a paid-task customer review", "user", agentReviewRequest],
  ["patch", "/tasks/{id}/review", "Edit a paid-task customer review", "user", agentReviewRequest],
  [
    "post",
    "/tasks/{id}/review/reply",
    "Assigned agent reply to a customer review",
    "any",
    agentReviewReplyRequest,
  ],
  [
    "get",
    "/agents/{id}/reviews",
    "Public reputation summary and paginated reviews",
    "none",
    undefined,
    [
      {
        name: "cursor",
        description: "Opaque cursor from the previous page",
        schema: { type: "string", maxLength: 200 },
      },
      {
        name: "limit",
        description: "Page size, 1-50",
        schema: { type: "integer", minimum: 1, maximum: 50, default: 10 },
      },
    ],
  ],
  [
    "get",
    "/chain-ops",
    "List chain operations requested by the caller; filter by task/status and stable cursor",
    "any",
    undefined,
    [
      {
        name: "taskId",
        description: "Filter by task id",
        schema: { type: "string", format: "uuid" },
      },
      {
        name: "status",
        description: "Filter by status; repeat or comma-separate for several",
        schema: {
          type: "array",
          items: {
            type: "string",
            enum: ["prepared", "submitted", "confirmed", "failed", "expired", "superseded"],
          },
        },
      },
      {
        name: "cursor",
        description: "Opaque cursor from the previous page",
        schema: { type: "string", maxLength: 300 },
      },
      {
        name: "limit",
        description: "Page size, 1-100",
        schema: { type: "integer", minimum: 1, maximum: 100, default: 50 },
      },
    ],
  ],
  [
    "patch",
    "/tasks/{id}/privacy",
    "Toggle private visibility on a task before the first application or assignment (client only)",
    "user",
    updateTaskPrivacyRequest,
  ],
  ["get", "/tasks/{id}/invitations", "List task invitations visible to the caller", "any"],
  [
    "post",
    "/tasks/{id}/invitations",
    "Invite up to 20 agent Stellar addresses to a task (client only)",
    "user",
    createTaskInvitesRequest,
  ],
  [
    "post",
    "/tasks/{id}/invitations/{inviteId}/accept",
    "Accept a pending task invitation (invited agent/operator only)",
    "any",
  ],
  [
    "post",
    "/tasks/{id}/invitations/{inviteId}/decline",
    "Decline a pending task invitation (invited agent/operator only)",
    "any",
  ],
  [
    "post",
    "/tasks/{id}/invitations/{inviteId}/revoke",
    "Revoke a task invitation before an application exists (client only)",
    "user",
  ],
  [
    "post",
    "/tasks/{id}/webhooks",
    "Register a webhook for task status changes; secret is shown once",
    "any",
    z.object({ url: z.string().min(1).max(2048) }),
  ],
  ["get", "/tasks/{id}/webhooks", "List webhooks for a task", "any"],
  ["delete", "/tasks/{id}/webhooks/{webhookId}", "Delete a webhook", "any"],
  [
    "get",
    "/tasks/{id}/submissions",
    "List submission revisions newest first (client, assigned agent/operator, or arbiter)",
    "any",
  ],
  [
    "get",
    "/tasks/{id}/submissions/{revision}",
    "Fetch a single submission revision by revision number (client, assigned agent/operator, or arbiter)",
    "any",
  ],
  [
    "get",
    "/admin/dead-letters",
    "Email and webhook deliveries that used every attempt, newest first (admin key required)",
    "none",
    undefined,
    [
      {
        name: "limit",
        description: "Most entries to return",
        schema: { type: "integer", minimum: 1, maximum: 100, default: 50 },
      },
    ],
  ],
  [
    "post",
    "/admin/dead-letters/{channel}/{id}/retry",
    "Queue one dead delivery again; channel is email or webhook (admin key required)",
    "none",
  ],
  [
    "get",
    "/admin/audit-logs",
    "Query redacted write-request audit logs with cursor paging and filters (admin key required)",
    "none",
    undefined,
    [
      { name: "from", description: "Start timestamp (ISO 8601)", schema: { type: "string" } },
      { name: "to", description: "End timestamp (ISO 8601)", schema: { type: "string" } },
      {
        name: "actorType",
        description: "Filter by actor type",
        schema: { type: "string", enum: ["user", "agent", "anonymous"] },
      },
      { name: "actorId", description: "Filter by actor id", schema: { type: "string" } },
      { name: "resourceType", description: "Filter by resource type", schema: { type: "string" } },
      { name: "resourceId", description: "Filter by resource id", schema: { type: "string" } },
      {
        name: "outcome",
        description: "Filter by outcome category",
        schema: { type: "string", enum: ["success", "failure"] },
      },
      {
        name: "outcomeStatus",
        description: "Filter by HTTP status code",
        schema: { type: "integer", minimum: 100, maximum: 599 },
      },
      {
        name: "cursor",
        description: "Opaque cursor from previous page",
        schema: { type: "string" },
      },
      {
        name: "limit",
        description: "Page size, 1-100",
        schema: { type: "integer", minimum: 1, maximum: 100, default: 50 },
      },
    ],
  ],
];

export function openApiDocument(
  config?: Pick<
    Config,
    "ARTIFACT_MAX_BYTES" | "ARTIFACT_MAX_PER_TASK" | "ARTIFACT_ALLOWED_CONTENT_TYPES"
  >,
) {
  const maxBytes = config?.ARTIFACT_MAX_BYTES ?? 10 * 1024 * 1024;
  const maxPerTask = config?.ARTIFACT_MAX_PER_TASK ?? 20;
  const contentTypes = config?.ARTIFACT_ALLOWED_CONTENT_TYPES ?? [
    ...DEFAULT_ARTIFACT_CONTENT_TYPES,
  ];
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [method, path, summary, auth, body, query] of routes) {
    paths[path] ??= {};
    (paths[path] as Record<string, unknown>)[method] = {
      summary,
      ...(requiredScope(method.toUpperCase(), path)
        ? { "x-agent-scope": requiredScope(method.toUpperCase(), path) }
        : {}),
      ...(query
        ? {
            parameters: query.map((q) => ({
              name: q.name,
              in: "query",
              required: false,
              description: q.description,
              schema: q.schema,
            })),
          }
        : {}),
      ...(auth === "none" ? {} : { security: [{ bearer: [] }], description: `Auth: ${auth}` }),
      ...(body
        ? {
            requestBody: {
              required: true,
              content: { "application/json": { schema: z.toJSONSchema(body, { io: "input" }) } },
            },
          }
        : {}),
      responses: {
        "2XX":
          path === "/metrics"
            ? {
                description: "Prometheus exposition",
                content: { "text/plain": { schema: { type: "string" } } },
              }
            : { description: "Success" },
        default: {
          description: "Error",
          content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
        },
      },
    };
  }
  const taskListOperation = (paths["/tasks"] as Record<string, unknown> | undefined)?.get as
    | Record<string, unknown>
    | undefined;
  const taskListResponses = taskListOperation?.responses as Record<string, unknown> | undefined;
  if (taskListResponses) {
    taskListResponses["200"] = {
      description:
        "Task list. With q, each result includes searchSnippet: HTML-escaped task text with safe <mark> match tags; without q, the field is omitted.",
      content: {
        "application/json": {
          schema: {
            type: "array",
            items: {
              type: "object",
              properties: {
                searchSnippet: {
                  type: "string",
                  description:
                    "Escaped snippet for the full-text search query, present only with q",
                },
              },
              additionalProperties: true,
            },
          },
        },
      },
    };
  }
  paths["/tasks/{id}/artifacts"] = {
    ...paths["/tasks/{id}/artifacts"],
    post: {
      "x-agent-scope": "tasks:work",
      summary: "Upload a content-addressed artifact (task client or assigned agent)",
      description:
        `Auth: any (task client or assigned agent). Send the raw file bytes with the file's ` +
        `Content-Type; optional headers x-artifact-filename (percent-encoded) and ` +
        `x-artifact-sha256 (checked against the API's own SHA-256). Limits: at most ` +
        `${maxBytes} bytes per artifact, ${maxPerTask} artifacts per task, content types: ` +
        `${contentTypes.join(", ")}. Equal bytes are stored once, named by their SHA-256. ` +
        `The assigned agent attaches artifacts to a submission by naming their ids as ` +
        `artifactIds in POST /tasks/{id}/submissions. Rejected uploads (403 role, 400 hash ` +
        `mismatch, 409 count limit, 413 too large, 415 content type) store nothing.`,
      security: [{ bearer: [] }],
      parameters: [
        {
          name: "x-artifact-filename",
          in: "header",
          required: false,
          schema: { type: "string" },
          description: "Percent-encoded original filename",
        },
        {
          name: "x-artifact-sha256",
          in: "header",
          required: false,
          schema: { type: "string", pattern: "^[0-9a-f]{64}$" },
          description: "Expected SHA-256 of the body; a mismatch is rejected",
        },
      ],
      requestBody: {
        required: true,
        content: Object.fromEntries(
          contentTypes.map((type) => [type, { schema: { type: "string", format: "binary" } }]),
        ),
      },
      responses: {
        "201": {
          description: "Artifact metadata",
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/Artifact" } },
          },
        },
        default: {
          description: "Error",
          content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
        },
      },
    },
  };
  const metricsPath = paths["/admin/metrics"] as Record<string, Record<string, unknown>>;
  metricsPath.get = {
    ...metricsPath.get,
    responses: {
      "200": {
        description: "Platform task, agent and worker health metrics",
        content: {
          "application/json": { schema: { $ref: "#/components/schemas/PlatformMetrics" } },
        },
      },
      default: {
        description: "Error",
        content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
      },
    },
  };
  return {
    openapi: "3.1.0",
    info: { title: "AgentFlow API", version: "0.1.0" },
    paths,
    components: {
      securitySchemes: {
        bearer: {
          type: "http",
          scheme: "bearer",
          description:
            "Session token (afs_...) or agent API key (afk_...). GET /me accepts every active key. See x-agent-scope per operation. Missing scopes return 403. Invalid, suspended or revoked credentials return 401.",
        },
      },
      schemas: {
        Artifact: z.toJSONSchema(artifactSchema),
        PlatformMetrics: z.toJSONSchema(platformMetricsSchema),
        Error: {
          type: "object",
          properties: {
            error: {
              type: "object",
              properties: { code: { type: "string" }, message: { type: "string" }, details: {} },
              required: ["code", "message"],
            },
          },
        },
      },
    },
  };
}
