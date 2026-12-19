import {
  hashJson,
  type JsonSchemaValidateSpec,
  jsonSchemaValidateSpecSchema,
} from "@agentflow/shared";
import type { TaskExecutor } from "./index.ts";

/** Build the executor with a caller-provided execution adapter. */
export function jsonSchemaValidateExecutor(
  execute: (spec: JsonSchemaValidateSpec, timeoutMs: number) => Promise<unknown>,
): TaskExecutor {
  return {
    taskType: "json-schema-validate",
    id: "agentflow-reference/json-schema-validate@1",
    description: "deterministic JSON Schema validation",
    verifiedClaim: "matches the platform's deterministic recomputation",

    evaluate(spec) {
      const parsed = jsonSchemaValidateSpecSchema.safeParse(spec);
      return parsed.success
        ? { accept: true, reasons: [] }
        : {
            accept: false,
            reasons: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
          };
    },

    async execute(spec, { timeoutMs }) {
      const parsed = jsonSchemaValidateSpecSchema.parse(spec);
      const started = new Date();
      const output = await execute(parsed, timeoutMs);
      const finished = new Date();
      return {
        output,
        evidence: {
          executor: this.id,
          specSha256: await hashJson(parsed),
          outputSha256: await hashJson(output),
          startedAt: started.toISOString(),
          finishedAt: finished.toISOString(),
          durationMs: finished.getTime() - started.getTime(),
        },
      };
    },

    summarize(output) {
      const results = (output as { results?: unknown[] })?.results;
      return `validated ${Array.isArray(results) ? results.length : 0} documents`;
    },
  };
}
