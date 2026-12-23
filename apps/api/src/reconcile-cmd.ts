/**
 * CLI entry point: pnpm --filter @agentflow/api reconcile
 *
 * Usage:
 *   pnpm --filter @agentflow/api reconcile [--start-ledger N] [--fix]
 *
 * Options:
 *   --start-ledger N   First ledger to scan (default: 1000 ledgers before tip)
 *   --fix              Update the database to match the chain (default: report only)
 */
import { loadWorkerConfig } from "./config.ts";
import { migrate } from "./db/migrate.ts";
import { createPool } from "./db/pool.ts";
import { stellarGateway } from "./gateway.ts";
import { reconcile } from "./reconcile.ts";

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);

function flag(name: string): boolean {
  return args.includes(name);
}

function option(name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx !== -1 ? args[idx + 1] : undefined;
}

if (flag("--help") || flag("-h")) {
  console.log(
    [
      "Usage: pnpm --filter @agentflow/api reconcile [options]",
      "",
      "Replays escrow events and reports (or repairs) database / chain differences.",
      "",
      "Options:",
      "  --start-ledger N   First ledger to scan (default: 1000 ledgers before the current tip)",
      "  --fix              Update the database to match the chain (default: report only)",
      "  --help             Show this message",
    ].join("\n"),
  );
  process.exit(0);
}

const fix = flag("--fix");
const startLedgerRaw = option("--start-ledger");
const startLedger = startLedgerRaw !== undefined ? Number(startLedgerRaw) : undefined;

if (startLedger !== undefined && (!Number.isInteger(startLedger) || startLedger < 1)) {
  console.error("--start-ledger must be a positive integer");
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------
const line =
  (level: string) =>
  (obj: unknown, msg?: string): void => {
    console.log(
      JSON.stringify({
        level,
        time: Date.now(),
        msg,
        ...(typeof obj === "object" && obj !== null ? obj : { data: obj }),
      }),
    );
  };
const log = { info: line("info"), warn: line("warn"), error: line("error") };

const config = await loadWorkerConfig();
const db = createPool(config.DATABASE_URL);
await migrate(db);

const gateway = stellarGateway(config);

let exitCode = 0;

try {
  const result = await reconcile(
    { db, chain: gateway, events: gateway.client, log },
    { startLedger, fix },
  );

  if (result.differences.length === 0) {
    console.log("✓ No differences found.");
  } else {
    console.log(
      `\n${fix ? "Fixed" : "Found"} ${result.differences.length} difference(s) across ${result.tasksChecked} task(s):\n`,
    );
    for (const d of result.differences) {
      if (d.field === "missing") {
        console.log(`  onchain=${d.onchainId}  MISSING from database`);
      } else {
        console.log(
          `  taskId=${d.taskId}  onchain=${d.onchainId}  field=${d.field}  db=${String(d.dbValue)}  chain=${String(d.chainValue)}`,
        );
      }
    }
    if (!fix) {
      console.log("\nRun with --fix to repair these differences.");
      exitCode = 1;
    }
  }
} catch (e) {
  console.error("reconcile failed:", String(e));
  exitCode = 2;
} finally {
  await db.end();
}

process.exit(exitCode);
