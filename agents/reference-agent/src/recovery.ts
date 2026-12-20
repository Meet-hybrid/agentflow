/**
 * Agent crash-recovery checkpoints, exponential backoff retry policies, and
 * structured runtime status reporting (#243).
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ApiRequestError } from "./api-client.ts";
import type { ExecutionResult } from "./executors/index.ts";
import { SandboxError } from "./sandbox.ts";

export interface RetryPolicy {
  /** Base delay in milliseconds for attempt 1 (0 disables task retry delay). */
  baseDelayMs: number;
  /** Maximum capped delay in milliseconds. */
  maxDelayMs: number;
  /** Exponential growth multiplier (default 2). */
  backoffMultiplier: number;
  /** Symmetric jitter ratio in [0, 0.5] applied around the exponential delay. */
  jitterRatio: number;
  /** Maximum retry attempts for helper loops (default 3). */
  maxRetries: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  baseDelayMs: 0,
  maxDelayMs: 60_000,
  backoffMultiplier: 2,
  jitterRatio: 0,
  maxRetries: 3,
};

export const CLI_DEFAULT_RETRY_POLICY: RetryPolicy = {
  baseDelayMs: 1_000,
  maxDelayMs: 60_000,
  backoffMultiplier: 2,
  jitterRatio: 0.2,
  maxRetries: 3,
};

export type ErrorClassification = "transient" | "permanent";

/**
 * Classifies an execution or API error as transient (safe to retry with
 * backoff) or permanent (abandon immediately).
 */
export function classifyError(error: unknown): ErrorClassification {
  if (error instanceof SandboxError) {
    return error.kind === "task_error" ? "permanent" : "transient";
  }
  if (error instanceof ApiRequestError) {
    if (error.status === 429 || error.status === 408 || error.status >= 500) {
      return "transient";
    }
    return "permanent";
  }
  if (error instanceof TypeError) return "transient";
  if (error instanceof Error && error.name === "TimeoutError") return "transient";
  return "transient";
}

/**
 * Computes exponential backoff delay in milliseconds for a 1-indexed attempt.
 * Returns 0 when `baseDelayMs <= 0` or `attempt <= 0`.
 */
export function computeBackoffDelayMs(
  attempt: number,
  policy: Pick<RetryPolicy, "baseDelayMs" | "maxDelayMs" | "backoffMultiplier" | "jitterRatio">,
  random: () => number = Math.random,
): number {
  if (policy.baseDelayMs <= 0 || attempt <= 0) return 0;
  const multiplier = Math.max(1, policy.backoffMultiplier);
  const raw = Math.min(policy.maxDelayMs, policy.baseDelayMs * multiplier ** (attempt - 1));
  const ratio = Math.max(0, Math.min(0.5, policy.jitterRatio));
  if (ratio === 0) return Math.round(raw);
  const offset = (random() * 2 - 1) * ratio;
  return Math.max(0, Math.min(policy.maxDelayMs, Math.round(raw * (1 + offset))));
}

export interface RetryLoopOptions {
  policy: Partial<RetryPolicy>;
  signal?: AbortSignal;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  isRetryable?: (error: unknown) => boolean;
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
  random?: () => number;
}

/** Executes an async operation with exponential backoff retries on transient errors. */
export async function retryWithBackoff<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryLoopOptions,
): Promise<T> {
  const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...options.policy };
  const isRetryable = options.isRetryable ?? ((err) => classifyError(err) === "transient");
  const wait =
    options.wait ??
    (async (ms: number, signal?: AbortSignal) => {
      if (ms <= 0) return;
      await delay(ms, undefined, { signal });
    });

  let attempt = 0;
  for (;;) {
    if (options.signal?.aborted) {
      throw new Error("retry aborted");
    }
    attempt += 1;
    try {
      return await operation(attempt);
    } catch (error) {
      if (attempt > policy.maxRetries || !isRetryable(error) || options.signal?.aborted) {
        throw error;
      }
      const delayMs = computeBackoffDelayMs(attempt, policy, options.random);
      options.onRetry?.({ attempt, delayMs, error });
      await wait(delayMs, options.signal);
    }
  }
}

export type CheckpointStage =
  | "executing"
  | "executed"
  | "submitted_api"
  | "retry_scheduled"
  | "confirmed_chain"
  | "abandoning"
  | "abandoned"
  | "failed";

