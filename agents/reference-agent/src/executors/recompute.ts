import { fileURLToPath } from "node:url";
import { hashJson, taskTypes, taskTypeVersion } from "@agentflow/shared";
import { runSandboxed } from "../sandbox.ts";
import type { ExecutorSandboxOptions, TaskExecutor } from "./index.ts";

const ENTRY = fileURLToPath(new URL("./recompute-entry.ts", import.meta.url));

/**
 * Executor for any registered type with a `compute` function: it runs that
 * function in the sandbox, for the version named in each task's spec.
 */
export function recomputeExecutor(
  taskType: string,
  sandbox: ExecutorSandboxOptions = {},
): TaskExecutor {
  const definitionFor = (spec: unknown) => taskTypes.get(taskType, taskTypeVersion(spec));
  return {
    taskType,
    id: `agentflow-reference/${taskType}@1`,
    description: `deterministic ${taskType} executor running in a sandbox`,
    verifiedClaim: "matches the platform's deterministic recomputation",

    evaluate(spec) {
      const definition = definitionFor(spec);
      if (!definition?.compute) {
        return { accept: false, reasons: [`unsupported ${taskType} version`] };
      }
      const parsed = definition.specSchema.safeParse(spec);
      if (parsed.success) return { accept: true, reasons: [] };
      return {
        accept: false,
        reasons: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      };
    },

    async execute(spec, { timeoutMs }) {
      const definition = definitionFor(spec);
      if (!definition) throw new Error(`unsupported ${taskType} version`);
      const parsed = definition.specSchema.parse(spec);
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

    summarize: () => `computed the ${taskType} output`,
  };
}
