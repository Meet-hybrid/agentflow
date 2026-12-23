import { describe, expect, it } from "vitest";
import { codeExecExecutor, findUnsafeCodeReason } from "../src/executors/code-exec.ts";

describe("code-exec executor (#227)", () => {
  it("blocks unsafe network and filesystem patterns in Go and Rust", () => {
    expect(findUnsafeCodeReason("go", 'package main\nimport "net/http"\nfunc main() {}')).toMatch(
      /blocked unsafe go pattern/,
    );
    expect(findUnsafeCodeReason("rust", "use std::net::TcpStream;\nfn main() {}")).toMatch(
      /blocked unsafe rust pattern/,
    );

    const evalRes = codeExecExecutor.evaluate(
      {
        type: "code-exec",
        language: "rust",
        source: "use std::process::Command;\nfn main() {}",
      },
      { maxDurationSeconds: 10 },
    );
    expect(evalRes.accept).toBe(false);
  });

  it("executes a Go task end to end", async () => {
    const res = await codeExecExecutor.execute(
      {
        type: "code-exec",
        language: "go",
        source: 'package main\nimport "fmt"\nfunc main() { fmt.Print("hello-go") }',
        limits: { timeoutMs: 20_000, memoryMb: 128, allowNetwork: false },
      },
      { timeoutMs: 20_000 },
    );
    expect((res.output as { stdout: string; exitCode: number }).stdout).toBe("hello-go");
    expect((res.output as { exitCode: number }).exitCode).toBe(0);
    expect(res.evidence.executor).toBe("agentflow-reference/code-exec@1");
  }, 20_000);

  it("executes a Rust task end to end", async () => {
    const res = await codeExecExecutor.execute(
      {
        type: "code-exec",
        language: "rust",
        source: 'fn main() { println!("hello-rust"); }',
        limits: { timeoutMs: 20_000, memoryMb: 128, allowNetwork: false },
      },
      { timeoutMs: 20_000 },
    );
    expect((res.output as { exitCode: number }).exitCode).toBe(0);
    expect((res.output as { stdout: string }).stdout.trim()).toBe("hello-rust");
  }, 25_000);
});
