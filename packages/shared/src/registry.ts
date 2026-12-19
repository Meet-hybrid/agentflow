/**
 * Versioned task-type registry and plugin SDK.
 *
 * Every task type (e.g. `csv-aggregate`, `js-function`) declares one
 * `TaskTypeDefinition` per `(name, version)` containing its spec schema,
 * output schema, capability schema, executor key, optional pre-creation
 * executability check, and pure/deterministic `verify` function.
 *
 * Shared schemas, API validation/verification, OpenAPI discovery, and the
 * reference agent executor lookup all read this registry instead of
 * duplicating switch statements.
 */
import { z } from "zod";
import {
  type CsvAggregateOutput,
  type CsvAggregateSpec,
  csvAggregateOutputSchema,
  csvAggregateSpecSchema,
  runCsvAggregate,
} from "./csv-aggregate.ts";
import { hashJson } from "./digest.ts";
import {
  type JsFunctionOutput,
  type JsFunctionSpec,
  type JsTestReport,
  jsFunctionOutputSchema,
  jsFunctionSpecSchema,
  jsHiddenTestsSchema,
} from "./js-function.ts";

export const TASK_TYPE_NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export interface VerifyOptions {
  /** Hard timeout for isolated test execution (ms). */
  timeoutMs?: number;
  /** Optional client-only hidden tests stored alongside the task. */
  hiddenTests?: unknown;
}

export interface VerifyContext<TSpec = unknown, TOutput = unknown> {
  spec: TSpec;
  output: TOutput;
  outputSha256: string;
  options?: VerifyOptions;
}

export interface VerificationReport {
  method: string;
  matches: boolean;
  outputSha256: string;
  durationMs: number;
  expectedOutputSha256?: string;
  passed?: number;
  total?: number;
  failures?: unknown[];
  hiddenTestsPassed?: boolean;
  error?: string;
  [key: string]: unknown;
}

export interface TaskTypeDefinition<
  TSpec extends { type: string; version: number } = { type: string; version: number },
  TOutput = unknown,
  TCap extends { taskType: string } = { taskType: string },
> {
  /** Kebab-case task type name (e.g. `"csv-aggregate"`). */
  readonly name: string;
  /** Positive integer version for this definition (e.g. `1`). */
  readonly version: number;
  /** Zod schema validating task specifications for `(name, version)`. */
  readonly specSchema: z.ZodType<TSpec>;
  /** Zod schema validating submitted outputs (including size bounds). */
  readonly outputSchema: z.ZodType<TOutput>;
  /** Zod schema validating agent capability entries for this task type. */
  readonly capabilitySchema: z.ZodType<TCap>;
  /** Key used by the reference agent to locate an executor implementation. */
  readonly executorKey: string;
  /** Whether tasks of this type may carry client-only `hiddenTests`. */
  readonly supportsHiddenTests?: boolean;
  /**
   * Optional pre-creation check run when creating a draft task. Should throw
   * an Error if the specification is structurally valid JSON but not executable.
   */
  readonly validateExecutable?: (spec: TSpec) => void;
  /**
   * Deterministic verifier that compares a submitted output against the task's
   * specification and returns a stable report for the same input.
   */
  readonly verify: (
    ctx: VerifyContext<TSpec, TOutput>,
  ) => Promise<VerificationReport> | VerificationReport;
}

export class DuplicateTaskTypeError extends Error {
  override name = "DuplicateTaskTypeError";
  readonly taskType: string;
  readonly version: number;
  constructor(taskType: string, version: number) {
    super(`task type "${taskType}" version ${version} is already registered`);
    this.taskType = taskType;
    this.version = version;
  }
}

export class UnknownTaskTypeError extends Error {
  override name = "UnknownTaskTypeError";
  readonly taskType: string;
  readonly version?: number;
  constructor(taskType: string, version?: number) {
    super(
      version === undefined
        ? `unknown task type "${taskType}"`
        : `unknown task type "${taskType}" version ${version}`,
    );
    this.taskType = taskType;
    this.version = version;
  }
}

function registryKey(name: string, version: number): string {
  return `${name}@${version}`;
}

/**
 * Registry holding unique `(name, version)` task-type definitions.
 */
