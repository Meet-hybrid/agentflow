import { fileURLToPath } from "node:url";
import { type IsolatedOptions, runIsolated } from "./isolated-runner.ts";
import { type ComputeResult, computeOutput, type TaskTypeDefinition } from "./task-type.ts";

const WORKER = fileURLToPath(new URL("./task-type-worker.ts", import.meta.url));

/**
 * Computes the expected output of a registered type. Types marked `isolated`
 * run in a separate, time-limited process: a client's pattern can backtrack
 * for minutes and must never block the caller.
 */
export async function computeTaskOutput(
  definition: TaskTypeDefinition,
  spec: unknown,
  opts: IsolatedOptions,
): Promise<ComputeResult> {
  if (!definition.isolated) return computeOutput(definition, spec);
  const result = await runIsolated<{ output: unknown }>(WORKER, spec, opts);
  return "error" in result ? { ok: false, error: result.error } : { ok: true, ...result };
}
