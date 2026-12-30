/**
 * The reference agent runtime.
 *
 * Each pass:
 *  1. continues work on tasks assigned to this agent (execute, submit, react
 *     to rejections, claim after the review window);
 *  2. discovers open tasks, evaluates them against its executors, limits and
 *     policy, and applies to the ones it can safely do.
 *
 * Every escrow transaction the API prepares is decoded and checked before the
 * agent signs it with its payout key (see transaction-policy.ts).
 *
 * Concurrency
 * -----------
 * `cfg.concurrency` (default 1) controls how many tasks run at the same time.
 * A lightweight Semaphore limits the number of concurrent slots. Each task is
 * wrapped in `guard()` so one failure never prevents others from completing.
 * On shutdown the agent stops accepting new work and waits for all in-flight
 * tasks to settle, up to `cfg.shutdownTimeoutMs` (default 30 s).
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { jsFunctionSpecSchema } from "@agentflow/shared";
import { inspectEscrowTx, type Signer } from "@agentflow/stellar";
import { ApiClient, ApiRequestError } from "./api-client.ts";
import { createExecutors, type TaskExecutor } from "./executors/index.ts";
import type { PaymentRail } from "./payment-rail.ts";
import { guardTaskInput, type PromptWarning } from "./prompt-guard.ts";
import { SandboxError } from "./sandbox.ts";
import { evaluateTaskRules, parseTaskRules, type TaskRules } from "./task-rules.ts";
import {
  authorizeEscrowTransaction,
  type UnsafeTransactionApprover,
} from "./transaction-policy.ts";

export interface AgentConfig {
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  apiUrl: string;
  apiKey: string;
  /** Signs with the agent's payout account (keyring alias or in-memory key). */
  signer: Signer;
  /** Minimum reward to apply for, in the task's asset units (e.g. "1.5"). */
  minReward: string;
  /**
   * Operator rules for choosing tasks (see task-rules.ts). Validated with
   * zod at start-up; a bad config stops the agent. Per-token minimums in
   * the rules replace `minReward` for the tokens they list.
   */
  taskRules?: TaskRules;
  stateDir: string;
  maxExecutionAttempts: number;
  /** Highest network fee the agent will sign, in stroops. */
  maxFeeStroops: bigint;
  /** Optional explicit approval for decoded but policy-violating transactions. */
  approveUnsafeTransaction?: UnsafeTransactionApprover;
  /** Task executors by task type (default: csv-aggregate only). */
  executors?: Record<string, TaskExecutor>;
  paymentRail?: PaymentRail;
  log?: (entry: Record<string, unknown>) => void;
  /**
   * Maximum number of tasks that may run concurrently. Must be a positive
   * integer. Defaults to 1 (sequential, the previous behaviour).
   */
  concurrency?: number;
  /**
   * How long (ms) runForever waits for in-flight tasks to settle after the
   * AbortSignal fires before giving up. Defaults to 30 000 ms.
   */
  shutdownTimeoutMs?: number;
}

interface Task {
  id: string;
  onchainId: string;
  title: string;
  taskType: string;
  spec?: unknown;
  status: string;
  reward: { asset: string; amount: string };
  deadline: string;
  constraints: { maxDurationSeconds: number };
  rejections: number;
  reviewWindowSeconds: number | null;
  submittedAt: string | null;
  client: { address: string };
}

interface ChainOp {
  id: string;
  status: string;
  xdr?: string;
  txHash: string;
  error?: string | null;
}

interface Submission {
  id: string;
  digest: string;
  status: string;
  verification: { matches: boolean; method?: string };
}
interface State {
  abandoning?: Record<string, boolean>;
  applied: Record<string, string>;
  declined: Record<string, string[]>;
  attempts: Record<string, number>;
  disputed: Record<string, string>;
  promptWarnings?: Record<string, PromptWarning[]>;
}

