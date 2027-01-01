import { describe, expect, it } from "vitest";
import {
  jsonSchemaValidateSpecSchema,
  jsonSchemaValidateTaskType,
  MAX_DOCUMENT_BYTES,
  MAX_DOCUMENTS,
  MAX_SCHEMA_BYTES,
  runJsonSchemaValidate,
  TaskInputError,
  taskSpecSchema,
} from "../src/index.ts";
import { computeTaskOutput } from "../src/task-type-runner.ts";

const spec = {
  type: "json-schema-validate" as const,
  version: 1 as const,
  schema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] },
  documents: [{ n: 1 }, { n: "1" }, null],
};

describe("json-schema-validate", () => {
  it("preserves document order and recomputes deterministically", () => {
    expect(taskSpecSchema.parse(spec)).toEqual(spec);
    const expected = {
      results: [
        { index: 0, valid: true },
        { index: 1, valid: false },
        { index: 2, valid: false },
      ],
    };
    expect(runJsonSchemaValidate(spec)).toEqual(expected);
    expect(runJsonSchemaValidate(spec)).toEqual(expected);
  });

  it("supports boolean schemas and local references", () => {
    expect(runJsonSchemaValidate({ ...spec, schema: false }).results.every((r) => !r.valid)).toBe(
      true,
    );
    expect(
      runJsonSchemaValidate({
        ...spec,
        schema: { definitions: { n: { type: "integer" } }, $ref: "#/definitions/n" },
        documents: [1, "1"],
      }).results.map((r) => r.valid),
    ).toEqual([true, false]);
  });

  it("rejects invalid schemas and non-JSON documents", () => {
    expect(() => runJsonSchemaValidate({ ...spec, schema: { type: "nonsense" } })).toThrow(
      TaskInputError,
    );
    expect(
      jsonSchemaValidateSpecSchema.safeParse({ ...spec, documents: [undefined] }).success,
    ).toBe(false);
    expect(jsonSchemaValidateSpecSchema.safeParse({ ...spec, documents: [] }).success).toBe(false);
  });

  it("enforces UTF-8 size and count limits before validation", () => {
    for (const input of [
      { ...spec, schema: { description: "x".repeat(MAX_SCHEMA_BYTES) } },
      { ...spec, documents: ["é".repeat(MAX_DOCUMENT_BYTES / 2)] },
      { ...spec, documents: Array(5).fill("x".repeat(MAX_DOCUMENT_BYTES - 2)) },
      { ...spec, documents: Array(MAX_DOCUMENTS + 1).fill(null) },
    ]) {
      expect(jsonSchemaValidateSpecSchema.safeParse(input).success).toBe(false);
    }
  });

  it("gives the same result, and the same schema errors, in the isolated runner", async () => {
    expect(
      await computeTaskOutput(jsonSchemaValidateTaskType, spec, { timeoutMs: 20_000 }),
    ).toEqual({ ok: true, output: runJsonSchemaValidate(spec) });
    expect(
      await computeTaskOutput(
        jsonSchemaValidateTaskType,
        { ...spec, schema: { type: "nonsense" } },
        { timeoutMs: 20_000 },
      ),
    ).toEqual({ ok: false, error: expect.stringContaining("invalid JSON Schema") });
  }, 45_000);

  it("stops a slow pattern at the time limit", async () => {
    const slow = {
      ...spec,
      schema: { type: "string", pattern: "^(a|a)*b$" },
      documents: ["a".repeat(60)],
    };
    expect(jsonSchemaValidateSpecSchema.safeParse(slow).success).toBe(true);
    expect(await computeTaskOutput(jsonSchemaValidateTaskType, slow, { timeoutMs: 1500 })).toEqual({
      ok: false,
      error: expect.stringContaining("time limit exceeded"),
    });
  }, 30_000);
});
