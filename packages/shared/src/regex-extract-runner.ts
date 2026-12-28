import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { RegexExtractSpec } from "./regex-extract.ts";

const WORKER = fileURLToPath(new URL("./regex-extract-worker.ts", import.meta.url));
const CODE_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

export interface RegexExtractIsolatedOptions {
  timeoutMs: number;
}

/**
 * Runs `runRegexExtract` in a separate Node process with an empty environment
 * and read-only access to the code, killed after `timeoutMs`.
 */
export function runRegexExtractIsolated(
  spec: RegexExtractSpec,
  opts: RegexExtractIsolatedOptions,
): Promise<{ matches: string[] } | { error: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        "--permission",
        `--allow-fs-read=${CODE_ROOT}`,
        "--max-old-space-size=64",
        "--disable-warning=ExperimentalWarning",
        WORKER,
      ],
      { env: {}, stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (value: { matches: string[] } | { error: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ error: `time limit exceeded: did not finish within ${opts.timeoutMs} ms` });
    }, opts.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    child.on("error", (e) => finish({ error: `could not start runner: ${e.message}` }));
    child.on("close", () => {
      try {
        const parsed = JSON.parse(stdout) as
          | { ok: true; result: { matches: string[] } }
          | { ok: false; error: string };
        if (parsed.ok) finish(parsed.result);
        else finish({ error: parsed.error });
      } catch {
        finish({ error: `runner exited: ${stderr.trim().slice(0, 300)}` });
      }
    });
    // A killed child closes its stdin early; the close handler reports it.
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ spec }));
  });
}
