import { fileURLToPath } from "node:url";
import { type IsolatedOptions, runIsolated } from "./isolated-runner.ts";
import type { JsonSchemaValidateOutput, JsonSchemaValidateSpec } from "./json-schema-validate.ts";

const WORKER = fileURLToPath(new URL("./json-schema-validate-worker.ts", import.meta.url));

/**
 * Runs `runJsonSchemaValidate` in a separate, time-limited process (see
 * isolated-runner.ts): a schema's `pattern` can backtrack for minutes.
 */
export function runJsonSchemaValidateIsolated(
  spec: JsonSchemaValidateSpec,
  opts: IsolatedOptions,
): Promise<JsonSchemaValidateOutput | { error: string }> {
  return runIsolated<JsonSchemaValidateOutput>(WORKER, spec, opts);
}
