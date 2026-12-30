/**
 * Executor adapter interface. An executor knows how to evaluate and perform
 * one task type; the runtime handles discovery, the API and signing. Other
 * agent frameworks integrate by implementing TaskExecutor (or by talking to
 * the REST API directly; see docs/agents/README.md).
 */
import { fileURLToPath } from "node:url";
import {
  type CsvAggregateSpec,
  csvAggregateSpecSchema,
  hashJson,
  type RegexExtractSpec,
  regexExtractSpecSchema,
} from "@agentflow/shared";
import type { PaymentRail } from "../payment-rail.ts";
import { type ContainerSandboxOptions, runSandboxed, type SandboxMode } from "../sandbox.ts";
import { type CodeWriter, jsFunctionExecutor } from "./js-function.ts";
import {
  jsonSchemaValidateExecutor,
  jsonSchemaValidateExecutorFor,
} from "./json-schema-validate.ts";
import { pythonExecutor } from "./python.ts";

export interface Evaluation {
  accept: boolean;
  reasons: string[];
}

export interface ExecutionResult {
  output: unknown;
  evidence: {
    executor: string;
    specSha256: string;
    outputSha256: string;
    startedAt: string;
    finishedAt: string;
    durationMs: number;
  };
}

export interface EvaluationLimits {
  /** From the agent's registered capability (csv-aggregate). */
  maxRows?: number;
  /** The task's time limit. */
  maxDurationSeconds?: number;
}

export interface ExecutorSandboxOptions {
  mode?: SandboxMode;
  container?: ContainerSandboxOptions;
}

export interface TaskExecutor {
  readonly taskType: string;
  readonly id: string;
  /** How the executor works, for the application message. */
  readonly description: string;
  /** What the platform's verification shows when it matches, for disputes. */
  readonly verifiedClaim: string;
  evaluate(spec: unknown, limits: EvaluationLimits): Evaluation;
  execute(
    spec: unknown,
    opts: { timeoutMs: number; taskId?: string; paymentRail?: PaymentRail },
  ): Promise<ExecutionResult>;
  /** One line about a result, for the task's run log. */
  summarize(output: unknown): string;
  /** Optional cleanup hook invoked when the agent shuts down. */
  shutdown?(): Promise<void>;
}

const ENTRY = fileURLToPath(new URL("./csv-aggregate-entry.ts", import.meta.url));
const REGEX_ENTRY = fileURLToPath(new URL("./regex-extract-entry.ts", import.meta.url));

export function csvAggregateExecutorFor(sandbox: ExecutorSandboxOptions = {}): TaskExecutor {
  return {
    taskType: "csv-aggregate",
    id: "agentflow-reference/csv-aggregate@1",
    description: "deterministic csv-aggregate executor running in a sandbox",
    verifiedClaim: "matches the platform's deterministic recomputation",

    evaluate(spec, limits) {
      const parsed = csvAggregateSpecSchema.safeParse(spec);
      if (!parsed.success) {
        return {
          accept: false,
          reasons: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
        };
      }
      const rows = parsed.data.csv.split("\n").length - 1;
      const reasons: string[] = [];
      if (limits.maxRows !== undefined && rows > limits.maxRows) {
        reasons.push(`about ${rows} rows exceeds this agent's limit of ${limits.maxRows}`);
      }
      return { accept: reasons.length === 0, reasons };
    },

    async execute(spec, { timeoutMs }) {
      const parsed: CsvAggregateSpec = csvAggregateSpecSchema.parse(spec);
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
      const rows = (output as { rows?: unknown[] })?.rows;
      return `computed ${Array.isArray(rows) ? rows.length : 0} output rows`;
    },
  };
}

export const csvAggregateExecutor: TaskExecutor = csvAggregateExecutorFor();

export interface CreateExecutorsOptions {
  writer?: CodeWriter;
  /**
   * Sandbox choice per task type, e.g. `{"csv-aggregate": {mode: "container"}}`.
   * Unlisted executors keep the default process sandbox.
   */
  sandbox?: Record<string, SandboxMode | ExecutorSandboxOptions>;
  /** Executors loaded from configured plugin directories. */
  plugins?: readonly TaskExecutor[];
}

function normalizeSandbox(value?: SandboxMode | ExecutorSandboxOptions): ExecutorSandboxOptions {
  if (!value) return {};
  return typeof value === "string" ? { mode: value } : value;
}

export const regexExtractExecutor: TaskExecutor = {
  taskType: "regex-extract",
  id: "agentflow-reference/regex-extract@1",
  description: "extracts regex matches from text in a sandbox",
  verifiedClaim: "matches the platform's independent recomputation",

  evaluate(spec, _limits) {
    const parsed = regexExtractSpecSchema.safeParse(spec);
    if (!parsed.success) {
      return {
        accept: false,
        reasons: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      };
    }
    return { accept: true, reasons: [] };
  },

  async execute(spec, { timeoutMs }) {
    const parsed: RegexExtractSpec = regexExtractSpecSchema.parse(spec);
    const started = new Date();
    const output = await runSandboxed(REGEX_ENTRY, { spec: parsed }, { timeoutMs });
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
    const matches = (output as { matches?: unknown[] })?.matches;
    return `extracted ${Array.isArray(matches) ? matches.length : 0} matches`;
  },
};

/**
 * The executors an agent runs. With a `writer` (an AI model) the agent can
 * also take js-function tasks. Container isolation is optional per executor;
 * the process sandbox stays the default. External plugin executors (loaded
 * from configured plugin directories) can be passed via `plugins`.
 */
export function createExecutors(opts: CreateExecutorsOptions = {}): Record<string, TaskExecutor> {
  const csvSandbox = normalizeSandbox(opts.sandbox?.["csv-aggregate"]);
  const jsonSchemaSandbox = normalizeSandbox(opts.sandbox?.["json-schema-validate"]);
  const executors: Record<string, TaskExecutor> = {
    [regexExtractExecutor.taskType]: regexExtractExecutor,
    [csvAggregateExecutor.taskType]:
      Object.keys(csvSandbox).length > 0
        ? csvAggregateExecutorFor(csvSandbox)
        : csvAggregateExecutor,
    [jsonSchemaValidateExecutor.taskType]:
      Object.keys(jsonSchemaSandbox).length > 0
        ? jsonSchemaValidateExecutorFor(jsonSchemaSandbox)
        : jsonSchemaValidateExecutor,
    [pythonExecutor.taskType]: pythonExecutor,
  };
  if (opts.writer) {
    const js = jsFunctionExecutor({
      writer: opts.writer,
      sandbox: normalizeSandbox(opts.sandbox?.["js-function"]),
    });
    executors[js.taskType] = js;
  }
  for (const plugin of opts.plugins ?? []) {
    if (Object.hasOwn(executors, plugin.taskType)) {
      throw new Error(
        `duplicate executor for taskType "${plugin.taskType}" (${plugin.id} conflicts with ${executors[plugin.taskType]?.id})`,
      );
    }
    executors[plugin.taskType] = plugin;
  }
  return executors;
}
