/**
 * Failure-injection helpers for the worker crash-recovery suite.
 *
 * Everything wraps the real Postgres pool and the existing FakeChain: a
 * "crash" is a fault thrown at one boundary (a DB write, an RPC answer, an
 * event page), and a "restart" is calling the worker again with the fault
 * removed. No network is touched.
 */
import type { OnchainState } from "@agentflow/shared";
import type { EscrowCall, PreparedTx, TxOutcome } from "@agentflow/stellar";
import { Keypair } from "@stellar/stellar-sdk";
import type { Db } from "../src/db/pool.ts";
import type { ChainGateway } from "../src/services/chain.ts";
import type { WorkerDeps } from "../src/worker.ts";
import type { FakeChain } from "./fake-chain.ts";
import type { Harness } from "./helpers.ts";

export interface LogEntry {
  level: "info" | "warn" | "error";
  obj: Record<string, unknown>;
  msg: string;
}

/** Worker logger that records entries so tests can assert on them. */
export class CapturingLog {
  entries: LogEntry[] = [];
  info = (obj: Record<string, unknown>, msg = "") => this.push("info", obj, msg);
  warn = (obj: Record<string, unknown>, msg = "") => this.push("warn", obj, msg);
  error = (obj: Record<string, unknown>, msg = "") => this.push("error", obj, msg);
  private push(level: LogEntry["level"], obj: Record<string, unknown>, msg: string) {
    this.entries.push({ level, obj, msg });
  }
  find(msg: string): LogEntry[] {
    return this.entries.filter((e) => e.msg === msg);
  }
}

/**
 * Delegates to FakeChain but lets a test script the network's answers:
 * queued outcomes (or thrown RPC errors), readTask failures per task, and
 * send failures. Unscripted calls behave exactly like the fake chain.
 */
export class FlakyChain implements ChainGateway {
  outcomeQueue: (TxOutcome | Error)[] = [];
  readTaskFailures = new Map<string, number>(); // onchainId -> failures left
  sendFailures = 0;
  sendCount = 0;
  outcomeCount = 0;

  private inner: FakeChain;
  constructor(inner: FakeChain) {
    this.inner = inner;
  }

  prepare(source: string, call: EscrowCall): Promise<PreparedTx> {
    return this.inner.prepare(source, call);
  }

  async readTask(onchainId: string) {
    const left = this.readTaskFailures.get(onchainId) ?? 0;
    if (left > 0) {
      this.readTaskFailures.set(onchainId, left - 1);
      throw new Error("rpc readTask unavailable");
    }
    return this.inner.readTask(onchainId);
  }

  // A batch read is one RPC call: it fails as a whole when any task in it
  // has a scripted failure left. It does not use that failure up; only a
  // per-task readTask does, so the task still fails its own read once.
  async readTasks(onchainIds: readonly string[]) {
    if (onchainIds.some((id) => (this.readTaskFailures.get(id) ?? 0) > 0)) {
      throw new Error("rpc readTasks unavailable");
    }
    return this.inner.readTasks(onchainIds);
  }

  async send(signedXdr: string) {
    this.sendCount++;
    if (this.sendFailures > 0) {
      this.sendFailures--;
      throw new Error("rpc send unavailable");
    }
    return this.inner.send(signedXdr);
  }

  async outcome(hash: string): Promise<TxOutcome> {
    this.outcomeCount++;
    const next = this.outcomeQueue.shift();
    if (next instanceof Error) throw next;
    if (next) return next;
    return this.inner.outcome(hash);
  }
}

export interface FakeEvent {
  id: string;
  ledger: number;
  txHash: string;
  name: string;
  taskId: string | null;
  data: unknown;
}

export interface FakeEventPage {
  cursor: string;
  latestLedger: number;
  oldestLedger: number;
  events: FakeEvent[];
}

/** Scripted escrow event source: queued pages or thrown fetch errors. */
export class FakeEvents {
  queue: (FakeEventPage | Error)[] = [];
  calls: ({ cursor: string } | { startLedger: number })[] = [];
  latest = 10_000;

  async latestLedger() {
    return this.latest;
  }

