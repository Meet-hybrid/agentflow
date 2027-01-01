/**
 * What a task type declares about itself. The shared schemas, the API and the
 * reference agent read these definitions from registry.ts, so a new type needs
 * no edits there. See docs/development/adding-a-task-type.md.
 */
import type { z } from "zod";
import { hashJson } from "./digest.ts";
import type { JsFunctionSpec, JsTestReport } from "./js-function.ts";

export interface VerificationReport {
  method: string;
  matches: boolean;
  error?: string;
  expectedOutputSha256?: string;
  /** Set by test suites, which time themselves. */
  durationMs?: number;
  [detail: string]: unknown;
}

export type ComputeResult = { ok: true; output: unknown } | { ok: false; error: string };

/**
 * What `verify` may ask its caller to do. Running untrusted code needs a
 * separate process, which this browser-safe package cannot start itself.
 */
export interface VerifyHost {
  /** Runs `definition.compute`; without it, `compute` runs in this process. */
  compute?(definition: TaskTypeDefinition, spec: unknown): Promise<ComputeResult>;
  /** Runs a js-function submission against its tests, isolated. */
  runJsTests?(spec: JsFunctionSpec, code: string): Promise<JsTestReport>;
}

export interface TaskTypeDefinition<
  Name extends string = string,
  Spec extends z.ZodType = z.ZodType,
  Output extends z.ZodType = z.ZodType,
  Capability extends z.ZodType = z.ZodType,
> {
  name: Name;
  /** Matches the spec's `version`. A stored task always uses its own version. */
  version: number;
  specSchema: Spec;
  /** Format and size limits of a submitted output. */
  outputSchema: Output;
  /** What an agent declares to take tasks of this type. */
  capabilitySchema: Capability;
  /** Computes the one correct output. Only for types checked by recomputation. */
  compute?(spec: z.output<Spec>): unknown;
  /** True when `compute` can be slow on hostile input and needs its own process. */
  isolated: boolean;
  /** Checks an output that already passed `outputSchema`. Same input, same result. */
  verify(
    spec: z.output<Spec>,
    output: z.output<Output>,
    host?: VerifyHost,
  ): Promise<VerificationReport>;
  /**
   * Which reference-agent executor does the work. `RECOMPUTE_EXECUTOR` runs
   * `compute` in the sandbox; null means the reference agent takes no such tasks.
   */
  executorKey: string | null;
}

export const RECOMPUTE_EXECUTOR = "recompute";

type DefinitionInput<
  Name extends string,
  Spec extends z.ZodType,
  Output extends z.ZodType,
  Capability extends z.ZodType,
> = Omit<TaskTypeDefinition<Name, Spec, Output, Capability>, "compute" | "isolated">;

/** Defines a type with its own `verify`, such as a test suite or a human review. */
export function defineTaskType<
  const Name extends string,
  Spec extends z.ZodType,
  Output extends z.ZodType,
  Capability extends z.ZodType,
>(
  input: DefinitionInput<Name, Spec, Output, Capability>,
): TaskTypeDefinition<Name, Spec, Output, Capability> {
  return { ...input, isolated: false };
}

/** Defines a type whose output is recomputed and compared by hash. */
export function defineRecomputedTaskType<
  const Name extends string,
  Spec extends z.ZodType,
  Output extends z.ZodType,
  Capability extends z.ZodType,
>(
  input: Omit<DefinitionInput<Name, Spec, Output, Capability>, "verify"> & {
    compute(spec: z.output<Spec>): z.output<Output>;
    isolated?: boolean;
  },
): TaskTypeDefinition<Name, Spec, Output, Capability> {
  const definition: TaskTypeDefinition<Name, Spec, Output, Capability> = {
    ...input,
    isolated: input.isolated ?? false,
    async verify(spec, output, host) {
      const method = "deterministic-recompute";
      const expected = host?.compute
        ? await host.compute(definition, spec)
        : computeOutput(definition, spec);
      if (!expected.ok) return { method, matches: false, error: expected.error };
      const expectedOutputSha256 = await hashJson(expected.output);
      return {
        method,
        matches: expectedOutputSha256 === (await hashJson(output)),
        expectedOutputSha256,
      };
    },
  };
  return definition;
}

/** Runs `compute` in this process and reports a failure instead of throwing. */
export function computeOutput(definition: TaskTypeDefinition, spec: unknown): ComputeResult {
  if (!definition.compute) return { ok: false, error: `${definition.name} has no single output` };
  try {
    return { ok: true, output: definition.compute(spec) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** For types where only the format is checked and people judge the content. */
export const verifyFormatOnly = async (): Promise<VerificationReport> => ({
  method: "output-schema",
  matches: true,
});
