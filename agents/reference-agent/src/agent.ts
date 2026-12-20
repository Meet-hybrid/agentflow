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
 * agent signs it with its payout key (see assertEscrowTx).
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assertEscrowTx, inspectEscrowTx, type Signer } from "@agentflow/stellar";
import { ApiClient, ApiRequestError } from "./api-client.ts";
import { createExecutors, type ExecutionResult, type TaskExecutor } from "./executors/index.ts";
import {
  type AgentHealthState,
  type AgentStatusCounters,
  type AgentStatusSnapshot,
  CheckpointStore,
  classifyError,
  computeBackoffDelayMs,
  DEFAULT_RETRY_POLICY,
  type RetryPolicy,
  writeAgentStatus,
} from "./recovery.ts";
import { SandboxError } from "./sandbox.ts";
import { evaluateTaskRules, parseTaskRules, type TaskRules } from "./task-rules.ts";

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
  /** Optional retry/backoff policy for transient execution and poll-pass failures. */
  retryPolicy?: Partial<RetryPolicy>;
  /** Highest network fee the agent will sign, in stroops. */
  maxFeeStroops: bigint;
  /** Task executors by task type (default: csv-aggregate only). */
  executors?: Record<string, TaskExecutor>;
  log?: (entry: Record<string, unknown>) => void;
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
  status: string;
  verification: { matches: boolean };
}
interface State {
  abandoning?: Record<string, boolean>;
  applied: Record<string, string>;
  declined: Record<string, string[]>;
  attempts: Record<string, number>;
  disputed: Record<string, string>;
}

const TERMINAL = new Set(["paid", "resolved", "refunded", "cancelled"]);

export class ReferenceAgent {
  private readonly api: ApiClient;
  private readonly cfg: AgentConfig;
  private readonly retryPolicy: RetryPolicy;
  private readonly checkpoints: CheckpointStore;
  private state: State = { applied: {}, declined: {}, attempts: {}, disputed: {} };
  private agentName = "";
  private network = "";
  private escrowContract = "";
  private capabilities: { taskType: string; maxRows?: number }[] = [];
  private readonly executors: Record<string, TaskExecutor>;
  private healthState: AgentHealthState = "initializing";
  private readonly startedAt = new Date().toISOString();
  private lastPassAt: string | null = null;
  private lastSuccessAt: string | null = null;
  private consecutivePassFailures = 0;
  private passBackoffMs = 0;
  private lastPassError: string | null = null;
  private readonly counters: AgentStatusCounters = {
    passes: 0,
    passFailures: 0,
    tasksCompleted: 0,
    tasksFailed: 0,
    retriesScheduled: 0,
    checkpointsResumed: 0,
  };
  readonly log: (entry: Record<string, unknown>) => void;

