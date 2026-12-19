/**
 * Structured JSON logging, request trace IDs, and secret redaction shared
 * across the API server, background worker, and reconciliation CLI.
 *
 * Every emitted line is a single JSON object with a fixed envelope:
 *   time, level, service, event, msg, traceId
 * plus strictly allow-listed operational fields. Known secret keys are
 * redacted, secret-shaped substrings are scrubbed, and unknown nested objects
 * are dropped so tokens, keys, signed XDR, cookies, and raw user inputs never
 * reach logs.
 */
import { randomUUID } from "node:crypto";
import type { Config } from "./config.ts";

export type LogLevel = Config["LOG_LEVEL"];
export type ActiveLogLevel = Exclude<LogLevel, "silent">;
export type ServiceName = "api" | "worker" | "reconcile";

export const TRACE_ID_HEADER = "x-trace-id";
export const TRACE_ID_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;

const LEVEL_RANK: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  silent: 100,
};

const SECRET_KEY_RE =
  /secret|password|passwd|pwd|token|auth|cookie|apikey|api_key|xdr|private|signer_key|signature|credential|body|payload|spec|prompt|query|headers/i;

const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const AGENTFLOW_TOKEN_RE = /\baf[sk]_[A-Za-z0-9_-]{8,}\b/g;
const STELLAR_SECRET_RE = /\bS[A-Z2-7]{55}\b/g;
const URL_CRED_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
const SECRET_KV_RE = /\b(password|passwd|pwd|secret|token|api_?key|authorization)=([^\s,;]+)/gi;

export const ALLOWED_LOG_FIELDS = new Set([
  "method",
  "route",
  "status",
  "durationMs",
  "job",
  "counts",
  "opId",
  "taskId",
  "onchainId",
  "action",
  "contractFn",
  "txHash",
  "ledger",
  "opStatus",
  "errorCode",
  "errorName",
  "stack",
  "startLedger",
  "latestLedger",
  "eventsScanned",
  "tasksChecked",
  "distinctTasks",
  "differencesCount",
  "fixed",
  "fix",
  "dbStatus",
  "chainStatus",
  "dbAmount",
  "chainAmount",
  "dbRejections",
  "chainRejections",
  "field",
]);

const ALLOWED_COUNT_KEYS = new Set([
  "checked",
  "finished",
  "expired",
  "events",
  "tasksTouched",
  "synced",
  "eventsScanned",
  "tasksChecked",
  "distinctTasks",
  "differences",
  "fixed",
]);

export interface LogEntry {
  time: string;
  level: ActiveLogLevel;
  service: ServiceName;
  event: string;
  msg: string;
  traceId: string | null;
  method?: string;
  route?: string;
  status?: number;
  durationMs?: number;
  job?: string;
  counts?: Record<string, number>;
  opId?: string;
  taskId?: string;
  onchainId?: string;
  action?: string;
  contractFn?: string;
  txHash?: string;
  ledger?: number | null;
  opStatus?: string;
  errorCode?: string;
  errorName?: string;
  stack?: string;
  startLedger?: number;
  latestLedger?: number;
  eventsScanned?: number;
  tasksChecked?: number;
  distinctTasks?: number;
  differencesCount?: number;
  fixed?: number;
  fix?: boolean;
  dbStatus?: string;
  chainStatus?: string;
  dbAmount?: string;
  chainAmount?: string;
  dbRejections?: number;
  chainRejections?: number;
  field?: string;
}

export interface StructuredLogger {
  readonly level: LogLevel;
  readonly service: ServiceName;
  nowMs(): number;
  trace(fields: Record<string, unknown>, msg?: string): void;
  debug(fields: Record<string, unknown>, msg?: string): void;
  info(fields: Record<string, unknown>, msg?: string): void;
  warn(fields: Record<string, unknown>, msg?: string): void;
  error(fields: Record<string, unknown>, msg?: string): void;
  fatal(fields: Record<string, unknown>, msg?: string): void;
  child(bindings: Record<string, unknown>): StructuredLogger;
}

export interface LoggerOptions {
  level?: LogLevel;
  service: ServiceName;
  write?: (line: string) => void;
  nowIso?: () => string;
  nowMs?: () => number;
  bindings?: Record<string, unknown>;
}

/**
 * Validates a caller-supplied trace id. Reuses valid `x-trace-id` values and
 * generates a random UUID otherwise.
 */
export function resolveTraceId(headerValue: unknown): string {
  const candidate = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (typeof candidate === "string") {
    const trimmed = candidate.trim();
    if (
      TRACE_ID_PATTERN.test(trimmed) &&
      !AGENTFLOW_TOKEN_RE.test(trimmed) &&
      !STELLAR_SECRET_RE.test(trimmed)
    ) {
      return trimmed;
    }
  }
  return randomUUID();
}

/** Scrubs known secret patterns from a string and caps its length. */
export function sanitizeLogString(value: string, maxLength = 512): string {
  const scrubbed = value
    .replace(BEARER_RE, "Bearer [REDACTED]")
    .replace(AGENTFLOW_TOKEN_RE, "[REDACTED]")
    .replace(STELLAR_SECRET_RE, "[REDACTED]")
    .replace(URL_CRED_RE, "$1[REDACTED]@")
    .replace(SECRET_KV_RE, "$1=[REDACTED]");
  if (scrubbed.length <= maxLength) return scrubbed;
  return `${scrubbed.slice(0, maxLength)}...[truncated]`;
}

/**
 * Redacts known secret fields and drops unknown objects unless they are
 * explicitly allow-listed (e.g. numeric `counts`).
 */
