import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  capabilitySchema,
  createTaskRequest,
  createTaskTypeRegistry,
  DuplicateTaskTypeError,
  getTaskType,
  hashJson,
  listTaskTypeNames,
  listTaskTypes,
  registerTaskType,
  type TaskTypeDefinition,
  taskListQuery,
  taskSpecSchema,
  taskTypeRegistry,
  UnknownTaskTypeError,
} from "../src/index.ts";

function makeWordCountDef(
  version: number,
  mode: "words" | "chars" = "words",
): TaskTypeDefinition<
  { type: "word-count"; version: number; text: string },
  { count: number },
  { taskType: "word-count" }
> {
  return {
    name: "word-count",
    version,
    specSchema: z.object({
      type: z.literal("word-count"),
      version: z.literal(version),
      text: z.string().min(1).max(1_000),
    }),
    outputSchema: z.object({
      count: z.number().int().nonnegative(),
    }),
    capabilitySchema: z.object({
      taskType: z.literal("word-count"),
    }),
    executorKey: `word-count-v${version}`,
    validateExecutable(spec) {
      if (spec.text.trim().length === 0) {
        throw new Error("text must contain non-whitespace characters");
      }
    },
    async verify({ spec, outputSha256 }) {
      const count =
        mode === "words" ? spec.text.trim().split(/\s+/).length : spec.text.trim().length;
      const expectedOutputSha256 = await hashJson({ count });
      return {
        method: `word-count-${mode}`,
        matches: expectedOutputSha256 === outputSha256,
        expectedOutputSha256,
        outputSha256,
        durationMs: 0,
      };
    },
  };
}

describe("TaskTypeRegistry", () => {
  afterEach(() => {
    taskTypeRegistry.unregister("word-count", 1);
    taskTypeRegistry.unregister("word-count", 2);
  });

  it("ships built-in csv-aggregate v1 and js-function v1 definitions", () => {
    expect(listTaskTypeNames()).toContain("csv-aggregate");
    expect(listTaskTypeNames()).toContain("js-function");
    expect(getTaskType("csv-aggregate", 1)?.executorKey).toBe("csv-aggregate");
    expect(getTaskType("js-function", 1)?.executorKey).toBe("js-function");
    expect(listTaskTypes().length).toBeGreaterThanOrEqual(2);
  });

  it("rejects duplicate (name, version) registrations", () => {
    const reg = createTaskTypeRegistry();
    reg.register(makeWordCountDef(1));
    expect(() => reg.register(makeWordCountDef(1))).toThrow(DuplicateTaskTypeError);
  });

  it("rejects invalid names, non-positive versions, and unknown lookups", () => {
    const reg = createTaskTypeRegistry();
    expect(() =>
      reg.register({
        ...makeWordCountDef(1),
        name: "Invalid Name!",
      }),
    ).toThrow(/invalid task type name/);
    expect(() =>
      reg.register({
        ...makeWordCountDef(1),
        version: 0,
      }),
    ).toThrow(/invalid version/);
    expect(reg.get("missing", 1)).toBeUndefined();
    expect(() => reg.require("missing", 1)).toThrow(UnknownTaskTypeError);
  });

  it("keeps v1 valid and distinct when v2 is added", async () => {
    const reg = createTaskTypeRegistry();
    const v1 = reg.register(makeWordCountDef(1, "words"));
    const v2 = reg.register(makeWordCountDef(2, "chars"));

    expect(reg.versionsOf("word-count")).toEqual([1, 2]);
    expect(reg.latest("word-count")).toBe(v2);
    expect(reg.get("word-count", 1)).toBe(v1);
    expect(reg.get("word-count", 2)).toBe(v2);
    expect(reg.executorKeyFor("word-count", 1)).toBe("word-count-v1");
    expect(reg.executorKeyFor("word-count", 2)).toBe("word-count-v2");

    const v1Hash = await hashJson({ count: 2 });
    const v2Hash = await hashJson({ count: 11 });
    const r1 = await v1.verify({
      spec: { type: "word-count", version: 1, text: "hello world" },
      output: { count: 2 },
      outputSha256: v1Hash,
    });
    const r2 = await v2.verify({
      spec: { type: "word-count", version: 2, text: "hello world" },
      output: { count: 11 },
      outputSha256: v2Hash,
    });
    expect(r1.matches).toBe(true);
    expect(r2.matches).toBe(true);

    // v1 rejects a v2-only output and vice versa.
    const cross = await v1.verify({
      spec: { type: "word-count", version: 1, text: "hello world" },
      output: { count: 11 },
      outputSha256: v2Hash,
    });
    expect(cross.matches).toBe(false);
  });

  it("dynamically wires newly registered types into shared schemas without code edits", () => {
    // Unknown before registration.
    expect(
      taskSpecSchema.safeParse({ type: "word-count", version: 1, text: "hello world" }).success,
    ).toBe(false);
    expect(capabilitySchema.safeParse({ taskType: "word-count" }).success).toBe(false);
    expect(taskListQuery.safeParse({ taskType: "word-count" }).success).toBe(false);

    registerTaskType(makeWordCountDef(1));

    // Automatically accepted once registered.
    expect(
      taskSpecSchema.safeParse({ type: "word-count", version: 1, text: "hello world" }).success,
    ).toBe(true);
    expect(capabilitySchema.safeParse({ taskType: "word-count" }).success).toBe(true);
    expect(taskListQuery.safeParse({ taskType: "word-count" }).success).toBe(true);

    // Unsupported version of a registered type is rejected clearly.
    const badVersion = taskSpecSchema.safeParse({
      type: "word-count",
      version: 99,
      text: "hello world",
    });
    expect(badVersion.success).toBe(false);

    // createTaskRequest rejects hiddenTests for types that do not declare supportsHiddenTests.
    const withHidden = createTaskRequest.safeParse({
      title: "Word count task",
      description: "Count words in text.",
      reward: "10.0000000",
      deadline: new Date(Date.now() + 86_400_000).toISOString(),
      spec: { type: "word-count", version: 1, text: "hello world" },
      hiddenTests: [{ args: [1], expected: 1 }],
    });
    expect(withHidden.success).toBe(false);
  });
});
