/**
 * Runs `js-function` submissions in a container (#214).
 *
 * Node 22 cannot stop the child process that `runJsFunctionTestsIsolated`
 * starts from opening a network connection. This runner starts the same
 * worker inside a container that has no network at all, a read-only root
 * file system, no capabilities, and CPU, memory and process limits, and kills
 * the container when the time limit passes. The report has the same shape, so
 * callers can use either runner.
 *
 * Node-only entry point (`@agentflow/shared/js-function-container`).
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { JsFunctionSpec, JsTestReport } from "./js-function.ts";
import { type IsolatedOptions, runJsFunctionWorker } from "./js-function-runner.ts";

export interface ContainerOptions {
  /** Image built from `services/executor/Dockerfile`. */
  image: string;
  /** Container CLI, `docker` by default; `podman` works the same way. */
  cli?: string;
  memoryMb?: number;
  cpus?: number;
  pids?: number;
}

export const DEFAULT_CONTAINER_LIMITS = { memoryMb: 128, cpus: 1, pids: 32 } as const;

/** Container names are `agentflow-exec-` plus hex, so they are safe to pass to the CLI. */
export function containerName(): string {
  return `agentflow-exec-${randomBytes(8).toString("hex")}`;
}

/**
 * Arguments for `docker run`. Every restriction is explicit rather than left
 * to defaults: no network (not even loopback to the host), a read-only root,
 * a small non-executable scratch space, no capabilities, no privilege gain,
 * an unprivileged user, and limits on memory (swap included), CPU and
 * processes.
 */
export function containerRunArgs(opts: ContainerOptions, name: string): string[] {
  const memoryMb = opts.memoryMb ?? DEFAULT_CONTAINER_LIMITS.memoryMb;
  const cpus = opts.cpus ?? DEFAULT_CONTAINER_LIMITS.cpus;
  const pids = opts.pids ?? DEFAULT_CONTAINER_LIMITS.pids;
  return [
    "run",
    "--rm",
    "--interactive",
    "--name",
    name,
    "--network",
    "none",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=16m",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--user",
    "65534:65534",
    "--memory",
    `${memoryMb}m`,
    "--memory-swap",
    `${memoryMb}m`,
    "--cpus",
    String(cpus),
    "--pids-limit",
    String(pids),
    opts.image,
  ];
}

/** Environment the container CLI needs to find its daemon; nothing else is passed on. */
function cliEnv(): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" };
  for (const key of ["HOME", "DOCKER_HOST", "DOCKER_CONFIG", "XDG_RUNTIME_DIR"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

export function runJsFunctionTestsInContainer(
  spec: JsFunctionSpec,
  code: string,
  opts: IsolatedOptions & { container: ContainerOptions },
): Promise<JsTestReport> {
  const cli = opts.container.cli ?? "docker";
  const name = containerName();
  return runJsFunctionWorker(
    {
      command: cli,
      args: containerRunArgs(opts.container, name),
      env: cliEnv(),
      // Killing the CLI client does not stop the container, so remove it.
      onTimeout: () => {
        const rm = spawn(cli, ["rm", "--force", name], { env: cliEnv(), stdio: "ignore" });
        rm.on("error", () => {});
      },
    },
    spec,
    code,
    opts,
  );
}
