import { describe, expect, it } from "vitest";
import {
  MAX_REGEX_MATCHES,
  type RegexExtractSpec,
  regexExtractSpecSchema,
  regexExtractTaskType,
  runRegexExtract,
  TaskInputError,
} from "../src/index.ts";
import { computeTaskOutput } from "../src/task-type-runner.ts";

const spec = (overrides: Partial<RegexExtractSpec> = {}): RegexExtractSpec => ({
  type: "regex-extract",
  version: 1,
  text: "order A-12, order B-7, order a-3",
  pattern: "[A-Z]-\\d+",
  flags: "",
  ...overrides,
});

describe("regex-extract", () => {
  it("returns every match in order, with or without the global flag", () => {
    expect(runRegexExtract(spec())).toEqual({ matches: ["A-12", "B-7"] });
    expect(runRegexExtract(spec({ flags: "g" }))).toEqual({ matches: ["A-12", "B-7"] });
    expect(runRegexExtract(spec({ flags: "i" }))).toEqual({ matches: ["A-12", "B-7", "a-3"] });
    expect(runRegexExtract(spec({ pattern: "zzz" }))).toEqual({ matches: [] });
  });

  it("finishes on patterns that match nothing at all", () => {
    expect(runRegexExtract(spec({ text: "ab", pattern: "x*" })).matches).toEqual(["", "", ""]);
  });

  it("refuses invalid patterns, bad flags and nested quantifiers", () => {
    for (const bad of [{ pattern: "(" }, { flags: "gg" }, { flags: "z" }, { pattern: "(a+)+b" }]) {
      expect(regexExtractSpecSchema.safeParse(spec(bad)).success).toBe(false);
    }
    expect(regexExtractSpecSchema.safeParse(spec()).success).toBe(true);
  });

  it("limits the number and size of matches", () => {
    const many = spec({ text: "a".repeat(MAX_REGEX_MATCHES + 1), pattern: "a" });
    expect(() => runRegexExtract(many)).toThrow(TaskInputError);
    expect(() => runRegexExtract(spec({ text: "a".repeat(5000), pattern: "a+" }))).toThrow(
      /match is larger/,
    );
  });

  it("gives the same result in the isolated runner", async () => {
    expect(await computeTaskOutput(regexExtractTaskType, spec(), { timeoutMs: 20_000 })).toEqual({
      ok: true,
      output: runRegexExtract(spec()),
    });
  }, 30_000);

  it("stops a slow pattern that passes the static check at the time limit", async () => {
    const slow = spec({ text: "a".repeat(60), pattern: "(a|a)*b" });
    expect(regexExtractSpecSchema.safeParse(slow).success).toBe(true);
    expect(await computeTaskOutput(regexExtractTaskType, slow, { timeoutMs: 1500 })).toEqual({
      ok: false,
      error: expect.stringContaining("time limit exceeded"),
    });
  }, 30_000);
});