const TERMINAL = new Set(["paid", "resolved", "refunded", "cancelled"]);

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer, got ${value}`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Semaphore
// ---------------------------------------------------------------------------

/**
 * A simple counting semaphore. Callers `acquire()` a slot and must `release()`
 * it in a `finally` block. When all slots are taken, `acquire()` waits until
 * one is freed.
 */
export class Semaphore {
  private slots: number;
  private readonly queue: (() => void)[] = [];

  constructor(concurrency: number) {
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new RangeError(`concurrency must be a positive integer, got ${concurrency}`);
    }
    this.slots = concurrency;
  }

  get available(): number {
    return this.slots;
  }

  acquire(): Promise<void> {
    if (this.slots > 0) {
      this.slots--;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
  }

  release(): void {
    const next = this.queue.shift();
    if (next) {
      // Hand the slot directly to the next waiter — slots stays at 0.
      next();
    } else {
      this.slots++;
    }
  }
}

// ---------------------------------------------------------------------------
// ReferenceAgent
// ---------------------------------------------------------------------------

export class ReferenceAgent {
  private readonly api: ApiClient;
  private readonly cfg: AgentConfig;
  private state: State = { applied: {}, declined: {}, attempts: {}, disputed: {} };
  private network = "";
  private escrowContract = "";
  private capabilities: { taskType: string; maxRows?: number }[] = [];
  private readonly executors: Record<string, TaskExecutor>;
  readonly log: (entry: Record<string, unknown>) => void;

  /** Semaphore that limits how many tasks run at once. */
  private readonly semaphore: Semaphore;
  /** Concurrency limit used by the semaphore (exposed for tests). */
  readonly concurrency: number;

  /**
   * Promises for every task that has been dispatched but not yet settled.
   * Used by shutdown to wait for in-flight work.
   */
  private readonly inFlight = new Set<Promise<void>>();
  /** Set to false as soon as shutdown starts; queued work is not accepted. */
  private acceptingWork = true;

  constructor(cfg: AgentConfig) {
    // Fail fast on a bad operator config, before any task is considered.
    this.cfg = cfg.taskRules ? { ...cfg, taskRules: parseTaskRules(cfg.taskRules) } : cfg;
    if (cfg.paymentRail?.payerAddress === cfg.signer.publicKey) {
      throw new Error("tool spending key must be different from the payout key");
    }
    this.executors = cfg.executors ?? createExecutors();
    this.api = new ApiClient({ baseUrl: cfg.apiUrl, token: cfg.apiKey });
    this.log =
      cfg.log ??
      ((e) => process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...e })}\n`));
    this.concurrency = positiveInteger(cfg.concurrency ?? 1, "concurrency");
    this.semaphore = new Semaphore(this.concurrency);
    if (cfg.shutdownTimeoutMs !== undefined) {
      positiveInteger(cfg.shutdownTimeoutMs, "shutdownTimeoutMs");
    }
  }

  /** Loads identity and network configuration; fails fast on mismatches. */
  async init() {
    const me = await this.api.get<{
      kind: string;
      agent: {
        id: string;
        name: string;
        payout_address: string;
        capabilities: { taskType: string; maxRows?: number }[];
      };
    }>("/me");
    if (me.kind !== "agent") throw new Error("AGENTFLOW_AGENT_KEY is not an agent API key");
    if (me.agent.payout_address !== this.cfg.signer.publicKey) {
      throw new Error(
        `payout key ${this.cfg.signer.publicKey} does not match the registered payout address ${me.agent.payout_address}`,
      );
    }
    const config = await this.api.get<{ network: string; escrowContractId: string }>("/config");
    this.network = config.network;
    this.escrowContract = config.escrowContractId;
    this.capabilities = me.agent.capabilities;
    await this.loadState();
    this.log({
      level: "info",
      event: "agent_ready",
      agent: me.agent.name,
      payout: me.agent.payout_address,
    });
  }

  /**
   * Dispatches a task thunk through the semaphore so at most `concurrency`
   * tasks run at once. Returns the promise immediately (fire-and-forget for
   * the caller); the promise is tracked in `inFlight` for shutdown.
   */
  private dispatch(taskId: string, fn: () => Promise<void>): void {
    if (!this.acceptingWork) return;
    const p: Promise<void> = this.semaphore.acquire().then(async () => {
      try {
        await this.guard(taskId, fn);
      } finally {
        this.semaphore.release();
        this.inFlight.delete(p);
      }
    });
    this.inFlight.add(p);
  }

  /**
   * Runs one discovery and work pass. With concurrency > 1, tasks are started
   * concurrently up to the limit; this method awaits all of them before
   * returning so the caller gets a clean pass boundary.
   *
   * Each task keeps its own sandbox, time limit and idempotency key. One task
   * failing never prevents others from completing.
   */
  async runOnce() {
    if (!this.acceptingWork) return;
    const mine = await this.api.get<Task[]>("/tasks?mine=agent&limit=100");
    for (const task of mine) {
      if (!this.acceptingWork) break;
      if (TERMINAL.has(task.status)) continue;
      this.dispatch(task.id, () => this.continueTask(task));
    }

    const taskTypes = new Set([
      ...Object.keys(this.executors),
      ...(this.cfg.taskRules?.acceptedTaskTypes ?? []),
    ]);
    // Look at every task type this agent could run or the operator accepts,
    // so a task it does not take is logged with the reason (unsupported,
    // not registered, or ruled out by the operator config) instead of
    // being passed over silently.
    for (const taskType of taskTypes) {
      if (!this.acceptingWork) break;
      let open: Task[];
      try {
        open = await this.api.get<Task[]>(
          `/tasks?status=open&taskType=${encodeURIComponent(taskType)}&limit=50`,
        );
      } catch (e) {
        // E.g. an accepted type the API does not know yet: log and move on
        // rather than failing the whole pass.
        this.log({
          level: "warn",
          event: "discovery_failed",
          taskType,
          error: e instanceof Error ? e.message : String(e),
        });
        continue;
      }
      for (const task of open) {
        if (!this.acceptingWork) break;
        if (this.state.applied[task.id] || this.state.declined[task.id]) continue;
        this.dispatch(task.id, () => this.consider(task));
      }
    }

    // Wait for every task dispatched in this pass to settle before returning.
    if (this.inFlight.size > 0) {
      await Promise.allSettled(Array.from(this.inFlight));
    }
  }

  /**
   * Polls `runOnce()` every `pollSeconds`. On abort: stops polling, drains
   * in-flight tasks up to `shutdownTimeoutMs`, then returns.
   */
  async runForever(pollSeconds: number, signal?: AbortSignal) {
    const stop = () => {
      this.acceptingWork = false;
    };
    signal?.addEventListener("abort", stop, { once: true });
    try {
      const aborted = signal?.aborted
        ? Promise.resolve()
        : new Promise<void>((resolve) =>
            signal?.addEventListener("abort", () => resolve(), { once: true }),
          );

      while (!signal?.aborted) {
        const pass = this.runOnce().catch((e) => {
          this.log({ level: "error", event: "pass_failed", error: String(e) });
        });
        if (signal) {
          await Promise.race([pass, aborted]);
          if (signal.aborted) break;
        } else {
          await pass;
        }
        if (signal?.aborted) break;
        await Promise.race([this.wait(pollSeconds * 1000, signal), aborted]);
      }
      // Graceful shutdown: wait for in-flight tasks, up to the timeout.
      this.acceptingWork = false;
      const timeoutMs = this.cfg.shutdownTimeoutMs ?? 30_000;
      if (this.inFlight.size > 0) {
        this.log({
          level: "info",
          event: "shutdown_draining",
          inFlight: this.inFlight.size,
          timeoutMs,
        });
        const drain = Promise.allSettled(Array.from(this.inFlight));
        let timerId: ReturnType<typeof setTimeout> | undefined;
        const timer = new Promise<"timeout">((resolve) => {
          timerId = setTimeout(() => resolve("timeout"), timeoutMs);
        });
        const result = await Promise.race([drain, timer]);
        if (timerId) clearTimeout(timerId);
        if (result === "timeout") {
          this.log({
            level: "warn",
            event: "shutdown_timeout",
            remaining: this.inFlight.size,
          });
        } else {
          this.log({ level: "info", event: "shutdown_complete" });
        }
      }
    } finally {
      signal?.removeEventListener("abort", stop);
      await this.shutdown();
    }
  }

  /** Stops all executors (including any running external plugin processes). */
  async shutdown() {
    await Promise.all(Object.values(this.executors).map((executor) => executor.shutdown?.()));
  }

  // ----- Discovery -----------------------------------------------------------

  private async consider(summary: Task) {
    const task = await this.api.get<Task>(`/tasks/${summary.id}`);
    const executor = this.executors[task.taskType];
    const reasons: string[] = [];
    if (!executor || !this.capabilities.some((c) => c.taskType === task.taskType)) {
      reasons.push(`unsupported task type ${task.taskType}`);
    }
    // Operator rules: per-token minimum reward, accepted task types,
    // minimum time before the deadline, maximum input size. Without a
    // config file this is the plain minimum reward plus the deadline
    // execution margin, as before.
    reasons.push(...evaluateTaskRules(task, this.cfg.taskRules ?? {}, this.cfg.minReward));
    if (executor) {
      const limit = this.capabilities.find((c) => c.taskType === task.taskType);
      reasons.push(
        ...executor.evaluate(task.spec, {
          maxRows: limit?.maxRows,
          maxDurationSeconds: task.constraints.maxDurationSeconds,
        }).reasons,
      );
    }

    await this.run(task.id, "evaluating", `evaluated "${task.title}"`, { reasons });
    if (reasons.length) {
      this.state.declined[task.id] = reasons;
      await this.saveState();
      this.log({
        level: "info",
        event: "declined",
        taskId: task.id,
        taskType: task.taskType,
        reasons,
      });
      return;
    }
    await this.api.post(`/tasks/${task.id}/applications`, {
      message: `Reference agent: ${executor?.description} (${executor?.id}).`,
    });
    this.state.applied[task.id] = new Date().toISOString();
    await this.saveState();
    await this.run(task.id, "accepted", "applied to task");
    this.log({ level: "info", event: "applied", taskId: task.id });
  }

  // ----- Work ------------------------------------------------------------------

  private async continueTask(task: Task) {
    switch (task.status) {
      case "assigned":
      case "in_progress":
        return this.execute(task);
      case "rejected":
        return this.onRejected(task);
      case "submitted":
      case "under_review":
        return this.maybeClaim(task);
      default:
        return; // approved (release in flight), disputed: nothing to do
    }
  }

  private async execute(summary: Task) {
    if (summary.status === "assigned") await this.api.post(`/tasks/${summary.id}/start`);
    const task = await this.api.get<Task>(`/tasks/${summary.id}`);
    const executor = this.executors[task.taskType] as TaskExecutor;
    const key = `${task.id}:r${task.rejections}`;
    // A create response can be lost before we save anything locally.
    const history = await this.api.get<{ submissions: Submission[] }>(`/tasks/${task.id}/history`);
    const previous = history.submissions.at(-1);
    if (previous?.status === "pending_chain") {
      if (previous.verification.matches) await this.submit(task, previous);
      return;
    }
    if (
      this.state.abandoning?.[key] ||
      (this.state.attempts[key] ?? 0) >= this.cfg.maxExecutionAttempts
    )
      return this.abandon(task);
    const attempts = (this.state.attempts[key] ?? 0) + 1;
    this.state.attempts[key] = attempts;
    let promptWarnings: PromptWarning[] = [];
    if (task.taskType === "js-function") {
      const parsedSpec = jsFunctionSpecSchema.safeParse(task.spec);
      if (parsedSpec.success) {
        promptWarnings = guardTaskInput(parsedSpec.data).warnings;
        if (promptWarnings.length) {
          this.state.promptWarnings ??= {};
          this.state.promptWarnings[task.id] = promptWarnings;
          this.log({
            level: "warn",
            event: "prompt_guard_warning",
            taskId: task.id,
            warnings: promptWarnings,
          });
        }
      }
    }
    await this.saveState();

    await this.run(
      task.id,
      "executing",
      `executing attempt ${attempts}`,
      promptWarnings.length ? { promptWarnings } : undefined,
    );
    let result: Awaited<ReturnType<TaskExecutor["execute"]>>;
    try {
      result = await executor.execute(task.spec, {
        timeoutMs: task.constraints.maxDurationSeconds * 1000,
        taskId: task.id,
        paymentRail: this.cfg.paymentRail,
      });
    } catch (e) {
      const kind = e instanceof SandboxError ? e.kind : "crashed";
      await this.run(task.id, "failed", (e as Error).message, { kind, attempt: attempts });
      this.log({
        level: "warn",
        event: "execution_failed",
        taskId: task.id,
        kind,
        error: (e as Error).message,
      });
      // Invalid input never succeeds; transient failures are retried a few times.
      if (kind === "task_error" || attempts >= this.cfg.maxExecutionAttempts) {
        this.state.abandoning ??= {};
        this.state.abandoning[key] = true;
        await this.saveState();
        await this.abandon(task);
      }
      return;
    }
    await this.run(task.id, "succeeded", executor.summarize(result.output), {
      outputSha256: result.evidence.outputSha256,
      durationMs: result.evidence.durationMs,
    });

    // The idempotency key is stable per (task, rejection round), so a retry
    // after a crash returns the same submission instead of creating another.
    const submission = await this.api.post<Submission>(`/tasks/${task.id}/submissions`, {
      idempotencyKey: key,
      output: result.output,
      evidence: result.evidence,
    });
    if (!submission.verification.matches) {
      await this.run(
        task.id,
        "failed",
        "the platform's verification disagrees with this output; not submitting",
      );
      this.log({ level: "error", event: "verification_mismatch", taskId: task.id });
      return;
    }
    await this.submit(task, submission);
  }

  private async abandon(task: Task, message = "abandoned the task after execution failures") {
    const op = await this.chainOp(task, { action: "abandon" }, "abandon");
    if (op?.status === "confirmed") await this.run(task.id, "declined", message);
  }

  private async submit(task: Task, submission: Submission) {
    if (submission.status !== "pending_chain") return; // already recorded on-chain
    const op = await this.chainOp(
      task,
      { action: "submit", submissionId: submission.id },
      "submit",
      [task.onchainId, submission.digest],
    );
    if (op?.status === "confirmed") {
      await this.run(task.id, "submitted", "submission recorded on-chain", { txHash: op.txHash });
      this.log({ level: "info", event: "submitted", taskId: task.id, txHash: op.txHash });
    }
  }

  private async onRejected(task: Task) {
    const history = await this.api.get<{
      submissions: { status: string; verification: { matches: boolean; method?: string } }[];
      reviews: { decision: string; reason: string }[];
    }>(`/tasks/${task.id}/history`);
    const last = history.submissions.filter((s) => s.status === "rejected").at(-1);
    const reason = history.reviews.filter((r) => r.decision === "rejected").at(-1)?.reason ?? "";
    this.log({ level: "info", event: "rejected", taskId: task.id, reason });
    if (
      last?.verification.matches &&
      last.verification.method !== "output-schema" &&
      !this.state.disputed[task.id]
    ) {
      // Output the platform verified: resubmitting the same result is
      // pointless, so ask the arbiter instead.
      const op = await this.chainOp(
        task,
        {
          action: "dispute",
          reason: `Rejected with "${reason.slice(0, 300)}", but the output ${this.executors[task.taskType]?.verifiedClaim ?? "passed the platform's verification"}.`,
        },
        "dispute",
        [task.onchainId, this.cfg.signer.publicKey],
      );
      if (op?.status === "confirmed") {
        this.state.disputed[task.id] = op.txHash;
        await this.saveState();
        await this.run(task.id, "submitted", "opened a dispute", { txHash: op.txHash });
      }
      return;
    }
    if (this.state.disputed[task.id]) return;
    if (last?.verification.matches) {
      // Only the format was checked, so there is no proof to dispute with, and
      // running the same task again would not address the client's reason.
      return this.abandon(task, "abandoned the task after the client rejected the output");
    }
    await this.execute(task);
  }

  private async maybeClaim(task: Task) {
    if (!task.submittedAt || !task.reviewWindowSeconds) return;
    const due = new Date(task.submittedAt).getTime() + (task.reviewWindowSeconds + 30) * 1000;
    if (Date.now() < due) return;
    const op = await this.chainOp(task, { action: "claim" }, "claim");
    if (op?.status === "confirmed") {
      await this.run(task.id, "submitted", "claimed payment after the review window", {
        txHash: op.txHash,
      });
    }
  }

  // ----- Chain operations --------------------------------------------------------

  /** Prepares, inspects, signs and submits a transaction, then waits for it. */
  private async chainOp(
    task: Task,
    request: Record<string, unknown>,
    fn: string,
    expectedArgs: readonly unknown[] = [task.onchainId],
  ): Promise<ChainOp | null> {
    let op: ChainOp;
    try {
      op = await this.api.post<ChainOp>(`/tasks/${task.id}/chain-ops`, request);
    } catch (e) {
      if (e instanceof ApiRequestError && e.status === 409) {
        this.log({
          level: "info",
          event: "chain_op_deferred",
          taskId: task.id,
          fn,
          reason: e.code,
        });
        return null;
      }
      throw e;
    }
    if (!op.xdr) return op;
    const invocation = inspectEscrowTx(op.xdr, this.network);
    const overrideReasons = await authorizeEscrowTransaction(
      invocation,
      {
        contractId: this.escrowContract,
        fn,
        taskId: task.onchainId,
        source: this.cfg.signer.publicKey,
        maxFee: this.cfg.maxFeeStroops,
        args: expectedArgs,
      },
      this.cfg.approveUnsafeTransaction,
    );
    if (overrideReasons.length) {
      this.log({
        level: "warn",
        event: "transaction_override_approved",
        taskId: task.id,
        fn,
        reasons: overrideReasons,
      });
    }
    const signedXdr = this.cfg.signer.sign(op.xdr, this.network);
    let current = await this.api.post<ChainOp>(`/chain-ops/${op.id}/signed`, { signedXdr });
    const until = Date.now() + 120_000;
    while (current.status === "submitted" && Date.now() < until) {
      await this.wait(3000);
      current = await this.api.get<ChainOp>(`/chain-ops/${op.id}`);
    }
    this.log({
      level: current.status === "confirmed" ? "info" : "warn",
      event: "chain_op",
      taskId: task.id,
      fn,
      status: current.status,
      txHash: current.txHash,
      error: current.error ?? undefined,
    });
    return current;
  }

  // ----- Helpers -----------------------------------------------------------------

  private async wait(ms: number, signal?: AbortSignal) {
    if (this.cfg.wait) return this.cfg.wait(ms, signal);
    try {
      await delay(ms, undefined, { signal });
    } catch (e) {
      if (!signal?.aborted) throw e;
    }
  }

  private async guard(taskId: string, fn: () => Promise<void>) {
    try {
      await fn();
    } catch (e) {
      this.log({
        level: "error",
        event: "task_error",
        taskId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  private async run(
    taskId: string,
    status: string,
    message: string,
    detail?: Record<string, unknown>,
  ) {
    await this.api.post(`/tasks/${taskId}/runs`, { status, message, detail }).catch(() => {});
  }

  private get statePath() {
    return join(this.cfg.stateDir, "state.json");
  }

  private async loadState() {
    await mkdir(this.cfg.stateDir, { recursive: true, mode: 0o700 });
    try {
      this.state = { ...this.state, ...JSON.parse(await readFile(this.statePath, "utf8")) };
    } catch {
      // first run
    }
  }

  private async saveState() {
    const tmp = `${this.statePath}.tmp`;
    await writeFile(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    await rename(tmp, this.statePath);
  }
}
