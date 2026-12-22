import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createExecutors } from "../src/executors/index.ts";
import { nativeArgs, runNative } from "../src/executors/native.ts";

describe("native program configuration", () => {
  it("only enables native executors by explicit choice", () => {
    expect(createExecutors()["go-program"]).toBeUndefined();
    expect(createExecutors({ native: ["go", "rust"] })["rust-program"]).toBeDefined();
  });
  it.each(["go", "rust"] as const)("isolates the %s compiler and runtime", (language) => {
    const argv = nativeArgs(language, "test-container");
    expect(argv).toEqual(
      expect.arrayContaining([
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--pull=never",
        "--user=1000:1000",
        "--cpus=1",
        "--memory=512m",
        "--memory-swap=512m",
        "--pids-limit=96",
      ]),
    );
    expect(argv.some((arg) => arg.startsWith("--volume") || arg.startsWith("--mount"))).toBe(false);
  });
});

describe.runIf(process.env.AGENT_TEST_NATIVE_CONTAINERS === "1")("rootless Podman runtime", () => {
  it("runs Go and Rust, blocks host file and network access, and captures stdout", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentflow-native-test-"));
    const fixture = join(dir, "fixture.txt");
    await writeFile(fixture, "Host-only test fixture");
    try {
      await expect(
        runNative(
          "go",
          [
            "package main",
            'import ("os"; "fmt"; "io"; "net"; "time")',
            "func main() {",
            'path, _ := io.ReadAll(os.Stdin); if _, e := os.Stat(string(path)); e == nil { panic("host file exposed") }',
            'if c, e := net.DialTimeout("tcp", "192.0.2.1:80", time.Second); e == nil { c.Close(); panic("network available") }',
            'fmt.Println("isolated")',
            "}",
          ].join("\n"),
          fixture,
          60_000,
        ),
      ).resolves.toBe("isolated\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    await expect(runNative("rust", 'fn main() { println!("ready"); }', "", 60_000)).resolves.toBe(
      "ready\n",
    );
  }, 140_000);

  it("terminates an infinite loop and enforces the memory ceiling", async () => {
    await expect(
      runNative("rust", "fn main() { loop { std::hint::spin_loop(); } }", "", 5_000),
    ).rejects.toMatchObject({ kind: "timeout" });
    await expect(
      runNative(
        "rust",
        "fn main() { let bytes = vec![1u8; 600 * 1024 * 1024]; std::hint::black_box(bytes); }",
        "",
        30_000,
      ),
    ).rejects.toMatchObject({ kind: "task_error" });
  }, 60_000);
});
