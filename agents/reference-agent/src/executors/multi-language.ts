/**
 * Multi-language executor (`code-task`) supporting Go and Rust (in addition to
 * JavaScript and Python) with static safety checks, resource limits, and
 * sandboxed execution.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODE_TASK,
  type CodeTaskOutput,
  type CodeTaskSpec,
  codeTaskSpecSchema,
  detectTaskLanguage,
  hashJson,
  type TaskLanguage,
} from "@agentflow/shared";
import { DEFAULT_CONTAINER_CPUS, DEFAULT_CONTAINER_MEMORY_MB, SandboxError } from "../sandbox.ts";
import type { ExecutionResult, ExecutorSandboxOptions, TaskExecutor } from "./index.ts";

export interface LanguageExecutionInput {
  language: TaskLanguage;
  code: string;
  stdin: string;
  timeoutMs: number;
  memoryMb?: number;
  cpus?: number;
}

export interface LanguageExecutionOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
}

export type LanguageRunner = (input: LanguageExecutionInput) => Promise<LanguageExecutionOutput>;

const UNSAFE_PATTERNS: Record<TaskLanguage, Array<{ pattern: RegExp; reason: string }>> = {
  go: [
    { pattern: /"net(?:\/[^"]*)?"/, reason: "network packages (net/*) are blocked in sandbox" },
    { pattern: /"os\/exec"/, reason: "process execution (os/exec) is blocked in sandbox" },
    {
      pattern: /\bos\.(?:Open|Create|WriteFile|Remove|Mkdir)/,
      reason: "filesystem writes/reads (os.*) are blocked in sandbox",
    },
  ],
  rust: [
    { pattern: /\bstd::net\b/, reason: "network access (std::net) is blocked in sandbox" },
    { pattern: /\bstd::fs\b/, reason: "filesystem access (std::fs) is blocked in sandbox" },
    {
      pattern: /\bstd::process\b/,
      reason: "process spawning (std::process) is blocked in sandbox",
    },
    { pattern: /\bunsafe\b/, reason: "unsafe blocks are not allowed in sandbox" },
  ],
  python: [
    {
      pattern: /\bimport\s+(?:socket|urllib|requests|subprocess)\b/,
      reason: "network/subprocess modules are blocked",
    },
    { pattern: /\bopen\s*\(/, reason: "filesystem open() is blocked" },
  ],
  javascript: [
    {
      pattern: /\b(?:child_process|node:fs|node:net|node:http|fetch)\b/,
      reason: "network/filesystem/process APIs are blocked",
    },
  ],
};

/**
 * Checks source code for disallowed filesystem, network, or process APIs
 * before executing it in the sandbox.
 */
export function checkCodeSafety(language: TaskLanguage, code: string): string[] {
  const violations: string[] = [];
  for (const rule of UNSAFE_PATTERNS[language]) {
    if (rule.pattern.test(code)) {
      violations.push(rule.reason);
    }
  }
  return violations;
}

export function buildLanguageSandboxCommand(
  language: TaskLanguage,
  sourcePath: string,
  limits: { memoryMb?: number; cpus?: number; mode?: "process" | "container" } = {},
): { command: string; args: string[] } {
  const memoryMb = limits.memoryMb ?? DEFAULT_CONTAINER_MEMORY_MB;
  const cpus = limits.cpus ?? DEFAULT_CONTAINER_CPUS;

  if (limits.mode === "container") {
    const image =
      language === "go"
        ? "golang:1.23-alpine"
        : language === "rust"
          ? "rust:1.83-alpine"
          : language === "python"
            ? "python:3.12-alpine"
            : "node:22-alpine";
    const innerCmd =
      language === "go"
        ? `go run /work/main.go`
        : language === "rust"
          ? `rustc /work/main.rs -O -o /tmp/app && /tmp/app`
          : language === "python"
            ? `python3 /work/main.py`
            : `node --permission --allow-fs-read=/work /work/main.mjs`;
    return {
      command: process.env.AGENT_CONTAINER_RUNTIME || "podman",
      args: [
        "run",
        "--rm",
        "--interactive",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges:true",
        `--cpus=${cpus}`,
        `--memory=${memoryMb}m`,
        `--pids-limit=64`,
        `--volume=${sourcePath}:/work/${sourceFilename(language)}:ro`,
        image,
        "sh",
        "-c",
        innerCmd,
      ],
    };
  }

  switch (language) {
    case "go":
      return { command: "go", args: ["run", sourcePath] };
    case "rust":
      return {
        command: "sh",
        args: ["-c", `rustc "${sourcePath}" -o "${sourcePath}.bin" && "${sourcePath}.bin"`],
      };
    case "python":
      return { command: "python3", args: ["-I", sourcePath] };
    case "javascript":
      return {
        command: process.execPath,
        args: ["--permission", `--allow-fs-read=${sourcePath}`, sourcePath],
      };
  }
}

