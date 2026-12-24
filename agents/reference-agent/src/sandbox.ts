/**
 * Runs an executor entry point in a separate, locked-down process or, when
 * selected for that executor, in an optional rootless container.
 *
 * The default process sandbox:
 *  - Node permission model: read-only access to the code directory, no file
 *    writes, no child processes, no worker threads, no native addons;
 *  - an empty environment, so the agent's API key and signing key are not
 *    visible to it;
 *  - a heap limit and a wall-clock timeout (the process is killed);
 *  - input on stdin and output on stdout, capped in size.
 * Node 22's permission model does not restrict network access; executors
 * shipped here never open connections.
 *
 * The optional container sandbox adds a rootless container (Podman by
 * default) with no network, a read-only filesystem, all capabilities dropped,
 * a non-root user, a read-only code mount, CPU/memory/PID limits, an empty
 * environment and the same Node permission model and timeout. A timeout or
 * oversized output force-removes the container.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const CODE_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/**
 * Returns true when this Node runtime supports the `--permission` flag.
 */
export function supportsNodePermissionModel(): boolean {
  if (process.allowedNodeEnvironmentFlags?.has("--permission")) return true;
  const [major = 0, minor = 0] = process.versions.node.split(".").map((n) => Number(n));
  return major > 22 || (major === 22 && minor >= 13);
}

/**
 * Kills a child process and, when spawned detached on POSIX, its entire
 * process group so grandchild processes cannot outlive a timed-out or
 * cancelled executor.
 */
export function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals = "SIGKILL"): void {
  const pid = child.pid;
  if (pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to direct child kill if the process group is already gone
      // or the child was not spawned as a process group leader.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process already exited.
  }
}

export type SandboxMode = "process" | "container";

export interface ContainerSandboxOptions {
  /** Rootless container runtime (default: `AGENT_CONTAINER_RUNTIME` or `podman`). */
  runtime?: string;
  /** Image with Node 22 running as uid 1000 (default: `AGENT_CONTAINER_IMAGE` or `node:22-alpine`). */
  image?: string;
  /** CPU limit in cores (default: 1). */
  cpus?: number;
  /** Memory limit in MiB (default: 256). */
  memoryMb?: number;
  /** Maximum processes/threads in the container (default: 64). */
  pidsLimit?: number;
}

export interface SandboxOptions {
  timeoutMs: number;
  maxHeapMb?: number;
  /** Isolation kind; defaults to the process sandbox. */
  mode?: SandboxMode;
  /** Container settings, used only when `mode` is `"container"`. */
  container?: ContainerSandboxOptions;
}

export const DEFAULT_CONTAINER_RUNTIME = "podman";
export const DEFAULT_CONTAINER_IMAGE = "node:22-alpine";
export const DEFAULT_CONTAINER_CPUS = 1;
export const DEFAULT_CONTAINER_MEMORY_MB = 256;
export const DEFAULT_CONTAINER_PIDS_LIMIT = 64;
const CONTAINER_NAME_PREFIX = "agentflow-sandbox-";
const CONTAINER_UID_GID = "1000:1000";

export class SandboxError extends Error {
  override name = "SandboxError";
  readonly kind: "timeout" | "crashed" | "invalid_output" | "task_error";
  constructor(kind: SandboxError["kind"], message: string) {
    super(message);
    this.kind = kind;
  }
}

function positiveNumber(value: unknown, fallback: number, name: string): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new SandboxError("crashed", `invalid container ${name}: ${String(value)}`);
  }
  return n;
}

function containerRuntime(container?: ContainerSandboxOptions): string {
  return container?.runtime || process.env.AGENT_CONTAINER_RUNTIME || DEFAULT_CONTAINER_RUNTIME;
}

/**
 * Builds the argument list for `runtime run`. Exported so the sandbox limits
 * can be checked without a container runtime.
 */
export function buildContainerRunArgs(entry: string, opts: SandboxOptions, name: string): string[] {
  const rel = relative(CODE_ROOT, entry);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new SandboxError("crashed", `executor entry ${entry} is outside CODE_ROOT`);
  }
  const container = opts.container ?? {};
  const cpus = positiveNumber(
    container.cpus ?? process.env.AGENT_CONTAINER_CPUS,
    DEFAULT_CONTAINER_CPUS,
    "cpus",
  );
  const memoryMb = positiveNumber(
    container.memoryMb ?? process.env.AGENT_CONTAINER_MEMORY_MB,
    DEFAULT_CONTAINER_MEMORY_MB,
    "memoryMb",
  );
  const pidsLimit = positiveNumber(container.pidsLimit, DEFAULT_CONTAINER_PIDS_LIMIT, "pidsLimit");
  const image = container.image || process.env.AGENT_CONTAINER_IMAGE || DEFAULT_CONTAINER_IMAGE;
  const target = `/app/${rel.split(sep).join("/")}`;

  return [
    "run",
    "--rm",
    "--interactive",
    `--name=${name}`,
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    `--user=${CONTAINER_UID_GID}`,
    `--cpus=${cpus}`,
    `--memory=${memoryMb}m`,
    `--memory-swap=${memoryMb}m`,
    `--pids-limit=${pidsLimit}`,
    `--volume=${CODE_ROOT.replace(/[\\/]+$/, "")}:/app:ro`,
    "--workdir=/app",
    image,
    "/usr/bin/env",
    "-i",
    "/usr/local/bin/node",
    "--permission",
    "--allow-fs-read=/app",
    `--max-old-space-size=${opts.maxHeapMb ?? 64}`,
    "--disable-warning=ExperimentalWarning",
    target,
  ];
}

