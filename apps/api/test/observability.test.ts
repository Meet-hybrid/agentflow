import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { migrate } from "../src/db/migrate.ts";
import { createPool } from "../src/db/pool.ts";
import {
  createLogger,
  type LogEntry,
  type LogLevel,
  redactLogObject,
  resolveTraceId,
  sanitizeLogString,
  TRACE_ID_HEADER,
} from "../src/observability.ts";
import { reconcile } from "../src/reconcile.ts";
import { expirePreparedOps, indexEvents, pollSubmittedOps, reconcileTasks } from "../src/worker.ts";
import { FakeChain } from "./fake-chain.ts";
import { call, type Harness, sign, signIn, taskBody } from "./helpers.ts";

const DB_URL =
  process.env.AGENTFLOW_TEST_DATABASE_URL ??
  "postgres://agentflow:agentflow-dev@127.0.0.1:55432/agentflow_test";

interface LogCapture {
  lines: string[];
  entries(): LogEntry[];
  setNowMs(ms: number): void;
  advanceMs(delta: number): void;
  logger: ReturnType<typeof createLogger>;
}

function createCapture(
  service: "api" | "worker" | "reconcile",
  level: LogLevel = "info",
): LogCapture {
  const lines: string[] = [];
  let clockMs = 1000;
  const logger = createLogger({
    service,
    level,
    write: (line) => lines.push(line),
    nowIso: () => "2026-12-19T12:00:00.000Z",
    nowMs: () => clockMs,
  });
  return {
    lines,
    entries: () => lines.map((line) => JSON.parse(line) as LogEntry),
    setNowMs: (ms: number) => {
      clockMs = ms;
    },
    advanceMs: (delta: number) => {
      clockMs += delta;
    },
    logger,
  };
}

let activeClose: (() => Promise<void>) | null = null;

async function setupWithLogger(
  logLevel: LogLevel = "info",
  capture?: LogCapture,
): Promise<{ harness: Harness; apiLog: LogCapture }> {
  const apiLog = capture ?? createCapture("api", logLevel);
  const db = createPool(DB_URL);
  await db.query("drop schema public cascade; create schema public;");
  await migrate(db);
  const artifactDir = await mkdtemp(join(tmpdir(), "agentflow-obs-"));
  const arbiter = Keypair.random();
  const contractId = StrKey.encodeContract(Buffer.alloc(32, 9));
  const config = loadConfig({
    DATABASE_URL: DB_URL,
    ESCROW_CONTRACT_ID: contractId,
    ARBITER_ADDRESS: arbiter.publicKey(),
    ASSETS: JSON.stringify([
      { code: "XLM", contractId: StrKey.encodeContract(Buffer.alloc(32, 1)), decimals: 7 },
    ]),
    SEP10_SERVER_SECRET: Keypair.random().secret(),
    LOG_LEVEL: logLevel,
    ARTIFACT_DIR: artifactDir,
  });
  const chain = new FakeChain(contractId, Networks.TESTNET);
  const app = buildApp({ config, db, chain, logger: apiLog.logger });
  await app.ready();

  const harness: Harness = {
    app,
    db,
    chain,
    arbiter,
    artifactDir,
    async close() {
      await app.close();
      await db.end();
      await rm(artifactDir, { recursive: true, force: true });
    },
  };
  activeClose = harness.close;
  return { harness, apiLog };
}

afterEach(async () => {
  if (activeClose) {
    const close = activeClose;
    activeClose = null;
    await close();
  }
});

