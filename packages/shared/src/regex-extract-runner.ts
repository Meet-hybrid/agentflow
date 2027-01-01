import { fileURLToPath } from "node:url";
import { type IsolatedOptions, runIsolated } from "./isolated-runner.ts";
import type { RegexExtractSpec } from "./regex-extract.ts";

const WORKER = fileURLToPath(new URL("./regex-extract-worker.ts", import.meta.url));

export type RegexExtractIsolatedOptions = IsolatedOptions;

/** Runs `runRegexExtract` in a separate, time-limited process (see isolated-runner.ts). */
export function runRegexExtractIsolated(
  spec: RegexExtractSpec,
  opts: RegexExtractIsolatedOptions,
): Promise<{ matches: string[] } | { error: string }> {
  return runIsolated<{ matches: string[] }>(WORKER, spec, opts);
}
