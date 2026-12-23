/**
 * Starts the real API and worker against Postgres with the in-memory fake
 * chain, for the Playwright browser suite in apps/web. Test-only: never used
 * in production.
 */
import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { buildApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { migrate } from "../src/db/migrate.ts";
import { createPool } from "../src/db/pool.ts";
import { startWorker } from "../src/worker.ts";
import { FakeChain } from "./fake-chain.ts";

const DB_URL =
  process.env.AGENTFLOW_TEST_DATABASE_URL ??
  "postgres://agentflow:agentflow-dev@127.0.0.1:55432/agentflow_test";
const PORT = Number(process.env.E2E_API_PORT ?? 8790);
const PASS = "AgentFlow Browser E2E ; local fixtures only";
const STATE_FILE = process.env.E2E_STATE_FILE ?? join(tmpdir(), "agentflow-browser-e2e-state.json");

const admin = createPool(DB_URL);
const schema = `browser_e2e_${randomUUID().replaceAll("-", "")}`;
const dbUrl = new URL(DB_URL);
dbUrl.searchParams.set("options", `-c search_path=${schema}`);
const db = createPool(dbUrl.href);
await admin.query(`create schema "${schema}"`);

async function cleanup() {
  await db.end();
  try {
    await admin.query(`drop schema "${schema}" cascade`);
  } finally {
    await admin.end();
    await rm(STATE_FILE, { force: true });
  }
}
try {
  await migrate(db);
} catch (error) {
  await cleanup();
  throw error;
}

const arbiter = Keypair.random();
const contractId = StrKey.encodeContract(Buffer.alloc(32, 9));
const xlm = StrKey.encodeContract(Buffer.alloc(32, 1));
const config = loadConfig({
  DATABASE_URL: DB_URL,
  STELLAR_NETWORK_PASSPHRASE: PASS,
  ESCROW_CONTRACT_ID: contractId,
  ARBITER_ADDRESS: arbiter.publicKey(),
  ASSETS: JSON.stringify([{ code: "XLM", contractId: xlm, decimals: 7 }]),
  SEP10_SERVER_SECRET: Keypair.random().secret(),
  LOG_LEVEL: "warn",
  HOST: "127.0.0.1",
  PORT: String(PORT),
  WEB_ORIGIN: process.env.E2E_WEB_ORIGIN ?? "http://127.0.0.1:5173",
});

const chain = new FakeChain(contractId, PASS);
const app = buildApp({ config, db, chain });
const log = {
  info() {},
  warn: (obj: unknown) => console.warn("worker:", obj),
  error: (obj: unknown) => console.error("worker:", obj),
};
const stopWorker = startWorker({ db, chain, log }, 100);

// The arbiter key is generated for this run only and shared with the tests
// through a temporary file outside the repository.
await writeFile(STATE_FILE, JSON.stringify({ arbiterSecret: arbiter.secret() }), { mode: 0o600 });
try {
  await app.listen({ port: PORT, host: "127.0.0.1" });
} catch (error) {
  stopWorker();
  await cleanup();
  throw error;
}

const shutdown = async () => {
  stopWorker();
  await app.close();
  await cleanup();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
