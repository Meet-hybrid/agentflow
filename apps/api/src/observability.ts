/** Structured logging helpers shared by the API, the worker and reconcile. */
import { randomUUID } from "node:crypto";
import { allowlistLogFields } from "@agentflow/shared";

const TRACE_ID = /^[A-Za-z0-9._-]{1,128}$/;

/** Reuses a valid `x-trace-id` header; anything else gets a new random id. */
export function traceIdFrom(header: unknown): string {
  return typeof header === "string" && TRACE_ID.test(header) ? header : randomUUID();
}

const LEVELS = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  silent: Number.POSITIVE_INFINITY,
};
export type LogLevel = keyof typeof LEVELS;

/** The only fields worker and reconcile log lines may carry besides time, level and msg. */
const LOG_FIELDS = [
  "event",
  "job",
  "traceId",
  "spanId",
  "span",
  "durationMs",
  "checked",
  "finished",
  "delivered",
  "failed",
  "count",
  "opId",
  "taskId",
  "onchainId",
  "txHash",
  "err",
  "startLedger",
  "latestLedger",
  "eventsScanned",
  "distinctTasks",
  "tasksChecked",
  "fix",
  "fixed",
  "dbStatus",
  "chainStatus",
  "dbAmount",
  "chainAmount",
  "dbRejections",
  "chainRejections",
] as const;

/** Removes secrets that can end up inside free text such as error messages. */
export function redactText(text: string): string {
  return text
    .replace(/\bS[A-Z2-7]{55}\b/g, "[redacted]")
    .replace(/\bafk_[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/(:\/\/[^:/@\s]+:)[^@\s]+@/g, "$1[redacted]@")
    .replace(/[A-Za-z0-9+/]{200,}={0,2}/g, "[redacted]");
}

function logFields(value: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(allowlistLogFields(value, LOG_FIELDS))) {
    if (typeof field === "string") out[key] = redactText(field);
    else if (typeof field === "number" || typeof field === "boolean" || field === null)
      out[key] = field;
    // Nested objects may hold user input, so they are dropped.
  }
  return out;
}

/** Writes one JSON object per line, with the allowed fields only. */
export function jsonLogger(
  level: LogLevel = "info",
  write: (line: string) => void = (line) => console.log(line),
) {
  const at = (name: LogLevel) => (obj: unknown, msg?: string) => {
    if (LEVELS[name] < LEVELS[level]) return;
    write(JSON.stringify({ level: name, time: Date.now(), msg, ...logFields(obj) }));
  };
  return { info: at("info"), warn: at("warn"), error: at("error") };
}