  async events(from: { cursor: string } | { startLedger: number }): Promise<FakeEventPage> {
    this.calls.push(from);
    const next = this.queue.shift();
    if (next instanceof Error) throw next;
    if (!next) throw new Error("no scripted event page");
    return next;
  }
}

export function eventPage(cursor: string, events: FakeEvent[]): FakeEventPage {
  return { cursor, latestLedger: 10_000, oldestLedger: 1, events };
}

export function chainEvent(id: string, taskId: string | null, name = "released"): FakeEvent {
  return { id, ledger: 9_999, txHash: "ab".repeat(32), name, taskId, data: { id } };
}

/**
 * Wraps the real pool and throws on statements matching a predicate, a fixed
 * number of times — simulating a crash/DB error at that exact write. The
 * underlying transaction still rolls back for real.
 */
export class FaultyDb {
  failuresLeft: number;
  private inner: Db;
  private shouldFail: (sql: string) => boolean;

  constructor(inner: Db, shouldFail: (sql: string) => boolean, times = 1) {
    this.inner = inner;
    this.shouldFail = shouldFail;
    this.failuresLeft = times;
  }

  private check(sql: unknown) {
    if (typeof sql === "string" && this.failuresLeft > 0 && this.shouldFail(sql)) {
      this.failuresLeft--;
      throw new Error(`injected db failure: ${sql.slice(0, 60)}`);
    }
  }

  async query(...args: unknown[]) {
    this.check(args[0]);
    // biome-ignore lint/suspicious/noExplicitAny: passthrough to pg
    return (this.inner.query as any)(...args);
  }

  async connect() {
    const client = await this.inner.connect();
    const query = client.query.bind(client);
    client.query = (async (...args: unknown[]) => {
      this.check(args[0]);
      // biome-ignore lint/suspicious/noExplicitAny: passthrough to pg
      return (query as any)(...args);
    }) as typeof client.query;
    return client;
  }

  asDb(): Db {
    return this as unknown as Db;
  }
}

/** Worker deps wired to the harness, with per-test overrides. */
export function deps(
  h: Harness,
  log: CapturingLog,
  overrides: Partial<WorkerDeps> = {},
): WorkerDeps {
  return { db: h.db, chain: h.chain, log, ...overrides };
}

export async function resetState(h: Harness) {
  await h.db.query(
    "truncate table users, tasks, agents, chain_events, indexer_state restart identity cascade",
  );
  h.chain.tasks.clear();
  h.chain.next = "include";
  h.chain.sent = [];
  h.chain.closeTime = Math.floor(Date.now() / 1000);
  h.chain.now = Math.floor(Date.now() / 1000);
}

const hex64 = () => crypto.randomUUID().replaceAll("-", "").padEnd(64, "0").slice(0, 64);

export interface SeededTask {
  taskId: string;
  onchainId: string;
  client: Keypair;
  payee: Keypair;
  userId: string;
  agentId: string;
  submissionId: string;
}

/**
 * Seeds a task (plus client, agent and a submitted submission) directly in
 * Postgres and mirrors its state in the fake chain, so worker tests start
 * from a chain-consistent state without replaying the whole API workflow.
 */
