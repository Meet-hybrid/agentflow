import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import type { JsFunctionSpec } from "../src/index.ts";
import {
  containerName,
  containerRunArgs,
  runJsFunctionTestsInContainer,
} from "../src/js-function-container.ts";
import { runJsFunctionWorker } from "../src/js-function-runner.ts";

const spec = (tests: JsFunctionSpec["tests"]): JsFunctionSpec => ({
  type: "js-function",
  version: 1,
  functionName: "solve",
  prompt: "Double the number.",
  tests,
});
const tests = [
  { args: [2], expected: 4 },
  { args: [5], expected: 10 },
];

describe("container run arguments (#214)", () => {
  const args = containerRunArgs({ image: "agentflow-executor" }, "agentflow-exec-abc");
  const after = (flag: string) => args[args.indexOf(flag) + 1];

  it("denies network access and makes the file system read-only", () => {
    expect(after("--network")).toBe("none");
    expect(args).toContain("--read-only");
    expect(after("--tmpfs")).toContain("noexec");
  });

  it("drops capabilities, privilege gain and root", () => {
    expect(after("--cap-drop")).toBe("ALL");
    expect(after("--security-opt")).toBe("no-new-privileges");
    expect(after("--user")).toBe("65534:65534");
  });

  it("limits memory (swap included), CPU and processes", () => {
    expect(after("--memory")).toBe("128m");
    expect(after("--memory-swap")).toBe("128m");
    expect(after("--cpus")).toBe("1");
    expect(after("--pids-limit")).toBe("32");
    const custom = containerRunArgs({ image: "x", memoryMb: 64, cpus: 0.5, pids: 8 }, "n");
    expect(custom[custom.indexOf("--memory") + 1]).toBe("64m");
    expect(custom[custom.indexOf("--cpus") + 1]).toBe("0.5");
    expect(custom[custom.indexOf("--pids-limit") + 1]).toBe("8");
  });

  it("names the container and puts the image last, after every option", () => {
    expect(after("--name")).toBe("agentflow-exec-abc");
    expect(args.at(-1)).toBe("agentflow-executor");
    expect(args.slice(0, 2)).toEqual(["run", "--rm"]);
  });

  it("generates distinct, CLI-safe container names", () => {
    const a = containerName();
    expect(a).toMatch(/^agentflow-exec-[0-9a-f]{16}$/);
    expect(containerName()).not.toBe(a);
  });
});

describe("worker driver", () => {
  const run = (script: string, timeoutMs = 3000) =>
    runJsFunctionWorker({ command: process.execPath, args: ["-e", script] }, spec(tests), "x", {
      timeoutMs,
    });

  it("counts every test as failed when the worker cannot be started", async () => {
    const report = await runJsFunctionWorker(
      { command: "/nonexistent/agentflow-cli", args: [] },
      spec(tests),
      "x",
      { timeoutMs: 3000 },
    );
    expect(report).toMatchObject({ matches: false, passed: 0, total: 2 });
    expect(report.failures[0]?.error).toContain("could not start the test runner");
  });

  it("kills a worker that overruns and runs the timeout hook", async () => {
    let hooked = false;
    const report = await runJsFunctionWorker(
      {
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
        onTimeout: () => {
          hooked = true;
        },
      },
      spec(tests),
      "x",
      { timeoutMs: 200 },
    );
    expect(hooked).toBe(true);
    expect(report.matches).toBe(false);
    expect(report.failures[0]?.error).toContain("time limit exceeded");
  });

  it("rejects unreadable output and reports a worker's own failure", async () => {
    expect((await run('process.stdout.write("not json")')).failures[0]?.error).toContain(
      "exited with code 0",
    );
    const failed = await run('process.stdout.write(JSON.stringify({ok:false,error:"boom"}))');
    expect(failed.failures[0]?.error).toBe("boom");
  });

  it("does not pass the parent's environment to the worker", async () => {
    process.env.AGENTFLOW_SECRET_FOR_TEST = "leak";
    const report = await run(
      "process.stdout.write(JSON.stringify({ok:false,error:String(process.env.AGENTFLOW_SECRET_FOR_TEST)}))",
    );
    expect(report.failures[0]?.error).toBe("undefined");
  });
});

// The remaining tests start real containers. They run when AGENTFLOW_EXECUTOR_IMAGE
// names a built image and the container CLI works (see services/executor/Dockerfile).
const image = process.env.AGENTFLOW_EXECUTOR_IMAGE;
const cli = process.env.AGENTFLOW_EXECUTOR_CLI ?? "docker";
const available =
  Boolean(image) &&
  spawnSync(cli, ["image", "inspect", image ?? ""], { stdio: "ignore" }).status === 0;

// The first container start on a cold CI runner can take longer than vitest's
// default 5 s. Allow a little more than the 20 s limit each run is given.
if (available) vi.setConfig({ testTimeout: 30_000 });

describe.skipIf(!available)("container executor with hostile code (#214)", () => {
  const run = (code: string, timeoutMs = 20_000) =>
    runJsFunctionTestsInContainer(spec(tests), code, {
      timeoutMs,
      container: { image: image ?? "", cli },
    });

  it("returns the same result as the process runner for valid code", async () => {
    const report = await run("function solve(x) { return x * 2; }");
    expect(report).toMatchObject({ matches: true, passed: 2, total: 2, failures: [] });
  });

  it("reports wrong answers without crashing", async () => {
    const report = await run("function solve(x) { return x + 1; }");
    expect(report).toMatchObject({ matches: false, passed: 0, total: 2 });
  });

  it("cannot reach the network", async () => {
    const report = await run(
      'function solve(x) { return typeof fetch === "undefined" && typeof XMLHttpRequest === "undefined" ? x * 2 : -1; }',
    );
    expect(report.matches).toBe(true);
  });

  it("cannot read files or the environment", async () => {
    const report = await run(
      'function solve(x) { return typeof require === "undefined" && typeof process === "undefined" ? x * 2 : -1; }',
    );
    expect(report.matches).toBe(true);
  });

  it("stops an infinite loop within the time limit", async () => {
    const report = await run("function solve(x) { while (true) {} }");
    expect(report.matches).toBe(false);
    expect(report.failures.length).toBeGreaterThan(0);
  });

  it("survives a memory bomb", async () => {
    const report = await run(
      "function solve(x) { const a = []; for (;;) a.push(new Array(1e6).fill(x)); }",
    );
    expect(report.matches).toBe(false);
  });
});