export class TaskTypeRegistry {
  // biome-ignore lint/suspicious/noExplicitAny: registry stores heterogeneous definitions
  private readonly defs = new Map<string, TaskTypeDefinition<any, any, any>>();
  private readonly order: string[] = [];

  register<
    TSpec extends { type: string; version: number },
    TOutput,
    TCap extends { taskType: string },
  >(def: TaskTypeDefinition<TSpec, TOutput, TCap>): TaskTypeDefinition<TSpec, TOutput, TCap> {
    if (!TASK_TYPE_NAME_PATTERN.test(def.name)) {
      throw new Error(
        `invalid task type name ${JSON.stringify(def.name)}: must match ${TASK_TYPE_NAME_PATTERN}`,
      );
    }
    if (!Number.isInteger(def.version) || def.version < 1) {
      throw new Error(
        `invalid version ${String(def.version)} for task type "${def.name}": must be a positive integer`,
      );
    }
    if (!def.executorKey || typeof def.executorKey !== "string") {
      throw new Error(`task type "${def.name}" version ${def.version} must declare an executorKey`);
    }
    const key = registryKey(def.name, def.version);
    if (this.defs.has(key)) {
      throw new DuplicateTaskTypeError(def.name, def.version);
    }
    this.defs.set(key, def);
    this.order.push(key);
    return def;
  }

  /** Removes a definition by `(name, version)` (intended for isolated test cleanup). */
  unregister(name: string, version: number): boolean {
    const key = registryKey(name, version);
    if (!this.defs.delete(key)) return false;
    const idx = this.order.indexOf(key);
    if (idx !== -1) this.order.splice(idx, 1);
    return true;
  }

  get(name: string, version = 1): TaskTypeDefinition | undefined {
    return this.defs.get(registryKey(name, version));
  }

  require(name: string, version = 1): TaskTypeDefinition {
    const def = this.get(name, version);
    if (!def) throw new UnknownTaskTypeError(name, version);
    return def;
  }

  has(name: string, version?: number): boolean {
    if (version !== undefined) return this.defs.has(registryKey(name, version));
    for (const def of this.defs.values()) {
      if (def.name === name) return true;
    }
    return false;
  }

  list(): TaskTypeDefinition[] {
    return this.order
      .map((key) => this.defs.get(key))
      .filter((d): d is TaskTypeDefinition => d !== undefined);
  }

  listNames(): string[] {
    const seen = new Set<string>();
    const names: string[] = [];
    for (const def of this.list()) {
      if (!seen.has(def.name)) {
        seen.add(def.name);
        names.push(def.name);
      }
    }
    return names;
  }

  allForName(name: string): TaskTypeDefinition[] {
    return this.list()
      .filter((d) => d.name === name)
      .sort((a, b) => a.version - b.version);
  }

  versionsOf(name: string): number[] {
    return this.allForName(name).map((d) => d.version);
  }

  latest(name: string): TaskTypeDefinition | undefined {
    const versions = this.allForName(name);
    return versions[versions.length - 1];
  }

  executorKeyFor(name: string, version = 1): string | undefined {
    return this.get(name, version)?.executorKey;
  }
}

export function createTaskTypeRegistry(): TaskTypeRegistry {
  return new TaskTypeRegistry();
}

/** Submitted csv-aggregate output, with size limits. */
export const csvAggregateSubmissionOutputSchema = csvAggregateOutputSchema.extend({
  columns: z.array(z.string().max(200)).max(20),
  rows: z.array(z.array(z.string().max(200)).max(20)).max(10_000),
});

export const csvAggregateCapabilitySchema = z.object({
  taskType: z.literal("csv-aggregate"),
  maxRows: z.number().int().positive().max(10_000).optional(),
});

export const jsFunctionCapabilitySchema = z.object({
  taskType: z.literal("js-function"),
});

/** Built-in `csv-aggregate` v1 definition. */
export const csvAggregateTaskTypeV1: TaskTypeDefinition<
  CsvAggregateSpec,
  CsvAggregateOutput,
  z.infer<typeof csvAggregateCapabilitySchema>
