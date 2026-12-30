import { spawn } from "node:child_process";
import { SandboxError } from "./sandbox.ts";

const MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;

export interface PythonSandboxOptions {
  timeoutMs: number;
}

export function runPythonSandboxed(
  code: string,
  { timeoutMs }: PythonSandboxOptions,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  if (process.platform !== "linux") {
    return Promise.reject(
      new SandboxError("task_error", "Python execution requires Linux with bubblewrap and prlimit"),
    );
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) {
    return Promise.reject(new SandboxError("task_error", "invalid Python execution timeout"));
  }

  const cpuSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  const sandboxArgs = [
    "--die-with-parent",
    "--new-session",
    "--unshare-all",
    "--clearenv",
    "--setenv",
    "PATH",
    "/usr/bin",
    "--setenv",
    "HOME",
    "/tmp",
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind",
    "/lib",
    "/lib",
    "--ro-bind",
    "/lib64",
    "/lib64",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--size",
    "16777216",
    "--tmpfs",
    "/tmp",
    "--chdir",
    "/tmp",
    "--remount-ro",
    "/",
    "--",
    // Set inside the sandbox's own user namespace. Outside it, the limit counts
    // every process the user already runs, and Bubblewrap could not start.
    "/usr/bin/prlimit",
    "--nproc=16",
    "--",
    "/usr/bin/python3",
    "-I",
    "-S",
    "-B",
    "-c",
    code,
  ];

  return new Promise((resolve, reject) => {
    const child = spawn(
      "prlimit",
      [
        `--as=${MEMORY_LIMIT_BYTES}`,
        `--cpu=${cpuSeconds}`,
        "--fsize=1048576",
        "--nofile=64",
        "--",
        "bwrap",
        ...sandboxArgs,
      ],
      { env: {}, stdio: ["ignore", "pipe", "pipe"], detached: true },
    );
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const stop = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      stop();
      finish(() =>
        reject(new SandboxError("timeout", `Python execution exceeded ${timeoutMs} ms`)),
      );
    }, timeoutMs);

    const collect = (target: Buffer[], chunk: Buffer) => {
      if (settled) return;
      outputBytes += chunk.length;
      if (outputBytes > MAX_OUTPUT_BYTES) {
        stop();
        finish(() => reject(new SandboxError("invalid_output", "Python output exceeded 1 MiB")));
        return;
      }
      target.push(chunk);
    };
    child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk));
    child.on("error", (error) =>
      finish(() =>
        reject(
          new SandboxError(
            "crashed",
            `Python sandbox could not start (requires prlimit and bubblewrap): ${error.message}`,
          ),
        ),
      ),
    );
    child.on("close", (code, signal) =>
      finish(() => {
        const stderrText = Buffer.concat(stderr).toString("utf8");
        if (code === null) {
          const kind = signal === "SIGKILL" || signal === "SIGXCPU" ? "task_error" : "crashed";
          reject(
            new SandboxError(
              kind,
              `Python execution was terminated by ${signal ?? "an unknown signal"}`,
            ),
          );
          return;
        }
        if (code === 127 && /^(prlimit|bwrap):/.test(stderrText)) {
          reject(
            new SandboxError("crashed", `Python sandbox failed to start: ${stderrText.trim()}`),
          );
          return;
        }
        if (code !== 0 && stderrText.startsWith("bwrap:")) {
          reject(
            new SandboxError("crashed", `Python sandbox failed to start: ${stderrText.trim()}`),
          );
          return;
        }
        resolve({
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: stderrText,
          exitCode: code,
        });
      }),
    );
  });
}
