import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  capabilitySchema,
  defineRecomputedTaskType,
  RECOMPUTE_EXECUTOR,
  TASK_TYPES,
  TaskTypeRegistry,
  taskSpecSchema,
  taskTypes,
  taskTypeVersion,
  type VerifyHost,
} from "../src/index.ts";
import { runJsFunctionTestsIsolated } from "../src/js-function-runner.ts";
import { computeTaskOutput } from "../src/task-type-runner.ts";
import { CASES } from "./conformance/index.ts";

const host: VerifyHost = {
  compute: (definition, spec) => computeTaskOutput(definition, spec, { timeoutMs: 20_000 }),
  runJsTests: (spec, code) => runJsFunctionTestsIsolated(spec, code, { timeoutMs: 20_000 }),
};
/** How long a run took is the one thing allowed to change. */
const stable = ({ durationMs: _, ...report }: Record<string, unknown>) => report;

it("has conformance cases for exactly the registered types", () => {
  const registered = taskTypes.list().map(({ name, version }) => `${name}@${version}`);
  expect(Object.keys(CASES).sort()).toEqual(registered.sort());
});

describe.each(taskTypes.list())("$name@$version", (definition) => {
  const cases = CASES[`${definition.name}@${definition.version}`];
  if (!cases) throw new Error(`no conformance cases for ${definition.name}`);

  const check = async (given: { spec: unknown; output: unknown }) => {
    const spec = definition.specSchema.parse(given.spec);
    const output = definition.outputSchema.parse(given.output);
    const before = JSON.stringify([spec, output]);
    const first = await definition.verify(spec, output, host);
    const second = await definition.verify(spec, output, host);
    expect(stable(second)).toEqual(stable(first));
    expect(JSON.stringify([spec, output])).toBe(before);
    return first;
  };

  it("is accepted by the shared schemas under its own name", () => {
    for (const { spec } of cases.accepted) {
      expect(taskTypes.forSpec(spec)).toBe(definition);
      expect(taskSpecSchema.safeParse(spec).success).toBe(true);
    }
    expect(capabilitySchema.safeParse({ taskType: definition.name }).success).toBe(true);
  });

  it.each(cases.accepted)(
    "verifies: $name",
    async (given) => {
      expect(await check(given)).toMatchObject({ matches: true });
    },
    60_000,
  );

  it.skipIf(!definition.compute).each(cases.accepted)(
    "computes the accepted output: $name",
    async ({ spec, output }) => {
      const computed = await computeTaskOutput(definition, definition.specSchema.parse(spec), {
        timeoutMs: 20_000,
      });
      expect(computed).toEqual({ ok: true, output });
    },
    60_000,
  );

  if (cases.mismatched.length) {
    it.each(cases.mismatched)(
      "does not verify: $name",
      async (given) => {
        expect(await check(given)).toMatchObject({ matches: false });
      },
      120_000,
    );
  }

  it.each(cases.rejectedSpecs)("refuses a spec with $name", ({ value }) => {
    expect(definition.specSchema.safeParse(value).success).toBe(false);
    expect(taskSpecSchema.safeParse(value).success).toBe(false);
  });

  it.each(cases.rejectedOutputs)("refuses an output with $name", ({ value }) => {
    expect(definition.outputSchema.safeParse(value).success).toBe(false);
  });
});

describe("registry", () => {
  const upper = (version: number, compute: (text: string) => string) =>
    defineRecomputedTaskType({
      name: "upper",
      version,
      specSchema: z.object({
        type: z.literal("upper"),
        version: z.literal(version),
        text: z.string(),
      }),
      outputSchema: z.object({ text: z.string() }),
      capabilitySchema: z.object({ taskType: z.literal("upper") }),
      compute: (spec) => ({ text: compute(spec.text) }),
      executorKey: RECOMPUTE_EXECUTOR,
    });
  const v1 = upper(1, (text) => text.toUpperCase());
  const v2 = upper(2, (text) => text.trim().toUpperCase());
  const spec = { type: "upper", version: 1, text: " a" };

  it("lists each type name once", () => {
    expect(new Set(TASK_TYPES).size).toBe(TASK_TYPES.length);
    expect(new TaskTypeRegistry([v2, v1]).names()).toEqual(["upper"]);
  });

  it("refuses a duplicate name and version, and a bad version", () => {
    expect(() => new TaskTypeRegistry([v1, v1])).toThrow("duplicate task type upper@1");
    expect(() => new TaskTypeRegistry([{ ...v1, version: 0 }])).toThrow("positive integer");
  });

  it("does not know other types or versions", () => {
    expect(taskTypes.get("nope")).toBeUndefined();
    expect(taskTypes.get("csv-aggregate", 2)).toBeUndefined();
    expect(taskTypes.get("constructor")).toBeUndefined();
    expect(taskTypes.forSpec(null)).toBeUndefined();
    const known = CASES["python@1"]?.accepted[0]?.spec as object;
    expect(taskSpecSchema.safeParse({ ...known, version: 2 }).success).toBe(false);
    expect(taskSpecSchema.safeParse({ ...known, type: "nope" }).success).toBe(false);
  });

  it("treats a stored spec without a version as version 1", () => {
    const { version: _, ...old } = spec;
    expect(new TaskTypeRegistry([v1, v2]).forSpec(old)).toBe(v1);
    expect(taskTypeVersion({ version: "2" })).toBeNaN();
  });

  it("keeps version 1 tasks valid and checked by version 1 when version 2 is added", async () => {
    const both = new TaskTypeRegistry([v1, v2]);
    const schema = both.specSchema();
    expect(schema.safeParse(spec).success).toBe(true);
    expect(schema.safeParse({ ...spec, version: 2 }).success).toBe(true);
    expect(schema.safeParse({ ...spec, version: 3 }).success).toBe(false);
    expect(both.latest("upper")).toBe(v2);

    const checked = both.forSpec(spec);
    expect(await checked?.verify(spec, { text: " A" })).toMatchObject({ matches: true });
    expect(await checked?.verify(spec, { text: "A" })).toMatchObject({ matches: false });
  });
});
