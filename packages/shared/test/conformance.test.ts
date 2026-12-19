/**
 * Shared task-type contract / conformance test suite.
 *
 * Every registered built-in `(name, version)` in `taskTypeRegistry` is checked
 * against the same invariants:
 * - specSchema accepts valid and boundary specs and rejects malformed/oversized specs
 * - outputSchema accepts valid outputs and rejects malformed/oversized outputs
 * - capabilitySchema accepts a valid capability declaration
 * - verify() matches on a known-good output, rejects a wrong output, handles
 *   hostile inputs safely, and is deterministic across repeated invocations.
 */
import { describe, expect, it } from "vitest";
import {
  hashJson,
  MAX_CSV_BYTES,
  MAX_JS_CODE_BYTES,
  MAX_JS_SPEC_BYTES,
  runCsvAggregate,
  taskTypeRegistry,
} from "../src/index.ts";

interface ConformanceCase {
  validCapability: Record<string, unknown>;
  validSpec: Record<string, unknown>;
  boundarySpec: Record<string, unknown>;
  invalidSpecs: Record<string, unknown>[];
  unexecutableSpec?: Record<string, unknown>;
  validOutput: unknown;
  wrongOutput: unknown;
  hostileOutput: unknown;
  invalidOutputs: unknown[];
}

const VALID_CSV_SPEC = {
  type: "csv-aggregate" as const,
  version: 1 as const,
  csv: "region,amount\nnorth,10.50\nsouth,4.25\nnorth,2.25",
  groupBy: "region",
  metrics: [{ column: "amount", op: "sum" as const }],
  decimals: 2,
};

const VALID_CSV_OUTPUT = runCsvAggregate(VALID_CSV_SPEC);

const VALID_JS_SPEC = {
  type: "js-function" as const,
  version: 1 as const,
  functionName: "double",
  prompt: "Returns twice the input number.",
  tests: [
    { args: [0], expected: 0 },
    { args: [21], expected: 42 },
  ],
};

const CASES: Record<string, ConformanceCase> = {
  "csv-aggregate@1": {
    validCapability: { taskType: "csv-aggregate", maxRows: 1_000 },
    validSpec: VALID_CSV_SPEC,
    boundarySpec: {
      type: "csv-aggregate",
      version: 1,
      csv: "k,v\na,0",
      groupBy: "k",
      metrics: [{ column: "v", op: "count" }],
      decimals: 0,
    },
    invalidSpecs: [
      { type: "csv-aggregate", version: 2, csv: "a\n1", groupBy: "a", metrics: [], decimals: 2 },
      {
        type: "csv-aggregate",
        version: 1,
        csv: "a\n".repeat(Math.ceil(MAX_CSV_BYTES / 2) + 5),
        groupBy: "a",
        metrics: [{ column: "a", op: "count" }],
        decimals: 2,
      },
    ],
    unexecutableSpec: {
      type: "csv-aggregate",
      version: 1,
      csv: "region,amount\nnorth,not-a-number",
      groupBy: "region",
      metrics: [{ column: "amount", op: "sum" }],
      decimals: 2,
    },
    validOutput: VALID_CSV_OUTPUT,
    wrongOutput: {
      ...VALID_CSV_OUTPUT,
      rows: [
        ["north", "0.00"],
        ["south", "0.00"],
      ],
    },
    hostileOutput: {
      columns: ["__proto__", "constructor"],
      rows: [["pollute", "1"]],
      inputRows: 1,
    },
    invalidOutputs: [
      null,
      { columns: "not-an-array", rows: [], inputRows: 0 },
      { columns: ["a".repeat(250)], rows: [], inputRows: 0 },
    ],
  },
  "js-function@1": {
    validCapability: { taskType: "js-function" },
    validSpec: VALID_JS_SPEC,
    boundarySpec: {
      ...VALID_JS_SPEC,
      tests: [{ args: [-1], expected: -2 }],
    },
    invalidSpecs: [
      { ...VALID_JS_SPEC, version: 2 },
      { ...VALID_JS_SPEC, functionName: "123invalid" },
      { ...VALID_JS_SPEC, prompt: "x".repeat(MAX_JS_SPEC_BYTES + 1) },
    ],
    validOutput: { language: "javascript", code: "function double(n) { return n * 2; }" },
    wrongOutput: { language: "javascript", code: "function double(n) { return n * 3; }" },
    hostileOutput: {
      language: "javascript",
      code: "function double(n) { throw new Error('boom'); }",
    },
    invalidOutputs: [
      null,
      { language: "javascript", code: "" },
      { language: "python", code: "def double(n): return n * 2" },
      { language: "javascript", code: "a".repeat(MAX_JS_CODE_BYTES + 1) },
    ],
  },
};