export function sanitizeLogFields(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === "event" || key === "traceId") continue;
    if (SECRET_KEY_RE.test(key)) {
      continue;
    }
    if (key === "err") {
      if (value instanceof Error) {
        if (!out.errorName) out.errorName = sanitizeLogString(value.name, 128);
        if (!out.errorCode) {
          const maybeCode = (value as { code?: unknown }).code;
          if (typeof maybeCode === "string" && maybeCode.length > 0) {
            out.errorCode = sanitizeLogString(maybeCode, 128);
          }
        }
        if (value.stack && !out.stack) {
          out.stack = sanitizeLogString(value.stack, 2048);
        }
      }
      continue;
    }
    if (!ALLOWED_LOG_FIELDS.has(key)) {
      // Drop unknown keys and unknown objects so arbitrary user/internal data
      // cannot leak into logs.
      continue;
    }
    if (value === undefined) continue;
    if (value === null) {
      if (key === "ledger") out[key] = null;
      continue;
    }
    if (key === "counts") {
      if (typeof value === "object" && !Array.isArray(value)) {
        const cleanCounts: Record<string, number> = {};
        for (const [ck, cv] of Object.entries(value as Record<string, unknown>)) {
          if (ALLOWED_COUNT_KEYS.has(ck) && typeof cv === "number" && Number.isFinite(cv)) {
            cleanCounts[ck] = cv;
          }
        }
        if (Object.keys(cleanCounts).length > 0) out.counts = cleanCounts;
      }
      continue;
    }
    if (typeof value === "string") {
      out[key] = sanitizeLogString(value, key === "stack" ? 2048 : 256);
    } else if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = key === "durationMs" ? Math.round(value * 100) / 100 : value;
    } else if (typeof value === "boolean") {
      out[key] = value;
    }
    // Non-allowlisted objects/arrays/functions are dropped.
  }
  return out;
}

/**
 * Redacts an arbitrary record for safe inspection, replacing secret fields with
 * `"[REDACTED]"` and dropping unknown nested objects unless allow-listed.
 */
export function redactLogObject(input: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (SECRET_KEY_RE.test(key)) {
      result[key] = "[REDACTED]";
      continue;
    }
    if (!ALLOWED_LOG_FIELDS.has(key) && key !== "event" && key !== "traceId" && key !== "msg") {
      continue;
    }
    if (typeof value === "string") {
      result[key] = sanitizeLogString(value, key === "stack" ? 2048 : 256);
    } else if (typeof value === "number" || typeof value === "boolean" || value === null) {
      result[key] = value;
    } else if (key === "counts" && typeof value === "object" && !Array.isArray(value)) {
      const cleanCounts: Record<string, number> = {};
      for (const [ck, cv] of Object.entries(value as Record<string, unknown>)) {
        if (ALLOWED_COUNT_KEYS.has(ck) && typeof cv === "number" && Number.isFinite(cv)) {
          cleanCounts[ck] = cv;
        }
      }
      result.counts = cleanCounts;
    }
  }
  return result;
}

/** Strips query strings and fragments from a URL path. */
export function stripQueryString(url: string): string {
  const queryIdx = url.indexOf("?");
  const hashIdx = url.indexOf("#");
  let end = url.length;
  if (queryIdx !== -1 && queryIdx < end) end = queryIdx;
  if (hashIdx !== -1 && hashIdx < end) end = hashIdx;
  return url.slice(0, end) || "/";
}

export function createLogger(opts: LoggerOptions): StructuredLogger {
  const level: LogLevel = opts.level ?? "info";
  const service = opts.service;
  const write = opts.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const nowIso = opts.nowIso ?? (() => new Date().toISOString());
  const nowMs = opts.nowMs ?? (() => performance.now());
  const baseBindings = opts.bindings ? { ...opts.bindings } : {};

  const emit = (entryLevel: ActiveLogLevel, rawFields: unknown, rawMsg?: string) => {
    if (LEVEL_RANK[entryLevel] < LEVEL_RANK[level]) return;
    const fieldsObj: Record<string, unknown> =
      typeof rawFields === "object" && rawFields !== null && !Array.isArray(rawFields)
        ? { ...baseBindings, ...(rawFields as Record<string, unknown>) }
        : { ...baseBindings };

    const msgSource =
      typeof rawMsg === "string" ? rawMsg : typeof rawFields === "string" ? rawFields : "log";

    const rawTraceId = fieldsObj.traceId;
    const traceId =
      typeof rawTraceId === "string" && TRACE_ID_PATTERN.test(rawTraceId.trim())
        ? rawTraceId.trim()
        : null;

    const rawEvent = fieldsObj.event;
    const event =
      typeof rawEvent === "string" && rawEvent.trim().length > 0
        ? sanitizeLogString(rawEvent.trim(), 64)
        : "log";

    const sanitized = sanitizeLogFields(fieldsObj);
    const entry: LogEntry = {
      time: nowIso(),
      level: entryLevel,
      service,
      event,
      msg: sanitizeLogString(msgSource, 256),
      traceId,
      ...sanitized,
    };

    write(JSON.stringify(entry));
  };

  const logger: StructuredLogger = {
    level,
    service,
    nowMs,
    trace: (fields, msg) => emit("trace", fields, msg),
    debug: (fields, msg) => emit("debug", fields, msg),
    info: (fields, msg) => emit("info", fields, msg),
    warn: (fields, msg) => emit("warn", fields, msg),
    error: (fields, msg) => emit("error", fields, msg),
    fatal: (fields, msg) => emit("fatal", fields, msg),
    child(bindings: Record<string, unknown>) {
      return createLogger({
        level,
        service,
        write,
        nowIso,
        nowMs,
        bindings: { ...baseBindings, ...bindings },
      });
    },
  };

  return logger;
}
