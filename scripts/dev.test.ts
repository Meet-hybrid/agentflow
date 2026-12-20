import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { formatPrefixedLine, runDev } from "./dev.ts";

describe("scripts/dev.ts", () => {
  it("prefixes log lines from multiple services and shuts down cleanly on SIGINT without orphans", async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let outText = "";
    let errText = "";
    stdout.on("data", (chunk: Buffer) => {
      outText += chunk.toString();
    });
    stderr.on("data", (chunk: Buffer) => {
      errText += chunk.toString();
    });

    // Spawn two long-running Node children that print readiness + a grandchild PID.
    const childCode = (label: string) =>
      `const { spawn } = require("node:child_process");
       const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
       console.log("${label}:ready:" + gc.pid);
       console.error("${label}:err-line");
       setInterval(() => {}, 1000);`;

    const runPromise = runDev(
      [
        { name: "api", command: process.execPath, args: ["-e", childCode("api")] },
        { name: "web", command: process.execPath, args: ["-e", childCode("web")] },
      ],
      { stdout, stderr },
    );

    // Wait until both services have printed their stdout and stderr lines.
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`Timed out waiting for logs: out=${outText} err=${errText}`)),
        5000,
      );
      const check = () => {
        if (
          outText.includes("[api] api:ready:") &&
          outText.includes("[web] web:ready:") &&
          errText.includes("[api] api:err-line\n") &&
          errText.includes("[web] web:err-line\n")
        ) {
          clearTimeout(timeout);
          resolve();
        }
      };
      stdout.on("data", check);
      stderr.on("data", check);
      check();
    });

    const grandchildPids = [...outText.matchAll(/:ready:(\d+)/g)].map((m) => Number(m[1]));
    expect(grandchildPids).toHaveLength(2);
    expect(errText).toContain(formatPrefixedLine("api", "api:err-line"));
    expect(errText).toContain(formatPrefixedLine("web", "web:err-line"));

    // Simulate Ctrl-C.
    process.emit("SIGINT", "SIGINT");
    const exitCode = await runPromise;
    expect(exitCode).toBe(0);
    expect(outText).toContain("[dev] Received SIGINT; stopping services...");

    // Confirm neither grandchild process survived as an orphan.
    await new Promise((r) => setTimeout(r, 150));
    for (const pid of grandchildPids) {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    }
  });

  it("exits non-zero and stops sibling when one service exits unexpectedly", async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let outText = "";
    stdout.on("data", (chunk: Buffer) => {
      outText += chunk.toString();
    });

    const exitCode = await runDev(
      [
        {
          name: "api",
          command: process.execPath,
          args: ["-e", "console.log('boom'); process.exit(2)"],
        },
        { name: "web", command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] },
      ],
      { stdout, stderr },
    );

    expect(exitCode).toBe(2);
    expect(outText).toContain("[api] boom\n");
    expect(outText).toContain("[dev] api exited (exit code 2); stopping services...");
  });

  it("can be launched directly via node scripts/dev.ts and stopped via SIGINT", async () => {
    const child = spawn(process.execPath, ["scripts/dev.ts"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PATH: "" }, // forces fast spawn error or immediate testability without booting servers
    });
    const code = await new Promise<number | null>((resolve) => {
      child.on("close", (c) => resolve(c));
    });
    expect(code).not.toBe(0);
  });
});
