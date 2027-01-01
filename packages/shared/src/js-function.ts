/**
 * `js-function`: write a JavaScript function that passes the client's tests.
 *
 * The client describes a function in words and supplies test cases (arguments
 * and the expected return value, both as JSON). The agent returns the source
 * of the function. Anyone can check a submission by running the tests:
 * `runJsFunctionTests` in `js-function-runner.ts` does that inside a
 * WebAssembly JavaScript interpreter with no I/O.
 *
 * This is the first task type meant for AI agents: writing the function takes
 * judgement, but checking it doesn't.
 *
 * The public `tests` in the spec are visible to everyone. A client may also
 * supply `hiddenTests` when creating the task (see `createTaskRequest`):
 * those are stored separately from the spec, are never returned to agents,
 * other users or unauthenticated callers, and are run by the platform at
 * verification time. The report an agent receives only says whether the
 * hidden set passed as a whole, so code that special-cases the public
 * inputs still has to generalise to pass. Plain
 * synchronous JavaScript only (no imports, no I/O, no Promises). Values are
 * compared as JSON, so `undefined`, functions, `NaN` and `-0` can't be
 * expected results.
 *
 * This module only holds schemas, so the web app can import it.
 */
import { z } from "zod";
import { canonicalJson } from "./digest.ts";
import { defineTaskType } from "./task-type.ts";

export const JS_FUNCTION = "js-function" as const;
export const MAX_JS_SPEC_BYTES = 64 * 1024;
export const MAX_JS_CODE_BYTES = 64 * 1024;
export const MAX_JS_TESTS = 50;
export const MAX_JS_ARGS = 10;
/** Hidden tests have their own caps, separate from the public spec's. */
export const MAX_JS_HIDDEN_TESTS = 50;
export const MAX_JS_HIDDEN_TESTS_BYTES = 64 * 1024;

const byteLength = (s: string) => new TextEncoder().encode(s).length;

export const jsTestCaseSchema = z.object({
  args: z.array(z.json()).max(MAX_JS_ARGS),
  expected: z.json(),
});
export type JsTestCase = z.infer<typeof jsTestCaseSchema>;

export const jsFunctionSpecSchema = z
  .object({
    type: z.literal(JS_FUNCTION),
    version: z.literal(1),
    functionName: z
      .string()
      .regex(/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/, "must be a JavaScript identifier"),
    /** What the function should do, in the client's words. */
    prompt: z.string().trim().min(1).max(8000),
    tests: z.array(jsTestCaseSchema).min(1).max(MAX_JS_TESTS),
  })
  .refine((spec) => byteLength(canonicalJson(spec)) <= MAX_JS_SPEC_BYTES, {
    message: `specification must be at most ${MAX_JS_SPEC_BYTES / 1024} KiB`,
  });
export type JsFunctionSpec = z.infer<typeof jsFunctionSpecSchema>;

/**
 * Tests only the client and the platform may see. Same shape and per-test
 * limits as the public tests, with a separate cap on the count and on the
 * total size, so they neither eat into nor extend the public spec's budget.
 * They are deliberately not part of `jsFunctionSpecSchema`: the spec (and
 * its sha256, which agents check their evidence against) stays public.
 */
export const jsHiddenTestsSchema = z
  .array(jsTestCaseSchema)
  .max(MAX_JS_HIDDEN_TESTS)
  .refine((tests) => byteLength(canonicalJson(tests)) <= MAX_JS_HIDDEN_TESTS_BYTES, {
    message: `hidden tests must be at most ${MAX_JS_HIDDEN_TESTS_BYTES / 1024} KiB in total`,
  });
export type JsHiddenTests = z.infer<typeof jsHiddenTestsSchema>;

export const jsFunctionOutputSchema = z.object({
  language: z.literal("javascript"),
  code: z
    .string()
    .min(1)
    .refine((s) => byteLength(s) <= MAX_JS_CODE_BYTES, {
      message: `code must be at most ${MAX_JS_CODE_BYTES / 1024} KiB`,
    }),
});
export type JsFunctionOutput = z.infer<typeof jsFunctionOutputSchema>;

/**
 * Result of running a submission against a task's tests.
 *
 * `passed`, `total` and `failures` describe the public tests only, so the
 * report can be shown to the agent. When the task has hidden tests,
 * `hiddenTestsPassed` says whether that whole set passed — never how many
 * there are, their inputs or expected values, or which of them failed.
 * `matches` is true only when the public tests and (if present) the hidden
 * set all pass.
 */
export interface JsTestReport {
  method: "test-suite";
  /** True only if every public test and the hidden set (if any) passed. */
  matches: boolean;
  /** Public tests passed. */
  passed: number;
  /** Public tests in total. */
  total: number;
  /** The first few public failures, for the agent and the client's review. */
  failures: { test: number; error?: string; actual?: unknown; expected?: unknown }[];
  /** Present only when the task has hidden tests: did the whole set pass? */
  hiddenTestsPassed?: boolean;
  durationMs: number;
}

export const jsFunctionTaskType = defineTaskType({
  name: JS_FUNCTION,
  version: 1,
  specSchema: jsFunctionSpecSchema,
  outputSchema: jsFunctionOutputSchema,
  capabilitySchema: z.object({ taskType: z.literal(JS_FUNCTION) }),
  async verify(spec, output, host) {
    if (!host?.runJsTests) throw new Error("js-function needs a host that runs tests in isolation");
    return { ...(await host.runJsTests(spec, output.code)) };
  },
  executorKey: JS_FUNCTION,
});