export async function seedTask(
  h: Harness,
  opts: {
    status?: string;
    chainState?: OnchainState | null;
    lastSyncedAt?: Date | null;
  } = {},
): Promise<SeededTask> {
  const client = Keypair.random();
  const payee = Keypair.random();
  const onchainId = hex64();
  const { rows: users } = await h.db.query<{ id: string }>(
    "insert into users (stellar_address) values ($1) returning id",
    [client.publicKey()],
  );
  const userId = users[0]?.id as string;
  const { rows: agents } = await h.db.query<{ id: string }>(
    `insert into agents (operator_id, name, payout_address, capabilities)
     values ($1, $2, $3, '[]') returning id`,
    [userId, `agent-${crypto.randomUUID().slice(0, 8)}`, payee.publicKey()],
  );
  const agentId = agents[0]?.id as string;
  const deadline = new Date(Date.now() + 2 * 86_400_000);
  const { rows: tasks } = await h.db.query<{ id: string }>(
    `insert into tasks (onchain_id, client_id, title, description, acceptance_criteria,
       task_type, spec, spec_sha256, asset_code, asset_contract, amount, deadline,
       max_duration_seconds, status, assigned_agent_id, payee_address, last_synced_at)
     values ($1,$2,'t','d','c','csv-aggregate','{}','x','XLM','contract',125000000,$3,86400,$4,$5,$6,$7)
     returning id`,
    [
      onchainId,
      userId,
      deadline,
      opts.status ?? "under_review",
      agentId,
      payee.publicKey(),
      opts.lastSyncedAt === undefined ? null : opts.lastSyncedAt,
    ],
  );
  const taskId = tasks[0]?.id as string;
  const { rows: subs } = await h.db.query<{ id: string }>(
    `insert into submissions (task_id, agent_id, attempt, idempotency_key, output, evidence,
       output_sha256, digest, verification, status)
     values ($1,$2,1,$3,'{}','{}','x',$4,'{}','submitted') returning id`,
    [taskId, agentId, crypto.randomUUID(), hex64()],
  );
  const chainState = opts.chainState === undefined ? "Submitted" : opts.chainState;
  if (chainState) {
    h.chain.tasks.set(onchainId, {
      state: chainState,
      client: client.publicKey(),
      payee: payee.publicKey(),
      rejections: 0,
      submittedAt: h.chain.now,
      deadline: Math.floor(deadline.getTime() / 1000),
      reviewWindow: 3600,
      amount: 125_000_000n,
    });
  }
  return { taskId, onchainId, client, payee, userId, agentId, submissionId: subs[0]?.id as string };
}

export interface SeededOp {
  opId: string;
  txHash: string;
}

/** Seeds a chain op for a task (an approve by default). */
export async function seedOp(
  h: Harness,
  t: SeededTask,
  opts: {
    status?: string;
    action?: string;
    fromStatus?: string;
    pendingStatus?: string | null;
    maxTime?: Date;
    signedXdr?: string | null;
    error?: string | null;
  } = {},
): Promise<SeededOp> {
  const txHash = hex64();
  const status = opts.status ?? "submitted";
  const { rows } = await h.db.query<{ id: string }>(
    `insert into chain_ops (task_id, action, contract_fn, params, signer, requested_by_type,
       requested_by_id, status, tx_hash, unsigned_xdr, signed_xdr, max_time, from_status,
       pending_status, error, submitted_at)
     values ($1,$2,$3,'{}',$4,'user',$5,$6,$7,'unsigned',$8,$9,$10,$11,$12,$13) returning id`,
    [
      t.taskId,
      opts.action ?? "approve",
      opts.action ?? "approve",
      t.client.publicKey(),
      t.userId,
      status,
      txHash,
      opts.signedXdr === undefined ? "signed" : opts.signedXdr,
      opts.maxTime ?? new Date(Date.now() + 300_000),
      opts.fromStatus ?? "under_review",
      opts.pendingStatus === undefined ? "approved" : opts.pendingStatus,
      opts.error ?? null,
      status === "submitted" ? new Date() : null,
    ],
  );
  return { opId: rows[0]?.id as string, txHash };
}

export interface OpRow {
  status: string;
  error: string | null;
  ledger: number | null;
  finished_at: Date | null;
}

export async function getOp(h: Harness, opId: string): Promise<OpRow> {
  const { rows } = await h.db.query<OpRow>(
    "select status, error, ledger, finished_at from chain_ops where id = $1",
    [opId],
  );
  return rows[0] as OpRow;
}

export async function getTaskStatus(h: Harness, taskId: string): Promise<string> {
  const { rows } = await h.db.query<{ status: string }>("select status from tasks where id = $1", [
    taskId,
  ]);
  return rows[0]?.status as string;
}

export async function countRows(h: Harness, sql: string, args: unknown[] = []): Promise<number> {
  const { rows } = await h.db.query<{ n: string }>(sql, args);
  return Number(rows[0]?.n);
}

export const reviewCount = (h: Harness, taskId: string) =>
  countRows(h, "select count(*) as n from reviews where task_id = $1", [taskId]);

export const taskEventCount = (h: Harness, taskId: string, action: string) =>
  countRows(h, "select count(*) as n from task_events where task_id = $1 and action = $2", [
    taskId,
    action,
  ]);

/** Polls a condition (for startWorker loop tests) until it holds. */
export async function waitFor(cond: () => Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}
