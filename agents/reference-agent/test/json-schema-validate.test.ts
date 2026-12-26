import { hashJson, type JsonSchemaValidateSpec, runJsonSchemaValidate } from "@agentflow/shared";
import { describe, expect, it } from "vitest";
import { createExecutors } from "../src/executors/index.ts";
import {
  jsonSchemaValidateExecutor,
  jsonSchemaValidateExecutorFor,
} from "../src/executors/json-schema-validate.ts";
import { SandboxError } from "../src/sandbox.ts";

const spec: JsonSchemaValidateSpec = {
  type: "json-schema-validate",
  version: 1,
  schema: {
    type: "object",
    properties: { name: { type: "string" }, age: { type: "integer", minimum: 0 } },
    required: ["name"],
  },
  documents: [{ name: "ada", age: 36 }, { age: 3 }, { name: "bob", age: -1 }, "nope"],
};

describe("json-schema-validate executor", () => {
  it("is registered by createExecutors, on the default process sandbox", () => {
    const executors = createExecutors();
    expect(executors["json-schema-validate"]).toBe(jsonSchemaValidateExecutor);
    expect(executors["json-schema-validate"]?.description).toMatch(/sandbox/);
  });

  it("builds a separate executor when a sandbox is selected for it", () => {
    const executors = createExecutors({ sandbox: { "json-schema-validate": "process" } });
    const executor = executors["json-schema-validate"];
    expect(executor).toBeDefined();
    expect(executor).not.toBe(jsonSchemaValidateExecutor);
    expect(executor?.id).toBe(jsonSchemaValidateExecutor.id);
  });

  it("validates in the sandbox and returns the platform's recomputed output", async () => {
    const executor = createExecutors()["json-schema-validate"];
    if (!executor) throw new Error("json-schema-validate executor is missing");
    const result = await executor.execute(spec, { timeoutMs: 10_000 });
    expect(result.output).toEqual(runJsonSchemaValidate(spec));
    expect(result.output).toEqual({
      results: [
        { index: 0, valid: true },
        { index: 1, valid: false },
        { index: 2, valid: false },
        { index: 3, valid: false },
      ],
    });
    expect(result.evidence.executor).toBe("agentflow-reference/json-schema-validate@1");
    expect(result.evidence.specSha256).toBe(await hashJson(spec));
    expect(result.evidence.outputSha256).toBe(await hashJson(result.output));
    expect(executor.summarize(result.output)).toBe("validated 4 documents");
  });

  it("reports an uncompilable schema as a task error from the sandbox", async () => {
    const bad = { ...spec, schema: { type: "not-a-json-type" } };
    expect(jsonSchemaValidateExecutor.evaluate(bad, {}).accept).toBe(true);
    const failure = jsonSchemaValidateExecutorFor().execute(bad, { timeoutMs: 10_000 });
    await expect(failure).rejects.toBeInstanceOf(SandboxError);
    await expect(failure).rejects.toMatchObject({ kind: "task_error" });
    await expect(failure).rejects.toThrow(/invalid JSON Schema/);
  });

  it("rejects malformed input before starting the sandbox", async () => {
    const empty = { ...spec, documents: [] };
    expect(jsonSchemaValidateExecutor.evaluate(empty, {}).accept).toBe(false);
    expect(jsonSchemaValidateExecutor.evaluate(spec, {}).accept).toBe(true);
    await expect(jsonSchemaValidateExecutor.execute(empty, { timeoutMs: 10_000 })).rejects.toThrow(
      /documents/,
    );
  });
});
