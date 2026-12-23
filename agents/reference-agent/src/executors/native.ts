import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { hashJson, type NativeLanguage, nativeTaskSpecSchema } from "@agentflow/shared";
import { forceRemoveContainer, SandboxError } from "../sandbox.ts";
import type { TaskExecutor } from "./index.ts";

const exec = promisify(execFile);
const MAX_OUTPUT = 64 * 1024;
const runtime = "podman";

const compilers = {
  go: {
    image: "docker.io/library/golang:1.25-alpine",
    script: "base64 -d > /work/main.go && go build -o /work/program /work/main.go",
  },
  rust: {
    image: "docker.io/library/rust:1.90-alpine",
    script: "base64 -d > /work/main.rs && rustc --edition=2024 /work/main.rs -o /work/program",
  },
} as const;

// Compiler commands are fixed. The submitted source and stdin arrive only as
// data. No working directory, home directory, or credentials are mounted.
export function nativeArgs(language: NativeLanguage, name: string): string[] {
  const tool = compilers[language];
  return [
    "run",
    "--rm",
    "--interactive",
    "--pull=never",
    `--name=${name}`,
    "--network=none",
    "--http-proxy=false",
    "--read-only",
    "--read-only-tmpfs=false",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--userns=keep-id:uid=1000,gid=1000",
    "--user=1000:1000",
    "--cpus=1",
    "--memory=512m",
    "--memory-swap=512m",
    "--pids-limit=96",
    "--tmpfs=/work:rw,exec,nosuid,nodev,size=192m,mode=1777",
    "--workdir=/work",
    "--env=HOME=/work",
    "--env=TMPDIR=/work",
    "--env=GOCACHE=/work/cache",
    "--env=GOPATH=/work/gopath",
    "--env=CGO_ENABLED=0",
    "--env=GOTOOLCHAIN=local",
    "--env=GOPROXY=off",
    "--env=GOSUMDB=off",
    "--entrypoint=/bin/sh",
    tool.image,
    "-ec",
    'IFS= read -r source; IFS= read -r input; printf "%s" "$source" | ' +
      tool.script +
      '; printf "%s" "$input" | base64 -d > /work/input; exec /work/program < /work/input',
  ];
}

export async function runNative(
  language: NativeLanguage,
  source: string,
  stdin: string,
  timeoutMs: number,
): Promise<string> {
  try {
    const { stdout } = await exec(runtime, ["info", "--format", "{{.Host.Security.Rootless}}"], {
      timeout: 5_000,
    });
    if (stdout.trim() !== "true") throw new Error("Podman is not rootless");
  } catch {
    throw new SandboxError(
      "crashed",
      "Go and Rust execution requires a working rootless Podman runtime",
    );
  }
  const name = `agentflow-native-${randomUUID()}`;
  return new Promise((resolve, reject) => {
    const child = spawn(runtime, nativeArgs(language, name), { stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = "";
    let done = false;
    const finish = async (error?: Error, cleanup = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (cleanup) {
        child.kill("SIGKILL");
        await forceRemoveContainer(runtime, name);
      }
      if (error) reject(error);
      else resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const timer = setTimeout(() => {
      void finish(new SandboxError("timeout", "native execution exceeded its time limit"), true);
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT)
        void finish(new SandboxError("invalid_output", "stdout exceeded 64 KiB"), true);
      else chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.subarray(0, 4096 - stderr.length).toString();
    });
    child.stdin.on("error", () => {});
    child.on("error", (error) => void finish(new SandboxError("crashed", error.message), true));
    child.on(
      "close",
      (code) =>
        void finish(
          code === 0
            ? undefined
            : new SandboxError("task_error", stderr.trim() || `sandbox exited with status ${code}`),
        ),
    );
    child.stdin.end(
      `${Buffer.from(source).toString("base64")}\n${Buffer.from(stdin).toString("base64")}\n`,
    );
  });
}

export function nativeExecutor(language: NativeLanguage): TaskExecutor {
  return {
    taskType: `${language}-program`,
    id: `agentflow-reference/${language}-program@1`,
    description: "runs a single source file in a resource-limited rootless container",
    verifiedClaim: "stdout matches the expected task output",
    evaluate(spec) {
      const parsed = nativeTaskSpecSchema.safeParse(spec);
      const accept = parsed.success && parsed.data.language === language;
      return { accept, reasons: accept ? [] : [`invalid program specification for ${language}`] };
    },
    async execute(spec, { timeoutMs }) {
      const parsed = nativeTaskSpecSchema.parse(spec);
      if (parsed.language !== language)
        throw new SandboxError("task_error", "wrong executor language");
      const started = new Date();
      const stdout = await runNative(language, parsed.source, parsed.stdin, timeoutMs);
      const finished = new Date();
      const output = { stdout };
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
      return `captured ${Buffer.byteLength((output as { stdout: string }).stdout)} bytes of stdout`;
    },
  };
}
