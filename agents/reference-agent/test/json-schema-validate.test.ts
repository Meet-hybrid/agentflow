import { hashJson, runJsonSchemaValidate } from "@agentflow/shared";
import { describe, expect, it } from "vitest";
import { jsonSchemaValidateExecutor } from "../src/executors/json-schema-validate.ts";

const spec = {
  type: "json-schema-validate" as const,
  version: 1 as const,
  schema: { type: "string" },
  documents: ["hello", 42],
};

describe("json-schema-validate executor", () => {
  const executor = jsonSchemaValidateExecutor(async (input) => runJsonSchemaValidate(input));

  it("returns the recomputed output and evidence", async () => {
    const result = await executor.execute(spec, { timeoutMs: 10_000 });
    expect(result.output).toEqual(runJsonSchemaValidate(spec));
    expect(result.evidence.specSha256).toBe(await hashJson(spec));
    expect(result.evidence.outputSha256).toBe(await hashJson(result.output));
    expect(result.evidence.executor).toBe("agentflow-reference/json-schema-validate@1");
    expect(executor.summarize(result.output)).toBe("validated 2 documents");
  });

  it("rejects malformed input before invoking the adapter", async () => {
    let called = false;
    const guarded = jsonSchemaValidateExecutor(async () => {
      called = true;
    });
    expect(guarded.evaluate({ ...spec, documents: [] }, {}).accept).toBe(false);
    await expect(
      guarded.execute({ ...spec, documents: [] }, { timeoutMs: 10_000 }),
    ).rejects.toThrow();
    expect(called).toBe(false);
    expect(executor.evaluate(spec, {}).accept).toBe(true);
  });
});
