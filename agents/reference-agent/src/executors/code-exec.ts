import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CodeExecOutput,
  type CodeExecSpec,
  codeExecSpecSchema,
  detectTaskLanguage,
  hashJson,
  type TaskLanguage,
} from "@agentflow/shared";
import { SandboxError } from "../sandbox.ts";
import type { ExecutorSandboxOptions, TaskExecutor } from "./index.ts";

const MAX_CAPTURE_BYTES = 256 * 1024;

const UNSAFE_PATTERNS: Record<TaskLanguage, RegExp[]> = {
  go: [/"net(?:\/http)?"/, /"os\/exec"/, /\bos\.WriteFile\b/, /\bos\.Remove/],
  rust: [/\bstd::net\b/, /\bstd::process::Command\b/, /\bstd::fs::(?:write|remove|OpenOptions)\b/],
  python: [/\bimport\s+socket\b/, /\bimport\s+urllib\b/, /\bsubprocess\b/, /\bopen\s*\([^)]*['"]w/],
  javascript: [/\bchild_process\b/, /\bnode:net\b/, /\bnode:http\b/, /\bfs\.write/],
};

export function findUnsafeCodeReason(language: TaskLanguage, source: string): string | null {
  for (const pattern of UNSAFE_PATTERNS[language]) {
    if (pattern.test(source)) {
      return `blocked unsafe ${language} pattern: ${pattern.source}`;
    }
  }
  return null;
}

async function runProcess(
  command: string,
  args: string[],
  opts: { cwd: string; stdin: string; timeoutMs: number; env: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE_BYTES) {
        stdout += chunk.toString("utf8").slice(0, MAX_CAPTURE_BYTES - stdout.length);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE_BYTES) {
        stderr += chunk.toString("utf8").slice(0, MAX_CAPTURE_BYTES - stderr.length);
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: err.message, exitCode: 1, timedOut });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? (timedOut ? 137 : 1), timedOut });
    });

    if (opts.stdin) {
      child.stdin.write(opts.stdin);
    }
    child.stdin.end();
  });
}

async function executeLanguage(
  language: TaskLanguage,
  spec: CodeExecSpec,
  timeoutMs: number,
): Promise<CodeExecOutput> {
  const workDir = await mkdtemp(join(tmpdir(), `agentflow-${language}-`));
  const safeEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: workDir,
    TMPDIR: workDir,
  };

  try {
    if (language === "go") {
      const mainPath = join(workDir, "main.go");
      await writeFile(mainPath, spec.source, "utf8");
      const res = await runProcess("go", ["run", mainPath], {
        cwd: workDir,
        stdin: spec.stdin,
        timeoutMs,
        env: { ...safeEnv, GOCACHE: join(workDir, "gocache"), GOPROXY: "off" },
      });
      return { language, ...res };
    }

    if (language === "rust") {
      const srcPath = join(workDir, "main.rs");
      const binPath = join(workDir, "main");
      await writeFile(srcPath, spec.source, "utf8");
      const compileEnv: NodeJS.ProcessEnv = {
        ...safeEnv,
        ...(process.env.RUSTUP_HOME
          ? { RUSTUP_HOME: process.env.RUSTUP_HOME }
          : process.env.HOME
            ? { RUSTUP_HOME: join(process.env.HOME, ".rustup") }
            : {}),
        ...(process.env.CARGO_HOME
          ? { CARGO_HOME: process.env.CARGO_HOME }
          : process.env.HOME
            ? { CARGO_HOME: join(process.env.HOME, ".cargo") }
            : {}),
      };
      const compile = await runProcess("rustc", [srcPath, "-o", binPath], {
        cwd: workDir,
        stdin: "",
        timeoutMs,
        env: compileEnv,
      });
      if (compile.exitCode !== 0 || compile.timedOut) {
        return { language, ...compile };
      }
      const res = await runProcess(binPath, [], {
        cwd: workDir,
        stdin: spec.stdin,
        timeoutMs,
        env: safeEnv,
      });
      return { language, ...res };
    }

    if (language === "python") {
      const pyPath = join(workDir, "main.py");
      await writeFile(pyPath, spec.source, "utf8");
      const res = await runProcess("python3", ["-I", pyPath], {
        cwd: workDir,
        stdin: spec.stdin,
        timeoutMs,
        env: safeEnv,
      });
      return { language, ...res };
    }

    const jsPath = join(workDir, "main.mjs");
    await writeFile(jsPath, spec.source, "utf8");
    const res = await runProcess(
      process.execPath,
      [`--max-old-space-size=${spec.limits.memoryMb}`, jsPath],
      {
        cwd: workDir,
        stdin: spec.stdin,
        timeoutMs,
        env: safeEnv,
      },
    );
    return { language, ...res };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export function codeExecExecutorFor(_sandbox: ExecutorSandboxOptions = {}): TaskExecutor {
  return {
    taskType: "code-exec",
    id: "agentflow-reference/code-exec@1",
    description: "multi-language sandboxed executor supporting Go, Rust, Python, and JavaScript",
    verifiedClaim: "matches sandboxed execution output and exit code",

    evaluate(spec, limits) {
      const parsed = codeExecSpecSchema.safeParse(spec);
      if (!parsed.success) {
        return {
          accept: false,
          reasons: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
        };
      }
      const language = parsed.data.language ?? detectTaskLanguage(parsed.data.source);
      const reasons: string[] = [];
      const unsafe = findUnsafeCodeReason(language, parsed.data.source);
      if (unsafe) reasons.push(unsafe);
      if (
        limits.maxDurationSeconds !== undefined &&
        parsed.data.limits.timeoutMs > limits.maxDurationSeconds * 1000
      ) {
        reasons.push(
          `requested timeoutMs ${parsed.data.limits.timeoutMs} exceeds task limit ${limits.maxDurationSeconds * 1000}`,
        );
      }
      return { accept: reasons.length === 0, reasons };
    },

    async execute(spec, { timeoutMs }) {
      const parsed = codeExecSpecSchema.parse(spec);
      const language = parsed.language ?? detectTaskLanguage(parsed.source);
      const unsafe = findUnsafeCodeReason(language, parsed.source);
      if (unsafe) {
        throw new SandboxError("task_error", unsafe);
      }

      const effectiveTimeout = Math.min(timeoutMs, parsed.limits.timeoutMs);
      const started = new Date();
      const output = await executeLanguage(language, parsed, effectiveTimeout);
      const finished = new Date();

      if (output.timedOut) {
        throw new SandboxError("timeout", `${language} execution timed out after ${effectiveTimeout}ms`);
      }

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
      const out = output as Partial<CodeExecOutput>;
      return `executed ${out.language ?? "code"} (exit ${out.exitCode ?? -1})`;
    },
  };
}

export const codeExecExecutor: TaskExecutor = codeExecExecutorFor();
