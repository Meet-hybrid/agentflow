import { vaultReader } from "../services/secretsManager.ts";
import { migrate, rollback } from "./migrate.ts";
import { createPool } from "./pool.ts";

const vault = vaultReader(process.env);
const url = vault ? await vault.database() : process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}

const [command = "up", ...args] = process.argv.slice(2);
const all = args.includes("--all");
let steps = 1;
const stepsArg = args.find((a) => a === "--steps" || a.startsWith("--steps="));
if (stepsArg !== undefined) {
  const raw = stepsArg.includes("=")
    ? stepsArg.slice(stepsArg.indexOf("=") + 1)
    : args[args.indexOf(stepsArg) + 1];
  steps = Number(raw);
  if (!Number.isInteger(steps) || steps < 1) {
    console.error("--steps must be a positive integer");
    process.exit(1);
  }
}

const db = createPool(url);
try {
  if (command === "up") {
    const applied = await migrate(db);
    console.log(applied.length ? `applied: ${applied.join(", ")}` : "database is up to date");
  } else if (command === "down" || command === "rollback") {
    const reverted = await rollback(db, { all, steps });
    console.log(
      reverted.length ? `rolled back: ${reverted.join(", ")}` : "no migrations to roll back",
    );
  } else {
    console.error("usage: migrate-cli [up|down|rollback] [--all] [--steps N]");
    process.exitCode = 2;
  }
} finally {
  await db.end();
}