describe("observability helpers: trace id, redaction, and level filtering", () => {
  it("reuses valid x-trace-id headers and generates UUIDs for missing or invalid values", () => {
    expect(resolveTraceId("trace-abc_123.456")).toBe("trace-abc_123.456");
    expect(resolveTraceId("  req-98765432  ")).toBe("req-98765432");

    const generated1 = resolveTraceId(undefined);
    const generated2 = resolveTraceId("bad\r\ninjected");
    const generated3 = resolveTraceId("short");
    const generated4 = resolveTraceId("afk_secret_agent_key_123456");

    for (const id of [generated1, generated2, generated3, generated4]) {
      expect(id).toMatch(/^[0-9a-f-]{36}$/i);
    }
    expect(generated1).not.toBe(generated2);
  });

  it("redacts known secrets and drops unknown objects", () => {
    const stellarSecret = Keypair.random().secret();
    const cleaned = redactLogObject({
      event: "test_event",
      traceId: "trace-12345678",
      taskId: "task-1",
      authorization: "Bearer afs_super_secret_token_9999",
      cookie: "session=secret-cookie",
      signedXdr: "AAAAAgAAAABsigned-xdr-blob",
      secretKey: stellarSecret,
      unknownNested: { leaked: "user input" },
      counts: { checked: 3, finished: 2, secretCount: 99 },
    });

    expect(cleaned).toEqual({
      event: "test_event",
      traceId: "trace-12345678",
      taskId: "task-1",
      authorization: "[REDACTED]",
      cookie: "[REDACTED]",
      signedXdr: "[REDACTED]",
      secretKey: "[REDACTED]",
      counts: { checked: 3, finished: 2 },
    });
    expect("unknownNested" in cleaned).toBe(false);

    const scrubbed = sanitizeLogString(
      `Bearer afs_1234567890 key=${stellarSecret} postgres://u:pw@host/db afk_9876543210`,
    );
    expect(scrubbed).not.toContain("afs_1234567890");
    expect(scrubbed).not.toContain(stellarSecret);
    expect(scrubbed).not.toContain("u:pw@");
    expect(scrubbed).not.toContain("afk_9876543210");
  });

  it("filters log entries strictly by configured LOG_LEVEL", () => {
    const warnOnly = createCapture("api", "warn");
    warnOnly.logger.debug({ event: "d" }, "debug msg");
    warnOnly.logger.info({ event: "i" }, "info msg");
    warnOnly.logger.warn({ event: "w" }, "warn msg");
    warnOnly.logger.error({ event: "e" }, "error msg");
    expect(warnOnly.entries().map((e) => e.level)).toEqual(["warn", "error"]);

    const silent = createCapture("worker", "silent");
    silent.logger.error({ event: "e" }, "should not emit");
    silent.logger.fatal({ event: "f" }, "should not emit");
    expect(silent.lines).toEqual([]);
  });
});

