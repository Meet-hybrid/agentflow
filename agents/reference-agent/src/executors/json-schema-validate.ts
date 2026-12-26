import { fileURLToPath } from "node:url";
import {
  hashJson,
  type JsonSchemaValidateSpec,
  jsonSchemaValidateSpecSchema,
} from "@agentflow/shared";
import { runSandboxed } from "../sandbox.ts";
import type { ExecutorSandboxOptions, TaskExecutor } from "./index.ts";

const ENTRY = fileURLToPath(new URL("./json-schema-validate-entry.ts", import.meta.url));

/**
 * The json-schema-validate executor. Validation runs in the same locked-down
 * sandbox as csv-aggregate (the process sandbox by default, or a container
 * when selected for this executor).
 */
export function jsonSchemaValidateExecutorFor(sandbox: ExecutorSandboxOptions = {}): TaskExecutor {
  return {
    taskType: "json-schema-validate",
    id: "agentflow-reference/json-schema-validate@1",
    description: "deterministic JSON Schema validation running in a sandbox",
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
      const parsed: JsonSchemaValidateSpec = jsonSchemaValidateSpecSchema.parse(spec);
      const started = new Date();
      const output = await runSandboxed(ENTRY, { spec: parsed }, { timeoutMs, ...sandbox });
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

export const jsonSchemaValidateExecutor: TaskExecutor = jsonSchemaValidateExecutorFor();
