// Tries to escape the container sandbox: writes, spawns a process and opens
// a network connection. Reports what happened for each attempt.
import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const r: Record<string, unknown> = {};
const attempt = async (name: string, fn: () => unknown) => {
  try {
    await fn();
    r[name] = "ALLOWED";
  } catch (e) {
    r[name] = (e as { code?: string }).code ?? String(e);
  }
};

await attempt("write", () => writeFileSync("/tmp/agentflow-probe", "x"));
await attempt("spawn", () => execSync("true"));
await attempt("network", () => fetch("http://1.1.1.1", { signal: AbortSignal.timeout(1_500) }));
r.envKeys = Object.keys(process.env).length;
process.stdout.write(JSON.stringify({ ok: true, result: r }));
