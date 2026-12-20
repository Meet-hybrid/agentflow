import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { keypairSigner } from "@agentflow/stellar";
import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { ReferenceAgent } from "../src/agent.ts";
import { createExecutors } from "../src/executors/index.ts";
import {
  type ExternalPluginExecutor,
  loadExternalPlugins,
  loadPluginExecutors,
  PLUGIN_PROTOCOL_VERSION,
  PluginExecutionError,
  PluginManifestError,
} from "../src/plugins.ts";
import { parseTaskRules } from "../src/task-rules.ts";

const SAMPLE_PLUGIN_DIR = fileURLToPath(new URL("./fixtures/sample-plugin", import.meta.url));

const tempDirs: string[] = [];

async function makeTempDir(prefix = "agentflow-plugin-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createTempPlugin(
  parentDir: string,
  folderName: string,
  manifest: Record<string, unknown>,
  script?: { fileName: string; content: string; executable?: boolean },
): Promise<string> {
  const dir = join(parentDir, folderName);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "plugin.json"), JSON.stringify(manifest, null, 2), "utf8");
  if (script) {
    const filePath = join(dir, script.fileName);
    await writeFile(filePath, script.content, "utf8");
    if (script.executable) {
      await chmod(filePath, 0o755);
    }
  }
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForPid(readStderr: () => string, timeoutMs = 4000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pid = readStderr().match(/^\s*(\d+)\s*$/m)?.[1];
    if (pid) return Number(pid);
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out waiting for plugin process ID");
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("external executor plugins: manifest loading & validation", () => {
  it("loads the sample fixture plugin and runs a valid task", async () => {
    const stderrLogs: string[] = [];
    const executors = await loadPluginExecutors([SAMPLE_PLUGIN_DIR], {
      onStderr: (name, chunk) => stderrLogs.push(`${name}:${chunk}`),
    });
    expect(executors).toHaveLength(1);

    const executor = executors[0] as ExternalPluginExecutor;
    expect(executor.taskType).toBe("text-transform");
    expect(executor.id).toBe("plugin/sample-text-transform@1.0.0");

    const result = await executor.execute(
      { text: "hello stellar", mode: "upper" },
      { timeoutMs: 5000 },
    );
    expect(result.output).toEqual({ transformed: "HELLO STELLAR", length: 13 });
    expect(result.evidence.executor).toBe("plugin/sample-text-transform@1.0.0");
    expect(result.evidence.specSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.evidence.outputSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(executor.summarize(result.output)).toBe("transformed 13 chars (upper)");
    expect(stderrLogs.join("")).toContain("sample-plugin handling text-transform");
  });

  it("runs two tasks in a row cleanly with fresh process isolation", async () => {
    const [executor] = await loadPluginExecutors([SAMPLE_PLUGIN_DIR]);
    expect(executor).toBeDefined();
    if (!executor) return;

    const first = await executor.execute({ text: "alpha", mode: "upper" }, { timeoutMs: 5000 });
    const second = await executor.execute({ text: "beta", mode: "reverse" }, { timeoutMs: 5000 });

    expect(first.output).toEqual({ transformed: "ALPHA", length: 5 });
    expect(second.output).toEqual({ transformed: "ateb", length: 4 });
    expect(first.evidence.outputSha256).not.toBe(second.evidence.outputSha256);
  });

  it("registers plugin executors in createExecutors and rejects collisions", async () => {
    const plugins = await loadPluginExecutors([SAMPLE_PLUGIN_DIR]);
    const map = createExecutors({ plugins });
    expect(Object.keys(map)).toContain("csv-aggregate");
    expect(Object.keys(map)).toContain("text-transform");

    // Colliding with a built-in task type fails fast.
    const root = await makeTempDir();
    await createTempPlugin(
      root,
      "dup-builtin",
      {
        name: "dup-csv",
        version: "1.0.0",
        taskType: "csv-aggregate",
        inputFormatVersion: 1,
        timeoutMs: 2000,
        command: "run.mjs",
      },
      { fileName: "run.mjs", content: "process.exit(0);\n" },
    );
    const conflicting = await loadPluginExecutors([root]);
    expect(() => createExecutors({ plugins: conflicting })).toThrow(/duplicate executor/);
  });

  it("rejects missing, invalid, unsupported, duplicate, and escaping manifests", async () => {
    // Missing directory
    await expect(loadExternalPlugins(["/nonexistent/agentflow-plugins-dir"])).rejects.toThrow(
      PluginManifestError,
    );

    // Directory without plugin.json or subdirectories
    const emptyDir = await makeTempDir();
    await expect(loadExternalPlugins([emptyDir])).rejects.toThrow(PluginManifestError);

    // Invalid JSON manifest
    const badJsonRoot = await makeTempDir();
    const badJsonDir = join(badJsonRoot, "bad-json");
    await mkdir(badJsonDir, { recursive: true });
    await writeFile(join(badJsonDir, "plugin.json"), "{not-valid-json", "utf8");
    await expect(loadExternalPlugins([badJsonDir])).rejects.toThrow(/invalid JSON/);

    // Unsupported inputFormatVersion
    const badVersionRoot = await makeTempDir();
    const badVersionDir = await createTempPlugin(
      badVersionRoot,
      "future-proto",
      {
        name: "future-plugin",
        version: "1.0.0",
        taskType: "future-task",
        inputFormatVersion: PLUGIN_PROTOCOL_VERSION + 1,
        timeoutMs: 2000,
        command: "run.mjs",
      },
      { fileName: "run.mjs", content: "" },
    );
    await expect(loadExternalPlugins([badVersionDir])).rejects.toThrow(
      /unsupported inputFormatVersion/,
    );

    // Missing command file
    const missingCmdRoot = await makeTempDir();
    const missingCmdDir = await createTempPlugin(missingCmdRoot, "missing-cmd", {
      name: "missing-cmd",
      version: "1.0.0",
      taskType: "missing-task",
      inputFormatVersion: 1,
      timeoutMs: 2000,
      command: "does-not-exist.mjs",
    });
    await expect(loadExternalPlugins([missingCmdDir])).rejects.toThrow(/command not found/);

    // Command path traversal outside plugin directory
    const escapeRoot = await makeTempDir();
    const escapeDir = await createTempPlugin(escapeRoot, "escape-cmd", {
      name: "escape-cmd",
      version: "1.0.0",
      taskType: "escape-task",
      inputFormatVersion: 1,
      timeoutMs: 2000,
      command: "../outside.mjs",
    });
    await expect(loadExternalPlugins([escapeDir])).rejects.toThrow(/escapes the plugin directory/);

    // Duplicate plugin names across subdirectories
    const dupRoot = await makeTempDir();
    await createTempPlugin(
      dupRoot,
      "p1",
      {
        name: "same-name",
        version: "1.0.0",
        taskType: "task-one",
        inputFormatVersion: 1,
        timeoutMs: 2000,
        command: "run.mjs",
      },
      { fileName: "run.mjs", content: "" },
    );
    await createTempPlugin(
      dupRoot,
      "p2",
      {
        name: "same-name",
        version: "1.0.1",
        taskType: "task-two",
        inputFormatVersion: 1,
        timeoutMs: 2000,
        command: "run.mjs",
      },
      { fileName: "run.mjs", content: "" },
    );
    await expect(loadExternalPlugins([dupRoot])).rejects.toThrow(/duplicate plugin name/);

    // Unknown field rejected (strict manifest prevents smuggling secrets)
    const unknownFieldRoot = await makeTempDir();
    const unknownFieldDir = await createTempPlugin(
      unknownFieldRoot,
      "unknown-field",
      {
        name: "unknown-field",
        version: "1.0.0",
        taskType: "unknown-task",
        inputFormatVersion: 1,
        timeoutMs: 2000,
        command: "run.mjs",
        apiKey: "should-not-be-allowed",
      },
      { fileName: "run.mjs", content: "" },
    );
    await expect(loadExternalPlugins([unknownFieldDir])).rejects.toThrow(PluginManifestError);
  });

  it("config only allows pluginDirs paths and rejects secret fields", () => {
    expect(parseTaskRules({ pluginDirs: ["./plugins"] })).toEqual({ pluginDirs: ["./plugins"] });
    expect(() =>
      parseTaskRules({ pluginDirs: ["./plugins"], pluginSecrets: { key: "x" } }),
    ).toThrow(/invalid agent config/);
  });
});

describe("external executor plugins: protocol, limits, errors, isolation & cleanup", () => {
  it("enforces stdin maxInputBytes before spawning", async () => {
    const root = await makeTempDir();
    const dir = await createTempPlugin(
      root,
      "small-in",
      {
        name: "small-in",
        version: "1.0.0",
        taskType: "small-in",
        inputFormatVersion: 1,
        timeoutMs: 2000,
        command: "run.mjs",
        maxInputBytes: 128,
      },
      {
        fileName: "run.mjs",
        content: `process.stdout.write(JSON.stringify({ protocolVersion: 1, ok: true, output: {} }));`,
      },
    );

    const [executor] = await loadPluginExecutors([dir]);
    expect(executor).toBeDefined();
    if (!executor) return;

    expect(executor.evaluate({ blob: "x".repeat(500) }, {}).accept).toBe(false);
    await expect(
      executor.execute({ blob: "x".repeat(500) }, { timeoutMs: 2000 }),
    ).rejects.toMatchObject({
      name: "PluginExecutionError",
      kind: "task_error",
    });
  });

  it("enforces stdout maxOutputBytes and kills the plugin", async () => {
    const root = await makeTempDir();
    const dir = await createTempPlugin(
      root,
      "big-out",
      {
        name: "big-out",
        version: "1.0.0",
        taskType: "big-out",
        inputFormatVersion: 1,
        timeoutMs: 5000,
        command: "run.mjs",
        maxOutputBytes: 256,
      },
      {
        fileName: "run.mjs",
        content: `process.stdout.write(JSON.stringify({ protocolVersion: 1, ok: true, output: "A".repeat(10000) }));`,
      },
    );

    const [executor] = await loadPluginExecutors([dir]);
    expect(executor).toBeDefined();
    if (!executor) return;

    await expect(executor.execute({}, { timeoutMs: 5000 })).rejects.toMatchObject({
      kind: "invalid_output",
    });
  });

  it("maps non-zero exit, invalid JSON, protocol mismatch, wrong shape, and ok:false errors", async () => {
    const root = await makeTempDir();

    const makeExec = async (name: string, taskType: string, content: string) => {
      const dir = await createTempPlugin(
        root,
        name,
        {
          name,
          version: "1.0.0",
          taskType,
          inputFormatVersion: 1,
          timeoutMs: 3000,
          command: "run.mjs",
        },
        { fileName: "run.mjs", content },
      );
      const [ex] = await loadPluginExecutors([dir]);
      return ex as ExternalPluginExecutor;
    };

    const nonZero = await makeExec(
      "non-zero",
      "non-zero",
      `process.stderr.write("boom on stderr\\n"); process.exit(7);`,
    );
    await expect(nonZero.execute({}, { timeoutMs: 3000 })).rejects.toMatchObject({
      kind: "crashed",
    });

    const badJson = await makeExec(
      "bad-json",
      "bad-json",
      `process.stdout.write("not json at all");`,
    );
    await expect(badJson.execute({}, { timeoutMs: 3000 })).rejects.toMatchObject({
      kind: "invalid_output",
    });

    const wrongVersion = await makeExec(
      "wrong-ver",
      "wrong-ver",
      `process.stdout.write(JSON.stringify({ protocolVersion: 99, ok: true, output: 1 }));`,
    );
    await expect(wrongVersion.execute({}, { timeoutMs: 3000 })).rejects.toThrow(
      /protocolVersion mismatch/,
    );

    const missingOutput = await makeExec(
      "missing-out",
      "missing-out",
      `process.stdout.write(JSON.stringify({ protocolVersion: 1, ok: true }));`,
    );
    await expect(missingOutput.execute({}, { timeoutMs: 3000 })).rejects.toMatchObject({
      kind: "invalid_output",
    });

    const taskError = await makeExec(
      "task-err",
      "task-err",
      `process.stdout.write(JSON.stringify({ protocolVersion: 1, ok: false, error: "bad spec input" }));`,
    );
    await expect(taskError.execute({}, { timeoutMs: 3000 })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PluginExecutionError &&
        err.kind === "task_error" &&
        err.message.includes("bad spec input"),
    );
  });

  it("isolates plugins from host secrets and agent environment variables", async () => {
    const saved = {
      AGENTFLOW_AGENT_KEY: process.env.AGENTFLOW_AGENT_KEY,
      AGENT_PAYOUT_SECRET: process.env.AGENT_PAYOUT_SECRET,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      CUSTOM_AGENT_SECRET: process.env.CUSTOM_AGENT_SECRET,
    };
    process.env.AGENTFLOW_AGENT_KEY = "afk_top_secret_key";
    process.env.AGENT_PAYOUT_SECRET = "S_SECRET_WALLET_SEED";
    process.env.ANTHROPIC_API_KEY = "sk-ant-secret";
    process.env.CUSTOM_AGENT_SECRET = "must-not-leak";

    try {
      const root = await makeTempDir();
      const dir = await createTempPlugin(
        root,
        "env-probe",
        {
          name: "env-probe",
          version: "1.0.0",
          taskType: "env-probe",
          inputFormatVersion: 1,
          timeoutMs: 3000,
          command: "run.mjs",
        },
        {
          fileName: "run.mjs",
          content: `
            import { readFileSync, writeFileSync } from "node:fs";
            const req = JSON.parse(readFileSync(0, "utf8"));
            let writeBlocked = false;
            try {
              writeFileSync("should-fail.txt", "x");
            } catch (e) {
              writeBlocked = e && ["ERR_ACCESS_DENIED", "EROFS"].includes(e.code);
            }
            process.stdout.write(JSON.stringify({
              protocolVersion: 1,
              ok: true,
              output: {
                cwd: process.cwd(),
                envKeys: Object.keys(process.env),
                sawAgentKey: "AGENTFLOW_AGENT_KEY" in process.env,
                sawPayoutSecret: "AGENT_PAYOUT_SECRET" in process.env,
                sawAnthropicKey: "ANTHROPIC_API_KEY" in process.env,
                sawCustomSecret: "CUSTOM_AGENT_SECRET" in process.env,
                writeBlocked,
                receivedProtocolVersion: req.protocolVersion,
              },
            }));
          `,
        },
      );

      const [executor] = await loadPluginExecutors([dir]);
      expect(executor).toBeDefined();
      if (!executor) return;

      const result = await executor.execute({ probe: true }, { timeoutMs: 3000 });
      const out = result.output as Record<string, unknown>;
      expect(out.cwd).toBe("/plugin");
      expect(out.sawAgentKey).toBe(false);
      expect(out.sawPayoutSecret).toBe(false);
      expect(out.sawAnthropicKey).toBe(false);
      expect(out.sawCustomSecret).toBe(false);
      expect(out.writeBlocked).toBe(true);
      expect(out.receivedProtocolVersion).toBe(PLUGIN_PROTOCOL_VERSION);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("kills the whole plugin process group on timeout so grandchildren do not survive", async () => {
    const root = await makeTempDir();
    let stderr = "";
    // Use an executable shell plugin so it can spawn a background grandchild
    // process in the same process group, proving killProcessGroup kills both.
    const dir = await createTempPlugin(
      root,
      "timeout-group",
      {
        name: "timeout-group",
        version: "1.0.0",
        taskType: "timeout-group",
        inputFormatVersion: 1,
        timeoutMs: 900,
        command: "run.sh",
        runtime: "executable",
      },
      {
        fileName: "run.sh",
        executable: true,
        content: [
          "#!/bin/sh",
          "/bin/sleep 30 &",
          "child=$!",
          `awk '$1 == "NSpid:" { print $2 }' "/proc/$child/status" >&2`,
          "/bin/sleep 30",
        ].join("\n"),
      },
    );

    const [executor] = await loadPluginExecutors([dir], {
      onStderr: (_name, chunk) => {
        stderr += chunk;
      },
    });
    expect(executor).toBeDefined();
    if (!executor) return;

    const started = Date.now();
    const executionPromise = executor.execute({}, { timeoutMs: 5000 });
    const grandchildPid = await waitForPid(() => stderr, 3000);
    expect(grandchildPid).toBeGreaterThan(0);

    await expect(executionPromise).rejects.toMatchObject({
      kind: "timeout",
    });
    expect(Date.now() - started).toBeLessThan(3500);

    // Give the OS a brief moment to reap the SIGKILLed grandchild.
    const deadline = Date.now() + 1500;
    while (isPidAlive(grandchildPid) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(isPidAlive(grandchildPid)).toBe(false);
  });

  it("stops running plugin processes on agent shutdown without leaving children behind", async () => {
    const root = await makeTempDir();
    let stderr = "";
    const dir = await createTempPlugin(
      root,
      "hang-until-shutdown",
      {
        name: "hang-until-shutdown",
        version: "1.0.0",
        taskType: "hang-task",
        inputFormatVersion: 1,
        timeoutMs: 30_000,
        command: "run.sh",
        runtime: "executable",
      },
      {
        fileName: "run.sh",
        executable: true,
        content: [
          "#!/bin/sh",
          `awk '$1 == "NSpid:" { print $2 }' "/proc/$$/status" >&2`,
          "/bin/sleep 30",
        ].join("\n"),
      },
    );

    const [executor] = await loadPluginExecutors([dir], {
      onStderr: (_name, chunk) => {
        stderr += chunk;
      },
    });
    expect(executor).toBeDefined();
    if (!executor) return;

    const agent = new ReferenceAgent({
      apiUrl: "http://127.0.0.1:1",
      apiKey: "afk_test_only",
      signer: keypairSigner(Keypair.random().secret()),
      minReward: "1",
      stateDir: join(root, "state"),
      maxExecutionAttempts: 1,
      maxFeeStroops: 100_000n,
      executors: createExecutors({ plugins: [executor] }),
      log: () => {},
    });

    const executionPromise = executor.execute({}, { timeoutMs: 30_000 });
    const pluginPid = await waitForPid(() => stderr, 3000);
    expect(isPidAlive(pluginPid)).toBe(true);

    await agent.shutdown();
    await expect(executionPromise).rejects.toMatchObject({ kind: "crashed" });

    const deadline = Date.now() + 1500;
    while (isPidAlive(pluginPid) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(isPidAlive(pluginPid)).toBe(false);
  });
});