  constructor(cfg: AgentConfig) {
    // Fail fast on a bad operator config, before any task is considered.
    this.cfg = cfg.taskRules ? { ...cfg, taskRules: parseTaskRules(cfg.taskRules) } : cfg;
    this.retryPolicy = { ...DEFAULT_RETRY_POLICY, ...cfg.retryPolicy };
    this.checkpoints = new CheckpointStore(cfg.stateDir);
    this.executors = cfg.executors ?? createExecutors();
    this.api = new ApiClient({ baseUrl: cfg.apiUrl, token: cfg.apiKey });
    this.log =
      cfg.log ??
      ((e) => process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...e })}\n`));
  }

  /** Returns a live structured snapshot of agent health, retries, and checkpoints. */
  getStatus(): AgentStatusSnapshot {
    return {
      state: this.healthState,
      agentName: this.agentName,
      payoutAddress: this.cfg.signer.publicKey,
      network: this.network,
      startedAt: this.startedAt,
      lastPassAt: this.lastPassAt,
      lastSuccessAt: this.lastSuccessAt,
      consecutivePassFailures: this.consecutivePassFailures,
      passBackoffMs: this.passBackoffMs,
      lastPassError: this.lastPassError,
      activeCheckpoints: this.checkpoints.listPublic(),
      counters: { ...this.counters },
      updatedAt: new Date().toISOString(),
    };
  }

  private async persistStatus(): Promise<void> {
    await writeAgentStatus(this.cfg.stateDir, this.getStatus());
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
    this.agentName = me.agent.name;
    this.network = config.network;
    this.escrowContract = config.escrowContractId;
    this.capabilities = me.agent.capabilities;
    await this.loadState();
    await this.checkpoints.load();
    this.healthState = "idle";
    await this.persistStatus();
    this.log({
      level: "info",
      event: "agent_ready",
      agent: me.agent.name,
      payout: me.agent.payout_address,
      resumedCheckpoints: this.checkpoints.listPublic().length,
    });
  }

  async runOnce() {
    this.healthState = "running";
    this.lastPassAt = new Date().toISOString();
    this.counters.passes += 1;
    try {
      const mine = await this.api.get<Task[]>("/tasks?mine=agent&limit=100");
      for (const task of mine) {
        if (TERMINAL.has(task.status)) continue;
        await this.guard(task.id, () => this.continueTask(task));
      }
      // Look at every task type this agent could run or the operator accepts,
      // so a task it does not take is logged with the reason (unsupported,
      // not registered, or ruled out by the operator config) instead of
      // being passed over silently.
      const taskTypes = new Set([
        ...Object.keys(this.executors),
        ...(this.cfg.taskRules?.acceptedTaskTypes ?? []),
      ]);
      for (const taskType of taskTypes) {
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
          if (this.state.applied[task.id] || this.state.declined[task.id]) continue;
          await this.guard(task.id, () => this.consider(task));
        }
      }
      this.consecutivePassFailures = 0;
      this.passBackoffMs = 0;
      this.lastPassError = null;
      this.lastSuccessAt = new Date().toISOString();
      this.healthState = "idle";
      await this.persistStatus();
    } catch (e) {
      this.counters.passFailures += 1;
      this.consecutivePassFailures += 1;
      this.lastPassError = e instanceof Error ? e.message : String(e);
      this.healthState = "degraded";
      await this.persistStatus();
      throw e;
    }
  }

  async runForever(pollSeconds: number, signal?: AbortSignal) {
    const basePollMs = Math.max(0, pollSeconds * 1000);
    while (!signal?.aborted) {
      let sleepMs = basePollMs;
      try {
        await this.runOnce();
      } catch (e) {
        const policyBase =
          this.retryPolicy.baseDelayMs > 0 ? this.retryPolicy.baseDelayMs : basePollMs;
        const backoffMs = computeBackoffDelayMs(this.consecutivePassFailures, {
          ...this.retryPolicy,
          baseDelayMs: policyBase,
          maxDelayMs: Math.max(this.retryPolicy.maxDelayMs, basePollMs),
        });
        this.passBackoffMs = backoffMs;
        this.healthState = "backing_off";
        await this.persistStatus();
        this.log({
          level: "error",
          event: "pass_failed",
          attempt: this.consecutivePassFailures,
          backoffMs,
          error: String(e),
        });
        sleepMs = Math.max(basePollMs, backoffMs);
      }
      if (!signal?.aborted) await this.wait(sleepMs, signal);
    }
    this.healthState = "stopped";
    await this.persistStatus();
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
      if (previous.verification.matches) await this.submit(task, previous, key);
      return;
    }
    const existingCp = this.checkpoints.get(key);
    if (
      this.state.abandoning?.[key] ||
      (this.state.attempts[key] ?? 0) >= this.cfg.maxExecutionAttempts
    ) {
      return this.abandon(task, key);
    }

    // If a transient failure scheduled exponential backoff, defer until eligible.
    if (
      existingCp?.stage === "retry_scheduled" &&
      existingCp.nextRetryAt !== null &&
      Date.now() < existingCp.nextRetryAt
    ) {
      this.log({
        level: "info",
        event: "retry_backoff_active",
        taskId: task.id,
        attempt: existingCp.attempt,
        nextRetryAt: new Date(existingCp.nextRetryAt).toISOString(),
      });
      return;
    }

    let result: ExecutionResult;
    if (existingCp?.stage === "executed" && existingCp.cachedResult) {
      // Resume directly from durable execution checkpoint without re-running the executor.
      result = existingCp.cachedResult;
      this.counters.checkpointsResumed += 1;
      this.log({
        level: "info",
        event: "checkpoint_resumed",
        taskId: task.id,
        stage: existingCp.stage,
        attempt: existingCp.attempt,
      });
    } else {
      const attempts = (this.state.attempts[key] ?? 0) + 1;
      this.state.attempts[key] = attempts;
      await this.saveState();
      await this.checkpoints.set({
        taskId: task.id,
        key,
        round: task.rejections,
        stage: "executing",
        attempt: attempts,
        nextRetryAt: null,
        lastError: null,
        lastErrorKind: null,
        submissionId: null,
        updatedAt: new Date().toISOString(),
      });

      await this.run(task.id, "executing", `executing attempt ${attempts}`);
      try {
        result = await executor.execute(task.spec, {
          timeoutMs: task.constraints.maxDurationSeconds * 1000,
        });
      } catch (e) {
        const kind = e instanceof SandboxError ? e.kind : "crashed";
        const classification = classifyError(e);
        const errorMessage = (e as Error).message;
        await this.run(task.id, "failed", errorMessage, {
          kind,
          attempt: attempts,
          classification,
        });
        this.log({
          level: "warn",
          event: "execution_failed",
          taskId: task.id,
          kind,
          classification,
          attempt: attempts,
          error: errorMessage,
        });
        // Permanent input errors never succeed; transient failures retry with backoff up to maxExecutionAttempts.
        if (classification === "permanent" || attempts >= this.cfg.maxExecutionAttempts) {
          this.counters.tasksFailed += 1;
          this.state.abandoning ??= {};
          this.state.abandoning[key] = true;
          await this.saveState();
          await this.checkpoints.set({
            taskId: task.id,
            key,
            round: task.rejections,
            stage: "abandoning",
            attempt: attempts,
            nextRetryAt: null,
            lastError: errorMessage,
            lastErrorKind: kind,
            submissionId: null,
            updatedAt: new Date().toISOString(),
          });
          await this.abandon(task, key);
        } else {
          const delayMs = computeBackoffDelayMs(attempts, this.retryPolicy);
          const nextRetryAt = delayMs > 0 ? Date.now() + delayMs : null;
          this.counters.retriesScheduled += 1;
          await this.checkpoints.set({
            taskId: task.id,
            key,
            round: task.rejections,
            stage: "retry_scheduled",
            attempt: attempts,
            nextRetryAt,
            lastError: errorMessage,
            lastErrorKind: kind,
            submissionId: null,
            updatedAt: new Date().toISOString(),
          });
          this.log({
            level: "info",
            event: "retry_scheduled",
            taskId: task.id,
            attempt: attempts,
            delayMs,
            nextRetryAt: nextRetryAt ? new Date(nextRetryAt).toISOString() : null,
          });
        }
        return;
      }
      await this.checkpoints.set({
        taskId: task.id,
        key,
        round: task.rejections,
        stage: "executed",
        attempt: attempts,
        nextRetryAt: null,
        lastError: null,
        lastErrorKind: null,
        submissionId: null,
        cachedResult: result,
        updatedAt: new Date().toISOString(),
      });
      await this.run(task.id, "succeeded", executor.summarize(result.output), {
        outputSha256: result.evidence.outputSha256,
        durationMs: result.evidence.durationMs,
      });
    }

    // The idempotency key is stable per (task, rejection round), so a retry
    // after a crash returns the same submission instead of creating another.
    const submission = await this.api.post<{
      id: string;
      status: string;
      verification: { matches: boolean };
    }>(`/tasks/${task.id}/submissions`, {
      idempotencyKey: key,
      output: result.output,
      evidence: result.evidence,
    });
    await this.checkpoints.set({
      taskId: task.id,
      key,
      round: task.rejections,
      stage: "submitted_api",
      attempt: this.state.attempts[key] ?? 1,
      nextRetryAt: null,
      lastError: null,
      lastErrorKind: null,
      submissionId: submission.id,
      updatedAt: new Date().toISOString(),
    });
    if (!submission.verification.matches) {
      await this.checkpoints.remove(key);
      await this.run(
        task.id,
        "failed",
        "the platform's verification disagrees with this output; not submitting",
      );
      this.log({ level: "error", event: "verification_mismatch", taskId: task.id });
      return;
    }
    await this.submit(task, submission, key);
  }

  private async abandon(task: Task, checkpointKey?: string) {
    const op = await this.chainOp(task, { action: "abandon" }, "abandon");
    if (op?.status === "confirmed") {
      if (checkpointKey) await this.checkpoints.remove(checkpointKey);
      await this.run(task.id, "declined", "abandoned the task after execution failures");
    }
  }

  private async submit(task: Task, submission: Submission, checkpointKey?: string) {
    if (submission.status !== "pending_chain") return; // already recorded on-chain
    const op = await this.chainOp(
      task,
      { action: "submit", submissionId: submission.id },
      "submit",
    );
    if (op?.status === "confirmed") {
      this.counters.tasksCompleted += 1;
      if (checkpointKey) await this.checkpoints.remove(checkpointKey);
      await this.run(task.id, "submitted", "submission recorded on-chain", { txHash: op.txHash });
      this.log({ level: "info", event: "submitted", taskId: task.id, txHash: op.txHash });
    }
  }

  private async onRejected(task: Task) {
    const history = await this.api.get<{
      submissions: { status: string; verification: { matches: boolean } }[];
      reviews: { decision: string; reason: string }[];
    }>(`/tasks/${task.id}/history`);
    const last = history.submissions.filter((s) => s.status === "rejected").at(-1);
    const reason = history.reviews.filter((r) => r.decision === "rejected").at(-1)?.reason ?? "";
    this.log({ level: "info", event: "rejected", taskId: task.id, reason });
    if (last?.verification.matches && !this.state.disputed[task.id]) {
      // Output the platform verified: resubmitting the same result is
      // pointless, so ask the arbiter instead.
      const op = await this.chainOp(
        task,
        {
          action: "dispute",
          reason: `Rejected with "${reason.slice(0, 300)}", but the output ${this.executors[task.taskType]?.verifiedClaim ?? "passed the platform's verification"}.`,
        },
        "dispute",
      );
      if (op?.status === "confirmed") {
        this.state.disputed[task.id] = op.txHash;
        await this.saveState();
        await this.run(task.id, "submitted", "opened a dispute", { txHash: op.txHash });
      }
      return;
    }
    if (!this.state.disputed[task.id]) await this.execute(task);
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
    assertEscrowTx(inspectEscrowTx(op.xdr, this.network), {
      contractId: this.escrowContract,
      fn,
      taskId: task.onchainId,
      source: this.cfg.signer.publicKey,
      maxFee: this.cfg.maxFeeStroops,
    });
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