export interface TaskCheckpoint {
  taskId: string;
  key: string;
  round: number;
  stage: CheckpointStage;
  attempt: number;
  nextRetryAt: number | null;
  lastError: string | null;
  lastErrorKind: string | null;
  submissionId: string | null;
  /** Cached local execution output so crashes before API submission resume without re-executing. */
  cachedResult?: ExecutionResult;
  updatedAt: string;
}

export interface PublicTaskCheckpoint {
  taskId: string;
  round: number;
  stage: CheckpointStage;
  attempt: number;
  nextRetryAt: string | null;
  lastError: string | null;
  lastErrorKind: string | null;
  submissionId: string | null;
  hasCachedResult: boolean;
  updatedAt: string;
}

export type AgentHealthState =
  | "initializing"
  | "idle"
  | "running"
  | "backing_off"
  | "degraded"
  | "stopped";

export interface AgentStatusCounters {
  passes: number;
  passFailures: number;
  tasksCompleted: number;
  tasksFailed: number;
  retriesScheduled: number;
  checkpointsResumed: number;
}

export interface AgentStatusSnapshot {
  state: AgentHealthState;
  agentName: string;
  payoutAddress: string;
  network: string;
  startedAt: string;
  lastPassAt: string | null;
  lastSuccessAt: string | null;
  consecutivePassFailures: number;
  passBackoffMs: number;
  lastPassError: string | null;
  activeCheckpoints: PublicTaskCheckpoint[];
  counters: AgentStatusCounters;
  updatedAt: string;
}

async function writeAtomicPrivateJson(filePath: string, payload: unknown): Promise<void> {
  const tmp = `${filePath}.tmp`;
  await writeFile(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
  await rename(tmp, filePath);
}

/** Durable crash-safe store for per-task recovery checkpoints (`checkpoints.json`). */
export class CheckpointStore {
  private readonly filePath: string;
  private readonly stateDir: string;
  private entries = new Map<string, TaskCheckpoint>();

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    this.filePath = join(stateDir, "checkpoints.json");
  }

  get path(): string {
    return this.filePath;
  }

  async load(): Promise<void> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    this.entries.clear();
    try {
      const parsed = JSON.parse(await readFile(this.filePath, "utf8")) as Record<
        string,
        TaskCheckpoint
      >;
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v === "object" && typeof v.taskId === "string") {
            this.entries.set(k, v);
          }
        }
      }
    } catch {
      // Missing or corrupted checkpoint file: start cleanly without crashing startup.
    }
  }

  get(key: string): TaskCheckpoint | undefined {
    const entry = this.entries.get(key);
    return entry ? { ...entry } : undefined;
  }

  async set(checkpoint: TaskCheckpoint): Promise<void> {
    this.entries.set(checkpoint.key, { ...checkpoint });
    await this.persist();
  }

  async remove(key: string): Promise<void> {
    if (!this.entries.delete(key)) return;
    await this.persist();
  }

  listPublic(): PublicTaskCheckpoint[] {
    return [...this.entries.values()].map((entry) => ({
      taskId: entry.taskId,
      round: entry.round,
      stage: entry.stage,
      attempt: entry.attempt,
      nextRetryAt: entry.nextRetryAt ? new Date(entry.nextRetryAt).toISOString() : null,
      lastError: entry.lastError,
      lastErrorKind: entry.lastErrorKind,
      submissionId: entry.submissionId,
      hasCachedResult: entry.cachedResult !== undefined,
      updatedAt: entry.updatedAt,
    }));
  }

  private async persist(): Promise<void> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    await writeAtomicPrivateJson(this.filePath, Object.fromEntries(this.entries));
  }
}

/** Writes the agent's live recovery & health status snapshot (`status.json`). */
export async function writeAgentStatus(
  stateDir: string,
  snapshot: AgentStatusSnapshot,
): Promise<string> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, "status.json");
  await writeAtomicPrivateJson(path, snapshot);
  return path;
}

/** Reads the last persisted status snapshot from `stateDir/status.json`. */
export async function readAgentStatus(stateDir: string): Promise<AgentStatusSnapshot | null> {
  try {
    return JSON.parse(await readFile(join(stateDir, "status.json"), "utf8")) as AgentStatusSnapshot;
  } catch {
    return null;
  }
}
