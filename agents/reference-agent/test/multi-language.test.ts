import { detectTaskLanguage } from "@agentflow/shared";
import { describe, expect, it, vi } from "vitest";
import { createExecutors } from "../src/executors/index.ts";
import {
  buildLanguageSandboxCommand,
  checkCodeSafety,
  multiLanguageExecutor,
  runLanguageSandboxed,
} from "../src/executors/multi-language.ts";
import { SandboxError } from "../src/sandbox.ts";

describe("multi-language executor (Go & Rust)", () => {
  it("registers code-task in createExecutors", () => {
    const executors = createExecutors();
    expect(executors["code-task"]).toBeDefined();
  });

  it("detects Go, Rust, Python, and JavaScript", () => {
    expect(detectTaskLanguage({ language: "golang" })).toBe("go");
    expect(detectTaskLanguage({ filename: "main.rs" })).toBe("rust");
    expect(detectTaskLanguage({ code: "package main\nfunc main() {}" })).toBe("go");
    expect(detectTaskLanguage({ code: 'fn main() { println!("hi"); }' })).toBe("rust");
    expect(detectTaskLanguage({ code: "def solve(x):\n    return x" })).toBe("python");
  });

  it("blocks unsafe filesystem and network code in Go and Rust", async () => {
    expect(checkCodeSafety("go", 'import "net/http"')).toEqual([
      "network packages (net/*) are blocked in sandbox",
    ]);
    expect(checkCodeSafety("go", 'import "os/exec"')).toEqual([
      "process execution (os/exec) is blocked in sandbox",
    ]);
    expect(checkCodeSafety("rust", "use std::net::TcpStream;")).toEqual([
      "network access (std::net) is blocked in sandbox",
    ]);
    expect(checkCodeSafety("rust", "use std::fs::File;\nunsafe {}")).toHaveLength(2);

    await expect(
      runLanguageSandboxed({
        language: "rust",
        code: "use std::net::TcpStream;\nfn main() {}",
        stdin: "",
        timeoutMs: 1000,
      }),
    ).rejects.toThrow(SandboxError);
  });

  it("builds container sandbox commands with network=none and resource limits", () => {
    const goCmd = buildLanguageSandboxCommand("go", "/tmp/main.go", {
      mode: "container",
      memoryMb: 128,
      cpus: 0.5,
    });
    expect(goCmd.args).toContain("--network=none");
    expect(goCmd.args).toContain("--read-only");
    expect(goCmd.args).toContain("--memory=128m");
    expect(goCmd.args).toContain("--cpus=0.5");
    expect(goCmd.args).toContain("golang:1.23-alpine");

    const rustCmd = buildLanguageSandboxCommand("rust", "/tmp/main.rs", {
      mode: "container",
      memoryMb: 256,
      cpus: 1,
    });
    expect(rustCmd.args).toContain("--network=none");
    expect(rustCmd.args).toContain("rust:1.83-alpine");
  });

  it("executes Go and Rust tasks end-to-end and verifies output", async () => {
    const runner = vi.fn(async ({ language, stdin }) => ({
      stdout: `${language}:${stdin.trim()}\n`,
      stderr: "",
      exitCode: 0,
      durationMs: 12,
    }));

    const goExec = multiLanguageExecutor({
      runner,
      resolveCode: () => "package main\nfunc main() {}",
    });

    const goResult = await goExec.execute(
      {
        type: "code-task",
        version: 1,
        language: "go",
        prompt: "Echo input",
        entrypoint: "main",
        tests: [{ name: "basic", stdin: "hello\n", expectedStdout: "go:hello" }],
      },
      { timeoutMs: 2000 },
    );

    expect(goExec.summarize(goResult.output)).toBe("executed go task (exit 0)");
    expect(runner).toHaveBeenCalledWith(
      expect.objectContaining({ language: "go", timeoutMs: 2000 }),
    );

    const rustResult = await goExec.execute(
      {
        type: "code-task",
        version: 1,
        language: "rust",
        prompt: "Echo input",
        entrypoint: "main",
        tests: [{ name: "basic", stdin: "world\n", expectedStdout: "rust:world" }],
      },
      { timeoutMs: 3000 },
    );
    expect(goExec.summarize(rustResult.output)).toBe("executed rust task (exit 0)");
  });

  it("rejects execution when timeout is exceeded", async () => {
    const slowExec = multiLanguageExecutor({
      runner: async () => {
        throw new SandboxError("timeout", "execution exceeded 50ms");
      },
      resolveCode: () => "package main\nfunc main() {}",
    });

    await expect(
      slowExec.execute(
        {
          type: "code-task",
          version: 1,
          language: "go",
          prompt: "Loop",
          entrypoint: "main",
          tests: [{ name: "t1", stdin: "", expectedStdout: "ok" }],
        },
        { timeoutMs: 50 },
      ),
    ).rejects.toThrow("execution exceeded 50ms");
  });
});
