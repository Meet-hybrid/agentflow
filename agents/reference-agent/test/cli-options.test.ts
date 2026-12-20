import { describe, expect, it } from "vitest";
import { parseCliOptions } from "../src/cli-options.ts";

describe("reference agent CLI options", () => {
  it("defaults to run with concurrency 1 and a 30 second shutdown timeout", () => {
    expect(parseCliOptions([], {})).toEqual({
      command: "run",
      concurrency: 1,
      shutdownTimeoutMs: 30_000,
    });
  });

  it("reads --concurrency and --shutdown-timeout-ms flags", () => {
    expect(
      parseCliOptions(["once", "--concurrency", "4", "--shutdown-timeout-ms=10000"], {}),
    ).toEqual({
      command: "once",
      concurrency: 4,
      shutdownTimeoutMs: 10_000,
    });
    expect(parseCliOptions(["--concurrency=3", "run"], {})).toMatchObject({
      command: "run",
      concurrency: 3,
    });
  });

  it("uses the environment when the matching flag is absent, and the flag wins", () => {
    expect(
      parseCliOptions([], { AGENT_CONCURRENCY: "2", AGENT_SHUTDOWN_TIMEOUT_MS: "5000" }),
    ).toMatchObject({ concurrency: 2, shutdownTimeoutMs: 5000 });
    expect(parseCliOptions(["--concurrency", "3"], { AGENT_CONCURRENCY: "2" })).toMatchObject({
      concurrency: 3,
    });
  });

  it("rejects invalid concurrency and timeout values", () => {
    expect(() => parseCliOptions(["--concurrency", "0"], {})).toThrow(
      "--concurrency must be a positive integer",
    );
    expect(() => parseCliOptions(["--concurrency=1.5"], {})).toThrow(
      "--concurrency must be a positive integer",
    );
    expect(() => parseCliOptions(["--concurrency", "abc"], {})).toThrow(
      "--concurrency must be a positive integer",
    );
    expect(() => parseCliOptions(["--concurrency"], {})).toThrow("--concurrency requires a value");
    expect(() => parseCliOptions(["--shutdown-timeout-ms=0"], {})).toThrow(
      "--shutdown-timeout-ms must be a positive integer",
    );
  });

  it("rejects unknown options, extra arguments, and unknown commands", () => {
    expect(() => parseCliOptions(["--bogus"], {})).toThrow("unknown option --bogus");
    expect(() => parseCliOptions(["once", "extra"], {})).toThrow("unexpected argument extra");
    expect(() => parseCliOptions(["delete"], {})).toThrow("unknown command delete");
  });
});
