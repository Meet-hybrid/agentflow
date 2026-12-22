import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runCsvAggregate } from "@agentflow/shared";
import { describe, expect, it } from "vitest";
import { createExecutors, csvAggregateExecutor } from "../src/executors/index.ts";
import {
  buildContainerRunArgs,
  CODE_ROOT,
  runSandboxed,
  SandboxError,
  type SandboxOptions,
} from "../src/sandbox.ts";

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const containerImage = process.env.AGENT_CONTAINER_IMAGE || "node:22-alpine";

function detectContainerRuntime(): string | undefined {
  const candidates = process.env.AGENT_CONTAINER_RUNTIME
    ? [process.env.AGENT_CONTAINER_RUNTIME]
    : ["podman", "docker"];
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ["--version"], { stdio: "ignore" });
    if (result.status === 0) return candidate;
  }
  return undefined;
}

const containerRuntime = detectContainerRuntime();
const spec = {
  type: "csv-aggregate" as const,
  version: 1 as const,
  csv: "team,points\nred,3\nblue,5\nred,4\n",
  groupBy: "team",
  metrics: [{ column: "points", op: "sum" as const }],
  decimals: 0,
};

describe("sandbox", () => {
  it("forbids file writes, reading outside the code, spawning, and sees no environment", async () => {
    process.env.SECRET_THAT_MUST_NOT_LEAK = "x";
    const r = (await runSandboxed(fixture("probe.ts"), {}, { timeoutMs: 10_000 })) as Record<
      string,
      unknown
    >;
    expect(r).toEqual({
      write: "ERR_ACCESS_DENIED",
      readOutside: "ERR_ACCESS_DENIED",
      spawn: "ERR_ACCESS_DENIED",
      envKeys: 0,
    });
  });

  it("kills executions that exceed their time limit", async () => {
    const started = Date.now();
    await expect(runSandboxed(fixture("spin.ts"), {}, { timeoutMs: 1500 })).rejects.toMatchObject({
      kind: "timeout",
    });
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe("container sandbox command", () => {
  it("is rootless with no network, a read-only filesystem, and CPU and memory limits", () => {
    const opts: SandboxOptions = {
      timeoutMs: 1_000,
      mode: "container",
      maxHeapMb: 48,
      container: {
        runtime: "podman",
        image: "node:22-alpine",
        cpus: 2,
        memoryMb: 128,
        pidsLimit: 32,
      },
    };
    const args = buildContainerRunArgs(fixture("probe.ts"), opts, "agentflow-sandbox-test");
    expect(args).toEqual(
      expect.arrayContaining([
        "run",
        "--rm",
        "--interactive",
        "--name=agentflow-sandbox-test",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges:true",
        "--user=1000:1000",
        "--cpus=2",
        "--memory=128m",
        "--memory-swap=128m",
        "--pids-limit=32",
        `--volume=${CODE_ROOT.replace(/[\\/]+$/, "")}:/app:ro`,
        "--workdir=/app",
        "node:22-alpine",
        "/usr/bin/env",
        "-i",
        "--permission",
        "--allow-fs-read=/app",
        "--max-old-space-size=48",
        "/app/agents/reference-agent/test/fixtures/probe.ts",
      ]),
    );
  });

  it("reports a missing container runtime as a crash", async () => {
    await expect(
      runSandboxed(
        fixture("probe.ts"),
        {},
        {
          timeoutMs: 5_000,
          mode: "container",
          container: { runtime: "agentflow-no-such-container-runtime" },
        },
      ),
    ).rejects.toMatchObject({ kind: "crashed" });
  });
});

describe.skipIf(!containerRuntime)("container sandbox", () => {
  const runtime = containerRuntime as string;
  const container = { runtime, image: containerImage };

  it("blocks writes, spawning and network access", async () => {
    const r = (await runSandboxed(
      fixture("container-probe.ts"),
      {},
      { timeoutMs: 120_000, mode: "container", container: { ...container, memoryMb: 128 } },
    )) as Record<string, unknown>;
    expect(r.write).toBe("ERR_ACCESS_DENIED");
    expect(r.spawn).toBe("ERR_ACCESS_DENIED");
    expect(r.network).not.toBe("ALLOWED");
    expect(r.envKeys).toBe(0);
  });

  it("kills the container when execution exceeds its time limit", async () => {
    const started = Date.now();
    await expect(
      runSandboxed(
        fixture("spin.ts"),
        {},
        {
          timeoutMs: 2_000,
          mode: "container",
          container,
        },
      ),
    ).rejects.toMatchObject({ kind: "timeout" });
    expect(Date.now() - started).toBeLessThan(15_000);

    // The container must be force-removed, not left running in the background.
    const until = Date.now() + 10_000;
    for (;;) {
      const ps = spawnSync(runtime, ["ps", "-a", "--format", "{{.Names}}"], {
        encoding: "utf8",
      });
      const leftovers = (ps.stdout ?? "")
        .split(/\r?\n/)
        .filter((name) => name.startsWith("agentflow-sandbox-"));
      if (leftovers.length === 0) break;
      if (Date.now() > until) throw new Error(`container was not removed: ${leftovers.join(", ")}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  });

  it("selects container isolation per executor while keeping process as the default", async () => {
    const executors = createExecutors({
      sandbox: {
        "csv-aggregate": { mode: "container", container: { ...container, memoryMb: 256 } },
      },
    });
    const executor = executors["csv-aggregate"];
    expect(executor).toBeDefined();
    if (!executor) throw new Error("csv-aggregate executor is missing");
    const result = await executor.execute(spec, { timeoutMs: 120_000 });
    expect(result.output).toEqual(runCsvAggregate(spec));
    // Without a selection the default csv-aggregate executor stays on the process sandbox.
    expect(createExecutors()["csv-aggregate"]).toBe(csvAggregateExecutor);
  });

  it("runs the js-function local test runner in the container when selected", async () => {
    const code = "function double(n) { return n * 2; }";
    const writer = {
      model: "scripted",
      start() {
        return {
          async next() {
            return code;
          },
        };
      },
    };
    const executors = createExecutors({
      writer,
      sandbox: {
        "js-function": { mode: "container", container: { ...container, memoryMb: 256 } },
      },
    });
    const executor = executors["js-function"];
    expect(executor).toBeDefined();
    if (!executor) throw new Error("js-function executor is missing");
    const result = await executor.execute(
      {
        type: "js-function",
        version: 1,
        functionName: "double",
        prompt: "Return twice the input number.",
        tests: [
          { args: [4], expected: 8 },
          { args: [0], expected: 0 },
        ],
      },
      { timeoutMs: 120_000 },
    );
    expect(result.output).toEqual({ language: "javascript", code });
  });
});

describe("csv-aggregate executor", () => {
  it("really executes the task in the sandbox", async () => {
    const result = await csvAggregateExecutor.execute(spec, { timeoutMs: 10_000 });
    expect(result.output).toEqual(runCsvAggregate(spec));
    expect(result.output).toEqual({
      columns: ["team", "sum_points"],
      rows: [
        ["blue", "5"],
        ["red", "7"],
      ],
      inputRows: 3,
    });
    expect(result.evidence.outputSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.evidence.executor).toBe("agentflow-reference/csv-aggregate@1");
  });

  it("reports invalid task input as a task error", async () => {
    await expect(
      csvAggregateExecutor.execute(
        { ...spec, csv: "team,points\nred,lots\n" },
        { timeoutMs: 10_000 },
      ),
    ).rejects.toBeInstanceOf(SandboxError);
    await expect(
      csvAggregateExecutor.execute(
        { ...spec, csv: "team,points\nred,lots\n" },
        { timeoutMs: 10_000 },
      ),
    ).rejects.toMatchObject({ kind: "task_error" });
  });

  it("evaluates specs against declared limits", () => {
    expect(csvAggregateExecutor.evaluate(spec, {}).accept).toBe(true);
    expect(csvAggregateExecutor.evaluate(spec, { maxRows: 2 }).accept).toBe(false);
    expect(csvAggregateExecutor.evaluate({ type: "shell", cmd: "rm -rf /" }, {}).accept).toBe(
      false,
    );
  });
});
