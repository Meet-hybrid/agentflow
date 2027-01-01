/**
 * Every task type the platform knows. `pnpm new-task-type <name>` adds an
 * import and an entry to the list below; nothing else has to change for the
 * shared schemas, API validation, verification and agent lookup to use it.
 */
import { z } from "zod";
import { csvAggregateTaskType } from "./csv-aggregate.ts";
import { jsFunctionTaskType } from "./js-function.ts";
import { jsonSchemaValidateTaskType } from "./json-schema-validate.ts";
import { pythonTaskType } from "./python.ts";
import { regexExtractTaskType } from "./regex-extract.ts";
import { rubricReviewTaskType } from "./rubric-review.ts";
import type { TaskTypeDefinition } from "./task-type.ts";

const DEFINITIONS = [
  csvAggregateTaskType,
  jsFunctionTaskType,
  regexExtractTaskType,
  jsonSchemaValidateTaskType,
  pythonTaskType,
  rubricReviewTaskType,
] as const;

type Definitions = typeof DEFINITIONS;
export type TaskType = Definitions[number]["name"];

export class TaskTypeRegistry {
  private readonly byKey = new Map<string, TaskTypeDefinition>();
  private readonly byName = new Map<string, TaskTypeDefinition[]>();

  /** Throws on a duplicate name and version, so a mistake stops startup. */
  constructor(definitions: readonly TaskTypeDefinition[]) {
    for (const definition of definitions) {
      const key = `${definition.name}@${definition.version}`;
      if (!Number.isSafeInteger(definition.version) || definition.version < 1) {
        throw new Error(`task type ${key}: version must be a positive integer`);
      }
      if (this.byKey.has(key)) throw new Error(`duplicate task type ${key}`);
      this.byKey.set(key, definition);
      const versions = this.byName.get(definition.name) ?? [];
      versions.push(definition);
      versions.sort((a, b) => a.version - b.version);
      this.byName.set(definition.name, versions);
    }
  }

  get(name: string, version = 1): TaskTypeDefinition | undefined {
    return this.byKey.get(`${name}@${version}`);
  }

  /** The definition for a stored or submitted spec, by its own type and version. */
  forSpec(spec: unknown): TaskTypeDefinition | undefined {
    const type = (spec as { type?: unknown } | null)?.type;
    return typeof type === "string" ? this.get(type, taskTypeVersion(spec)) : undefined;
  }

  latest(name: string): TaskTypeDefinition | undefined {
    return this.byName.get(name)?.at(-1);
  }

  names(): string[] {
    return [...this.byName.keys()];
  }

  list(): TaskTypeDefinition[] {
    return [...this.byKey.values()];
  }

  /** Accepts the spec of every registered type and version, and nothing else. */
  specSchema(): z.ZodType {
    const options = [...this.byName.values()].map((versions) => {
      const schemas = versions.map((definition) => definition.specSchema);
      return schemas.length === 1 ? schemas[0] : z.discriminatedUnion("version", schemas as never);
    });
    return z.discriminatedUnion("type", options as never);
  }

  /** One capability per type name, in its latest form. */
  capabilitySchema(): z.ZodType {
    const options = this.names().map((name) => this.latest(name)?.capabilitySchema);
    return z.discriminatedUnion("taskType", options as never);
  }
}

/** The version in a stored spec. Specs saved before the field existed are version 1. */
export function taskTypeVersion(spec: unknown): number {
  const version = (spec as { version?: unknown } | null)?.version;
  if (version === undefined) return 1;
  return typeof version === "number" ? version : Number.NaN;
}

export const taskTypes = new TaskTypeRegistry(DEFINITIONS);

export const TASK_TYPES = taskTypes.names() as [TaskType, ...TaskType[]];

type SchemasOf<D extends readonly TaskTypeDefinition[], Key extends keyof TaskTypeDefinition> = {
  -readonly [I in keyof D]: D[I][Key];
};

/** A task's input, by task type and version. */
export const taskSpecSchema = taskTypes.specSchema() as unknown as z.ZodDiscriminatedUnion<
  SchemasOf<Definitions, "specSchema">,
  "type"
>;
export type TaskSpec = z.infer<typeof taskSpecSchema>;

export const capabilitySchema = taskTypes.capabilitySchema() as unknown as z.ZodDiscriminatedUnion<
  SchemasOf<Definitions, "capabilitySchema">,
  "taskType"
>;