> = {
  name: "csv-aggregate",
  version: 1,
  specSchema: csvAggregateSpecSchema,
  outputSchema: csvAggregateSubmissionOutputSchema,
  capabilitySchema: csvAggregateCapabilitySchema,
  executorKey: "csv-aggregate",
  supportsHiddenTests: false,
  validateExecutable(spec) {
    runCsvAggregate(spec);
  },
  async verify({ spec, outputSha256 }) {
    const started = Date.now();
    try {
      const expected = runCsvAggregate(spec);
      const expectedOutputSha256 = await hashJson(expected);
      return {
        method: "deterministic-recompute",
        matches: expectedOutputSha256 === outputSha256,
        expectedOutputSha256,
        outputSha256,
        durationMs: Date.now() - started,
      };
    } catch (e) {
      return {
        method: "deterministic-recompute",
        matches: false,
        error: (e as Error).message,
        outputSha256,
        durationMs: Date.now() - started,
      };
    }
  },
};

const DEFAULT_JS_VERIFY_TIMEOUT_MS = 30_000;

/** Built-in `js-function` v1 definition. */
export const jsFunctionTaskTypeV1: TaskTypeDefinition<
  JsFunctionSpec,
  JsFunctionOutput,
  z.infer<typeof jsFunctionCapabilitySchema>
> = {
  name: "js-function",
  version: 1,
  specSchema: jsFunctionSpecSchema,
  outputSchema: jsFunctionOutputSchema,
  capabilitySchema: jsFunctionCapabilitySchema,
  executorKey: "js-function",
  supportsHiddenTests: true,
  async verify({ spec, output, outputSha256, options }) {
    // Loaded via dynamic specifier so browser consumers (e.g. apps/web) never
    // pull Node child_process primitives into their type graph or bundle.
    const runnerSpecifier = "./js-function-runner.ts";
    const { runJsFunctionTestsIsolated } = (await import(runnerSpecifier)) as {
      runJsFunctionTestsIsolated: (
        spec: JsFunctionSpec,
        code: string,
        opts?: { timeoutMs?: number },
      ) => Promise<JsTestReport>;
    };
    const timeoutMs = options?.timeoutMs ?? DEFAULT_JS_VERIFY_TIMEOUT_MS;
    const report = await runJsFunctionTestsIsolated(spec, output.code, { timeoutMs });
    if (options?.hiddenTests == null) {
      return { ...report, outputSha256 };
    }
    const hidden = jsHiddenTestsSchema.safeParse(options.hiddenTests);
    if (!hidden.success) {
      // Stored hidden tests that no longer parse must fail closed, not be
      // silently skipped.
      return { ...report, matches: false, hiddenTestsPassed: false, outputSha256 };
    }
    if (!hidden.data.length) return { ...report, outputSha256 };
    // Run the hidden set as its own suite and keep only the verdict: the
    // stored report is shown to the agent, so it must not carry hidden
    // inputs, expected values, counts or per-test failures.
    const hiddenReport = await runJsFunctionTestsIsolated(
      { ...spec, tests: hidden.data },
      output.code,
      { timeoutMs },
    );
    return {
      ...report,
      matches: report.matches && hiddenReport.matches,
      hiddenTestsPassed: hiddenReport.matches,
      durationMs: report.durationMs + hiddenReport.durationMs,
      outputSha256,
    };
  },
};

/** Default global task-type registry populated with built-in v1 task types. */
export const taskTypeRegistry = createTaskTypeRegistry();
taskTypeRegistry.register(csvAggregateTaskTypeV1);
taskTypeRegistry.register(jsFunctionTaskTypeV1);

export function registerTaskType<
  TSpec extends { type: string; version: number },
  TOutput,
  TCap extends { taskType: string },
>(def: TaskTypeDefinition<TSpec, TOutput, TCap>): TaskTypeDefinition<TSpec, TOutput, TCap> {
  return taskTypeRegistry.register(def);
}

export function getTaskType(name: string, version = 1): TaskTypeDefinition | undefined {
  return taskTypeRegistry.get(name, version);
}

export function listTaskTypes(): TaskTypeDefinition[] {
  return taskTypeRegistry.list();
}

export function listTaskTypeNames(): string[] {
  return taskTypeRegistry.listNames();
}
