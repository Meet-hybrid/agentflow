/**
 * Command-line options for the reference agent.
 *
 * Supported options:
 *   --concurrency N            maximum number of tasks running at once (default 1)
 *   --shutdown-timeout-ms MS   how long shutdown waits for running tasks (default 30000)
 *
 * Environment variables AGENT_CONCURRENCY and AGENT_SHUTDOWN_TIMEOUT_MS are
 * used when the matching option is not given. Options win over env values.
 */
export interface CliOptions {
  command: "run" | "once";
  concurrency: number;
  shutdownTimeoutMs: number;
}

const DEFAULT_CONCURRENCY = 1;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;

/** Parses a positive integer from a string. */
export function parsePositiveInt(value: string, name: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new RangeError(`${name} must be a positive integer, got "${value}"`);
  }
  return n;
}

function parseOptionalEnv(value: string | undefined, name: string): number | undefined {
  if (value === undefined || value === "") return undefined;
  return parsePositiveInt(value, name);
}

/** Parses the command line and environment into validated agent options. */
export function parseCliOptions(
  argv: string[],
  env: Record<string, string | undefined>,
): CliOptions {
  let command: string | undefined;
  let flagConcurrency: string | undefined;
  let flagShutdownTimeout: string | undefined;

  const readValue = (
    arg: string,
    name: string,
    index: number,
  ): { value: string; index: number } => {
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      const value = arg.slice(eq + 1);
      if (!value) throw new RangeError(`${name} requires a value`);
      return { value, index };
    }
    const value = argv[index + 1];
    if (value === undefined || value === "") {
      throw new RangeError(`${name} requires a value`);
    }
    return { value, index: index + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--concurrency" || arg.startsWith("--concurrency=")) {
      const parsed = readValue(arg, "--concurrency", i);
      flagConcurrency = parsed.value;
      i = parsed.index;
    } else if (arg === "--shutdown-timeout-ms" || arg.startsWith("--shutdown-timeout-ms=")) {
      const parsed = readValue(arg, "--shutdown-timeout-ms", i);
      flagShutdownTimeout = parsed.value;
      i = parsed.index;
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option ${arg}`);
    } else if (!command) {
      command = arg;
    } else {
      throw new Error(`unexpected argument ${arg}`);
    }
  }

  if (command !== undefined && command !== "run" && command !== "once") {
    throw new Error(`unknown command ${command}; use run or once`);
  }

  const concurrency =
    flagConcurrency !== undefined
      ? parsePositiveInt(flagConcurrency, "--concurrency")
      : (parseOptionalEnv(env.AGENT_CONCURRENCY, "AGENT_CONCURRENCY") ?? DEFAULT_CONCURRENCY);

  const shutdownTimeoutMs =
    flagShutdownTimeout !== undefined
      ? parsePositiveInt(flagShutdownTimeout, "--shutdown-timeout-ms")
      : (parseOptionalEnv(env.AGENT_SHUTDOWN_TIMEOUT_MS, "AGENT_SHUTDOWN_TIMEOUT_MS") ??
        DEFAULT_SHUTDOWN_TIMEOUT_MS);

  return {
    command: command ?? "run",
    concurrency,
    shutdownTimeoutMs,
  };
}
