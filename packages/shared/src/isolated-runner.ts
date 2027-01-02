import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const CODE_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

export interface IsolatedOptions {
  timeoutMs: number;
}

/**
 * Runs a worker script in a separate Node process with an empty environment
 * and read-only access to the code, killed after `timeoutMs`. The worker reads
 * {spec} on stdin and writes {ok, result} or {ok: false, error} on stdout.
 */
export function runIsolated<Result extends object>(
  worker: string,
  spec: unknown,
  opts: IsolatedOptions,
): Promise<Result | { error: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        "--permission",
        `--allow-fs-read=${CODE_ROOT}`,
        "--max-old-space-size=64",
        "--disable-warning=ExperimentalWarning",
        worker,
      ],
      { env: {}, stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (value: Result | { error: string }) => {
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
          | { ok: true; result: Result }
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
