#!/usr/bin/env node
/**
 * Starts the @agentflow/api and @agentflow/web dev servers together with
 * prefixed output and tears down both process trees cleanly on Ctrl-C / SIGTERM.
 *
 * Usage:
 *   pnpm dev
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export interface ServiceSpec {
  name: string;
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_SERVICES: ServiceSpec[] = [
  { name: "api", command: "pnpm", args: ["--filter", "@agentflow/api", "dev"] },
  { name: "web", command: "pnpm", args: ["--filter", "@agentflow/web", "dev"] },
];

const SHUTDOWN_GRACE_MS = 5_000;

export function formatPrefixedLine(name: string, line: string): string {
  return `[${name}] ${line}\n`;
}

function signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    // Detached children own their own process group on POSIX; negative PID kills
    // pnpm and all grandchildren (node --watch, vite) so no orphans remain.
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already exited.
    }
  }
}

export function runDev(
  services: ServiceSpec[] = DEFAULT_SERVICES,
  io: { stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream } = {
    stdout: process.stdout,
    stderr: process.stderr,
  },
): Promise<number> {
  return new Promise((resolve) => {
    const children: { name: string; proc: ChildProcess }[] = [];
    let shuttingDown = false;
    let exitCode = 0;
    let remaining = services.length;
    let killTimer: NodeJS.Timeout | undefined;

    const cleanupSignals = () => {
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
      if (killTimer) clearTimeout(killTimer);
    };

    const shutdown = (reason: string, code: number, signal: NodeJS.Signals = "SIGTERM") => {
      if (shuttingDown) return;
      shuttingDown = true;
      exitCode = code;
      io.stdout.write(formatPrefixedLine("dev", `${reason}; stopping services...`));
      for (const { proc } of children) {
        signalProcessTree(proc, signal);
      }
      killTimer = setTimeout(() => {
        for (const { proc } of children) {
          signalProcessTree(proc, "SIGKILL");
        }
      }, SHUTDOWN_GRACE_MS);
      killTimer.unref();
    };

    const onSigInt = () => shutdown("Received SIGINT", 0, "SIGINT");
    const onSigTerm = () => shutdown("Received SIGTERM", 0, "SIGTERM");
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);

    const pipeLines = (
      stream: NodeJS.ReadableStream | null,
      name: string,
      target: NodeJS.WritableStream,
    ) => {
      if (!stream) return;
      const rl = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
      rl.on("line", (line) => {
        target.write(formatPrefixedLine(name, line));
      });
    };

    for (const svc of services) {
      const proc = spawn(svc.command, svc.args, {
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ...svc.env },
      });
      children.push({ name: svc.name, proc });

      pipeLines(proc.stdout, svc.name, io.stdout);
      pipeLines(proc.stderr, svc.name, io.stderr);

      proc.on("error", (err) => {
        io.stderr.write(formatPrefixedLine(svc.name, `failed to start: ${err.message}`));
        shutdown(`${svc.name} failed to start`, 1);
      });

      proc.on("close", (code, sig) => {
        remaining -= 1;
        if (!shuttingDown) {
          const detail = sig ? `signal ${sig}` : `exit code ${code ?? 0}`;
          shutdown(`${svc.name} exited (${detail})`, code ?? 1);
        }
        if (remaining === 0) {
          cleanupSignals();
          resolve(exitCode);
        }
      });
    }
  });
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  runDev().then((code) => {
    process.exit(code);
  });
}
