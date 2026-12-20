import { z } from "zod";
import { csvAggregateOutputSchema, csvAggregateSpecSchema, runCsvAggregate } from "./csv-aggregate.ts";
import { canonicalJson } from "./digest.ts";
import { jsFunctionOutputSchema, jsFunctionSpecSchema } from "./js-function.ts";

export interface TaskTypeDefinition {
  name: string;
  version: number;
  spec: z.ZodType;
  output: z.ZodType;
  capability: z.ZodType;
  verifier: (spec: unknown, output: unknown) => unknown;
  executorKey: string;
}

const csvAggregateSubmissionOutput = csvAggregateOutputSchema.extend({
  columns: z.array(z.string().max(200)).max(20),
  rows: z.array(z.array(z.string().max(200)).max(20)).max(10_000),
});

const csvCapabilitySchema = z.object({
  taskType: z.literal("csv-aggregate"),
  maxRows: z.number().int().positive().max(10_000).optional(),
});
const jsCapabilitySchema = z.object({ taskType: z.literal("js-function") });

const csvVerifier = (spec: unknown, output: unknown): boolean => {
  const parsedSpec = csvAggregateSpecSchema.safeParse(spec);
  const parsedOutput = csvAggregateSubmissionOutput.safeParse(output);
  if (!parsedSpec.success || !parsedOutput.success) return false;
  try {
    return canonicalJson(runCsvAggregate(parsedSpec.data)) === canonicalJson(parsedOutput.data);
  } catch {
    return false;
  }
};

const jsVerifier = (spec: unknown, output: unknown): boolean =>
  jsFunctionSpecSchema.safeParse(spec).success && jsFunctionOutputSchema.safeParse(output).success;

const definitions: TaskTypeDefinition[] = [
  {
    name: "csv-aggregate",
    version: 1,
    spec: csvAggregateSpecSchema,
    output: csvAggregateSubmissionOutput,
    capability: csvCapabilitySchema,
    verifier: csvVerifier,
    executorKey: "csv-aggregate",
  },
  {
    name: "js-function",
    version: 1,
    spec: jsFunctionSpecSchema,
    output: jsFunctionOutputSchema,
    capability: jsCapabilitySchema,
    verifier: jsVerifier,
    executorKey: "js-function",
  },
];

const registry = new Map<string, TaskTypeDefinition>();
for (const definition of definitions) registerTaskType(definition);
export const TASK_TYPES = [...new Set(definitions.map((definition) => definition.name))] as [
  string,
  ...string[],
];
export type TaskType = (typeof TASK_TYPES)[number];

export function registerTaskType(definition: TaskTypeDefinition): void {
  const key = `${definition.name}@${definition.version}`;
  if (registry.has(key)) throw new Error(`duplicate task type registration: ${key}`);
  registry.set(key, definition);
}

export function getTaskType(name: string, version = 1): TaskTypeDefinition | undefined {
  return registry.get(`${name}@${version}`);
}

export function listTaskTypes(): TaskTypeDefinition[] {
  return [...registry.values()];
}