function parseExecutorOutput(stdout: string, stderr: string, code: number | null): unknown {
  let parsed: { ok: boolean; result?: unknown; error?: string };
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new SandboxError(
      "crashed",
      `executor exited with code ${code}: ${stderr.trim().slice(0, 500)}`,
    );
  }
  if (!parsed.ok) throw new SandboxError("task_error", parsed.error ?? "task failed");
  return parsed.result;
}

export function runSandboxed(
  entry: string,
  input: unknown,
  opts: SandboxOptions,
): Promise<unknown> {
  if (opts.mode === "container") return runContainerSandboxed(entry, input, opts);
  return runProcessSandboxed(entry, input, opts);
}

function runProcessSandboxed(
  entry: string,
  input: unknown,
  opts: SandboxOptions,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--permission",
        `--allow-fs-read=${CODE_ROOT}`,
        `--max-old-space-size=${opts.maxHeapMb ?? 64}`,
        "--disable-warning=ExperimentalWarning",
        entry,
      ],
      { env: {}, stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new SandboxError("timeout", `execution exceeded ${opts.timeoutMs} ms`)));
    }, opts.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > MAX_OUTPUT_BYTES) {
        child.kill("SIGKILL");
        finish(() => reject(new SandboxError("invalid_output", "output too large")));
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    child.on("error", (e) => finish(() => reject(new SandboxError("crashed", e.message))));
    child.on("close", (code) =>
      finish(() => {
        try {
          resolve(parseExecutorOutput(stdout, stderr, code));
        } catch (e) {
          reject(e);
        }
      }),
    );
    child.stdin.end(JSON.stringify(input));
  });
}

function runContainerCommand(runtime: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn(runtime, args, { stdio: "ignore" });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, timeoutMs);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    child.on("error", done);
    child.on("close", done);
  });
}

async function forceRemoveContainer(runtime: string, name: string): Promise<void> {
  // Ask the runtime to kill PID 1 first; `rm -f` alone can wait out a stop
  // timeout when PID 1 does not handle SIGTERM (for example a blocked Node
  // event loop). Killing `rm` midway can leave the container behind, so we
  // retry the removal until the container is actually gone or the budget runs
  // out, instead of trusting a single command to finish.
  await runContainerCommand(runtime, ["kill", name], 3_000);
  const deadline = Date.now() + 8_000;
  for (;;) {
    await runContainerCommand(runtime, ["rm", "-f", name], 4_000);
    const ps = spawnSync(runtime, ["ps", "-a", "--format", "{{.Names}}"], {
      encoding: "utf8",
    });
    const leftovers = (ps.stdout ?? "")
      .split(/\r?\n/)
      .map((n) => n.trim())
      .filter((n) => n === name);
    if (leftovers.length === 0) return;
    if (Date.now() >= deadline) return;
    await new Promise((r) => setTimeout(r, 250));
  }
}

function runContainerSandboxed(
  entry: string,
  input: unknown,
  opts: SandboxOptions,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const runtime = containerRuntime(opts.container);
    const name = `${CONTAINER_NAME_PREFIX}${randomUUID()}`;
    const args = buildContainerRunArgs(entry, opts, name);
    const child = spawn(runtime, args, {
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let stopping = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const terminate = (kind: SandboxError["kind"], message: string) => {
      if (stopping || settled) return;
      stopping = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      void forceRemoveContainer(runtime, name).finally(() =>
        finish(() => reject(new SandboxError(kind, message))),
      );
    };
    const timer = setTimeout(
      () => terminate("timeout", `execution exceeded ${opts.timeoutMs} ms`),
      opts.timeoutMs,
    );

    child.stdout.on("data", (chunk: Buffer) => {
      if (stopping) return;
      stdout += chunk.toString("utf8");
      if (stdout.length > MAX_OUTPUT_BYTES) terminate("invalid_output", "output too large");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    child.on("error", (e) => {
      if (stopping) return;
      finish(() => reject(new SandboxError("crashed", e.message)));
    });
    child.on("close", (code) => {
      if (stopping) return;
      finish(() => {
        try {
          resolve(parseExecutorOutput(stdout, stderr, code));
        } catch (e) {
          reject(e);
        }
      });
    });
    child.stdin.end(JSON.stringify(input));
  });
}