describe("task-type conformance suite", () => {
  const registered = taskTypeRegistry.list();

  it("provides conformance fixtures for every registered built-in task type", () => {
    for (const def of registered) {
      const key = `${def.name}@${def.version}`;
      expect(CASES[key], `missing conformance fixture for ${key}`).toBeDefined();
    }
  });

  for (const def of registered) {
    const key = `${def.name}@${def.version}`;
    const fixture = CASES[key];
    if (!fixture) continue;
    describe(key, () => {
      it("validates capability, valid spec, boundary spec, and rejects invalid specs", () => {
        expect(def.capabilitySchema.safeParse(fixture.validCapability).success).toBe(true);
        const parsedValid = def.specSchema.safeParse(fixture.validSpec);
        expect(parsedValid.success).toBe(true);
        const parsedBoundary = def.specSchema.safeParse(fixture.boundarySpec);
        expect(parsedBoundary.success).toBe(true);

        for (const bad of fixture.invalidSpecs) {
          expect(def.specSchema.safeParse(bad).success).toBe(false);
        }

        if (fixture.unexecutableSpec && def.validateExecutable) {
          const parsedUnexec = def.specSchema.parse(fixture.unexecutableSpec);
          expect(() => def.validateExecutable?.(parsedUnexec)).toThrow();
        }
      });

      it("validates outputs and rejects malformed or oversized outputs", () => {
        expect(def.outputSchema.safeParse(fixture.validOutput).success).toBe(true);
        expect(def.outputSchema.safeParse(fixture.wrongOutput).success).toBe(true);
        expect(def.outputSchema.safeParse(fixture.hostileOutput).success).toBe(true);
        for (const bad of fixture.invalidOutputs) {
          expect(def.outputSchema.safeParse(bad).success).toBe(false);
        }
      });

      it("verifies valid, wrong, and hostile outputs deterministically", async () => {
        const spec = def.specSchema.parse(fixture.validSpec);
        const validOut = def.outputSchema.parse(fixture.validOutput);
        const validHash = await hashJson(validOut);

        const first = await def.verify({ spec, output: validOut, outputSha256: validHash });
        const second = await def.verify({ spec, output: validOut, outputSha256: validHash });
        expect(first.matches).toBe(true);
        expect(second.matches).toBe(true);
        expect(first.method).toBe(second.method);
        expect(first.outputSha256).toBe(validHash);
        expect(second.outputSha256).toBe(validHash);
        expect(first.expectedOutputSha256).toBe(second.expectedOutputSha256);

        const wrongOut = def.outputSchema.parse(fixture.wrongOutput);
        const wrongHash = await hashJson(wrongOut);
        const wrongReport = await def.verify({ spec, output: wrongOut, outputSha256: wrongHash });
        expect(wrongReport.matches).toBe(false);

        const hostileOut = def.outputSchema.parse(fixture.hostileOutput);
        const hostileHash = await hashJson(hostileOut);
        const hostileReport = await def.verify({
          spec,
          output: hostileOut,
          outputSha256: hostileHash,
        });
        expect(hostileReport.matches).toBe(false);
      }, 30_000);
    });
  }
});
