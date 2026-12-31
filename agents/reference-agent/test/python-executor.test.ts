import { describe, expect, it } from "vitest";
import { createExecutors } from "../src/executors/index.ts";
import { pythonExecutor } from "../src/executors/python.ts";

describe("Python executor registration", () => {
  it("is registered by createExecutors", () => {
    expect(createExecutors().python).toBe(pythonExecutor);
  });
});

describe.runIf(process.platform === "linux")("Python executor sandbox", () => {
  it("runs safe code and captures stdout and stderr", async () => {
    const result = await pythonExecutor.execute(
      {
        type: "python",
        version: 1,
        code: "import sys\nprint('safe')\nprint('note', file=sys.stderr)",
      },
      { timeoutMs: 5_000 },
    );

    expect(result.output).toEqual({ stdout: "safe\n", stderr: "note\n", exitCode: 0 });
    expect(result.evidence.executor).toBe("agentflow-reference/python@1");
  });

  it("blocks host filesystem and network access", async () => {
    const result = await pythonExecutor.execute(
      {
        type: "python",
        version: 1,
        code: [
          "import socket",
          "try:",
          "    open('/etc/passwd').read()",
          "    print('host filesystem accessible')",
          "except OSError:",
          "    print('filesystem blocked')",
          "try:",
          "    socket.create_connection(('1.1.1.1', 53), timeout=1)",
          "    print('network accessible')",
          "except OSError:",
          "    print('network blocked')",
        ].join("\n"),
      },
      { timeoutMs: 5_000 },
    );

    expect(result.output).toEqual({
      stdout: "filesystem blocked\nnetwork blocked\n",
      stderr: "",
      exitCode: 0,
    });
  });

  it("kills an infinite loop when the task timeout expires", async () => {
    await expect(
      pythonExecutor.execute(
        { type: "python", version: 1, code: "while True: pass" },
        { timeoutMs: 100 },
      ),
    ).rejects.toMatchObject({ kind: "timeout" });
  });

  it("limits how many processes the code can start", async () => {
    const result = await pythonExecutor.execute(
      {
        type: "python",
        version: 1,
        code: [
          "import os, time",
          "try:",
          "    for _ in range(64):",
          "        if os.fork() == 0:",
          "            time.sleep(10)",
          "            os._exit(0)",
          "    print('not limited')",
          "except OSError:",
          "    print('processes limited')",
        ].join("\n"),
      },
      { timeoutMs: 5_000 },
    );

    expect(result.output).toEqual({ stdout: "processes limited\n", stderr: "", exitCode: 0 });
  });

  it("enforces the memory limit", async () => {
    const result = await pythonExecutor.execute(
      {
        type: "python",
        version: 1,
        code: [
          "try:",
          "    bytearray(512 * 1024 * 1024)",
          "except MemoryError:",
          "    print('memory limited')",
        ].join("\n"),
      },
      { timeoutMs: 5_000 },
    );

    expect(result.output).toEqual({ stdout: "memory limited\n", stderr: "", exitCode: 0 });
  });
});