describe("API request tracing and structured logs", () => {
  it("creates or reuses x-trace-id, logs one line per request with deterministic duration, and omits query strings and bodies", async () => {
    let clock = 500;
    const lines: string[] = [];
    const logger = createLogger({
      service: "api",
      level: "info",
      write: (line) => lines.push(line),
      nowIso: () => "2026-12-19T12:00:00.000Z",
      nowMs: () => {
        clock += 12.5;
        return clock;
      },
    });
    const capture: LogCapture = {
      lines,
      entries: () => lines.map((l) => JSON.parse(l) as LogEntry),
      setNowMs: (ms) => {
        clock = ms;
      },
      advanceMs: (d) => {
        clock += d;
      },
      logger,
    };

    const { harness } = await setupWithLogger("info", capture);
    const client = await signIn(harness);
    capture.lines.length = 0;

    // 1. Reused valid x-trace-id + query string omitted from route + real auth token & cookie never logged
    const res1 = await harness.app.inject({
      method: "GET",
      url: "/tasks?status=open&secretQuery=do-not-log-me",
      headers: {
        [TRACE_ID_HEADER]: "client-trace-0001",
        authorization: `Bearer ${client.token}`,
        cookie: "sid=secret_cookie_value",
      },
    });
    expect(res1.statusCode).toBe(200);
    expect(res1.headers[TRACE_ID_HEADER]).toBe("client-trace-0001");

    // 2. Generated x-trace-id when absent + request body never logged
    const res2 = await harness.app.inject({
      method: "POST",
      url: "/auth/challenge",
      payload: { address: Keypair.random().publicKey(), extra: "secret-body-marker" },
    });
    expect(res2.statusCode).toBe(200);
    const generatedTrace = res2.headers[TRACE_ID_HEADER];
    expect(typeof generatedTrace).toBe("string");
    expect(generatedTrace).toMatch(/^[0-9a-f-]{36}$/i);

    const requestEntries = capture.entries().filter((e) => e.event === "http_request");
    expect(requestEntries).toHaveLength(2);

    expect(requestEntries[0]).toEqual({
      time: "2026-12-19T12:00:00.000Z",
      level: "info",
      service: "api",
      event: "http_request",
      msg: "request completed",
      traceId: "client-trace-0001",
      method: "GET",
      route: "/tasks",
      status: 200,
      durationMs: 12.5,
    });
    expect(requestEntries[1]?.traceId).toBe(generatedTrace);
    expect(requestEntries[1]?.method).toBe("POST");
    expect(requestEntries[1]?.route).toBe("/auth/challenge");
    expect(requestEntries[1]?.status).toBe(200);
    expect(requestEntries[1]?.durationMs).toBe(12.5);

    const rawLogs = capture.lines.join("\n");
    expect(rawLogs).not.toContain("do-not-log-me");
    expect(rawLogs).not.toContain(client.token);
    expect(rawLogs).not.toContain("secret_cookie_value");
    expect(rawLogs).not.toContain("secret-body-marker");
  });

  it("logs stack and stable errorCode only on server for unhandled 500s while keeping client response generic", async () => {
    const { harness, apiLog } = await setupWithLogger("info");
    const leakedSecret = "afs_internal_secret_99887766";

    // Simulate a database failure on /health to trigger an unhandled 500.
    const originalQuery = harness.db.query.bind(harness.db);
    harness.db.query = (() => {
      throw new Error(`db boom with token ${leakedSecret}`);
    }) as typeof harness.db.query;

    try {
      const res = await harness.app.inject({
        method: "GET",
        url: "/health",
        headers: { [TRACE_ID_HEADER]: "trace-err-50001" },
      });
      expect(res.statusCode).toBe(500);
      expect(res.headers[TRACE_ID_HEADER]).toBe("trace-err-50001");
      expect(res.json()).toEqual({ error: { code: "INTERNAL", message: "internal error" } });
      expect(res.body).not.toContain("db boom");
      expect(res.body).not.toContain(leakedSecret);

      const errorEntry = apiLog.entries().find((e) => e.event === "unhandled_error");
      expect(errorEntry).toBeDefined();
      expect(errorEntry?.level).toBe("error");
      expect(errorEntry?.traceId).toBe("trace-err-50001");
      expect(errorEntry?.errorCode).toBe("INTERNAL");
      expect(errorEntry?.errorName).toBe("Error");
      expect(errorEntry?.stack).toContain("Error:");
      expect(errorEntry?.stack).not.toContain(leakedSecret);
    } finally {
      harness.db.query = originalQuery;
    }
  });

  it("propagates request x-trace-id into chain_ops and worker confirmation logs, and logs worker and reconcile summaries", async () => {
    const { harness, apiLog } = await setupWithLogger("info");
    const workerLog = createCapture("worker", "info");
    const reconcileLog = createCapture("reconcile", "info");

    const client = await signIn(harness);
    const created = await call(harness, "POST", "/tasks", client, taskBody());
    expect(created.status).toBe(201);
    const taskId = created.body.id as string;

    const fundTraceId = "trace-fund-end2end-01";
    const prepRes = await harness.app.inject({
      method: "POST",
      url: `/tasks/${taskId}/chain-ops`,
      headers: {
        authorization: `Bearer ${client.token}`,
        [TRACE_ID_HEADER]: fundTraceId,
      },
      payload: { action: "fund" },
    });
    expect(prepRes.statusCode).toBe(201);
    expect(prepRes.headers[TRACE_ID_HEADER]).toBe(fundTraceId);
    const op = prepRes.json() as { id: string; xdr: string };

    // Stored in chain_ops table for worker correlation.
    const { rows: opRows } = await harness.db.query<{ trace_id: string | null }>(
      "select trace_id from chain_ops where id = $1",
      [op.id],
    );
    expect(opRows[0]?.trace_id).toBe(fundTraceId);

    const signedXdr = sign(op.xdr, client.kp);
    const submitRes = await harness.app.inject({
      method: "POST",
      url: `/chain-ops/${op.id}/signed`,
      headers: {
        authorization: `Bearer ${client.token}`,
        [TRACE_ID_HEADER]: "trace-submit-step-02",
      },
      payload: { signedXdr },
    });
    expect(submitRes.statusCode).toBe(200);

    // Worker polls submitted op -> logs carry the stored originating traceId.
    workerLog.advanceMs(5);
    const pollCounts = await pollSubmittedOps({
      db: harness.db,
      chain: harness.chain,
      events: harness.chain,
      log: workerLog.logger,
      arbiterAddress: harness.arbiter.publicKey(),
    });
    expect(pollCounts).toEqual({ checked: 1, finished: 1 });

    await expirePreparedOps({
      db: harness.db,
      chain: harness.chain,
      log: workerLog.logger,
    });
    await indexEvents({
      db: harness.db,
      chain: harness.chain,
      events: harness.chain,
      log: workerLog.logger,
      arbiterAddress: harness.arbiter.publicKey(),
    });
    await reconcileTasks({
      db: harness.db,
      chain: harness.chain,
      log: workerLog.logger,
    });
    await reconcile({
      db: harness.db,
      chain: harness.chain,
      events: harness.chain,
      log: reconcileLog.logger,
    });

    // API chain op logs carry fundTraceId and never leak XDR or token.
    const preparedLog = apiLog.entries().find((e) => e.event === "chain_op_prepared");
    expect(preparedLog?.traceId).toBe(fundTraceId);
    expect(preparedLog?.opId).toBe(op.id);
    const submittedLog = apiLog.entries().find((e) => e.event === "chain_op_submitted");
    expect(submittedLog?.traceId).toBe(fundTraceId);

    // Worker op confirmation log carries the originating fundTraceId!
    const confirmedLog = workerLog.entries().find((e) => e.event === "chain_op_confirmed");
    expect(confirmedLog).toBeDefined();
    expect(confirmedLog?.service).toBe("worker");
    expect(confirmedLog?.traceId).toBe(fundTraceId);
    expect(confirmedLog?.opId).toBe(op.id);
    expect(confirmedLog?.taskId).toBe(taskId);
    expect(confirmedLog?.opStatus).toBe("confirmed");

    // Worker summary logs include job, counts, durationMs in the same JSON shape.
    const workerJobs = workerLog.entries().filter((e) => e.event === "worker_job");
    expect(workerJobs.map((j) => j.job)).toEqual([
      "poll_submitted_ops",
      "expire_prepared_ops",
      "index_events",
      "reconcile_tasks",
    ]);
    for (const jobEntry of workerJobs) {
      expect(jobEntry.time).toBe("2026-12-19T12:00:00.000Z");
      expect(jobEntry.service).toBe("worker");
      expect(typeof jobEntry.durationMs).toBe("number");
      expect(jobEntry.counts).toBeDefined();
      expect(typeof jobEntry.traceId).toBe("string");
    }

    // Reconcile uses the exact same structured JSON envelope.
    const reconcileDone = reconcileLog.entries().find((e) => e.event === "reconcile_done");
    expect(reconcileDone).toBeDefined();
    expect(reconcileDone?.service).toBe("reconcile");
    expect(reconcileDone?.job).toBe("reconcile");
    expect(reconcileDone?.counts).toBeDefined();
    expect(typeof reconcileDone?.durationMs).toBe("number");

    // Signed/unsigned XDR and session token never appear in any log stream.
    const allLogs = [...apiLog.lines, ...workerLog.lines, ...reconcileLog.lines].join("\n");
    expect(allLogs).not.toContain(signedXdr);
    expect(allLogs).not.toContain(op.xdr);
    expect(allLogs).not.toContain(client.token);
  });
});