function sourceFilename(language: TaskLanguage): string {
  switch (language) {
    case "go":
      return "main.go";
    case "rust":
      return "main.rs";
    case "python":
      return "main.py";
    case "javascript":
      return "main.mjs";
  }
}

export async function runLanguageSandboxed(
  input: LanguageExecutionInput,
  sandbox: ExecutorSandboxOptions = {},
): Promise<LanguageExecutionOutput> {
  const violations = checkCodeSafety(input.language, input.code);
  if (violations.length > 0) {
    throw new SandboxError("task_error", `unsafe ${input.language} code: ${violations.join("; ")}`);
  }

  const workDir = await mkdtemp(join(tmpdir(), `agentflow-${input.language}-`));
  const sourcePath = join(workDir, sourceFilename(input.language));
  await writeFile(sourcePath, input.code, "utf8");

  const { command, args } = buildLanguageSandboxCommand(input.language, sourcePath, {
    memoryMb: input.memoryMb,
    cpus: input.cpus,
    mode: sandbox.mode,
  });

  const started = Date.now();
  try {
    return await new Promise<LanguageExecutionOutput>((resolve, reject) => {
      const child = spawn(command, args, {
        env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, input.timeoutMs);

      child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(new SandboxError("crashed", err.message));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (timedOut) {
          reject(new SandboxError("timeout", `execution exceeded ${input.timeoutMs}ms`));
          return;
        }
        resolve({
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          exitCode: code ?? 1,
          durationMs: Date.now() - started,
        });
      });

      child.stdin.end(input.stdin);
    });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export interface MultiLanguageExecutorOptions {
  sandbox?: ExecutorSandboxOptions;
  runner?: LanguageRunner;
  /** Default solution source code provider or template for tests/dry-runs. */
  resolveCode?: (spec: CodeTaskSpec) => Promise<string> | string;
}

export function multiLanguageExecutor(opts: MultiLanguageExecutorOptions = {}): TaskExecutor {
  const sandbox = opts.sandbox ?? {};
  const runner: LanguageRunner = opts.runner ?? ((input) => runLanguageSandboxed(input, sandbox));

  return {
    taskType: CODE_TASK,
    id: "agentflow-reference/code-task@1",
    description: "executes Go, Rust, Python, and JavaScript tasks in a resource-limited sandbox",
    verifiedClaim: "passes every test case in the multi-language sandbox",

    evaluate(spec) {
      const parsed = codeTaskSpecSchema.safeParse(spec);
      if (!parsed.success) {
        return {
          accept: false,
          reasons: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
        };
      }
      const detected = detectTaskLanguage({ language: parsed.data.language });
      if (!detected) {
        return { accept: false, reasons: [`unsupported language: ${parsed.data.language}`] };
      }
      return { accept: true, reasons: [] };
    },

    async execute(spec, { timeoutMs }): Promise<ExecutionResult> {
      const parsed = codeTaskSpecSchema.parse(spec);
      const code = opts.resolveCode ? await opts.resolveCode(parsed) : parsed.prompt;
      const violations = checkCodeSafety(parsed.language, code);
      if (violations.length > 0) {
        throw new SandboxError(
          "task_error",
          `unsafe ${parsed.language} code: ${violations.join("; ")}`,
        );
      }

      const started = new Date();
      let lastResult: LanguageExecutionOutput = {
        stdout: "",
        stderr: "",
        exitCode: 0,
        durationMs: 0,
      };

      for (const testCase of parsed.tests) {
        lastResult = await runner({
          language: parsed.language,
          code,
          stdin: testCase.stdin,
          timeoutMs,
          memoryMb: sandbox.container?.memoryMb,
          cpus: sandbox.container?.cpus,
        });
        if (
          lastResult.exitCode !== 0 ||
          lastResult.stdout.trim() !== testCase.expectedStdout.trim()
        ) {
          throw new SandboxError(
            "task_error",
            `test "${testCase.name}" failed: expected ${JSON.stringify(testCase.expectedStdout)}, got ${JSON.stringify(lastResult.stdout)}`,
          );
        }
      }

      const output: CodeTaskOutput = {
        language: parsed.language,
        code,
        stdout: lastResult.stdout,
        exitCode: lastResult.exitCode,
      };
      const finished = new Date();
      return {
        output,
        evidence: {
          executor: this.id,
          specSha256: await hashJson(parsed),
          outputSha256: await hashJson(output),
          startedAt: started.toISOString(),
          finishedAt: finished.toISOString(),
          durationMs: finished.getTime() - started.getTime(),
        },
      };
    },

    summarize(output) {
      const out = output as Partial<CodeTaskOutput>;
      return `executed ${out.language ?? "code"} task (exit ${out.exitCode ?? 0})`;
    },
  };
}
