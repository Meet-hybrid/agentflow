import { Ajv, type AnySchema } from "ajv";
import { z } from "zod";
import { TaskInputError } from "./csv-aggregate.ts";
import { defineRecomputedTaskType } from "./task-type.ts";

export const JSON_SCHEMA_VALIDATE = "json-schema-validate" as const;
export const MAX_SCHEMA_BYTES = 32 * 1024;
export const MAX_DOCUMENT_BYTES = 64 * 1024;
export const MAX_DOCUMENTS_BYTES = 256 * 1024;
export const MAX_DOCUMENTS = 100;

const jsonValue = z.json();
const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/** Inline JSON Schema (draft 7) and documents, in submission order. */
export const jsonSchemaValidateSpecSchema = z.object({
  type: z.literal(JSON_SCHEMA_VALIDATE),
  version: z.literal(1),
  schema: z
    .union([z.boolean(), z.record(z.string(), jsonValue)])
    .refine(
      (value) => jsonBytes(value) <= MAX_SCHEMA_BYTES,
      `schema exceeds ${MAX_SCHEMA_BYTES} bytes`,
    ),
  documents: z
    .array(
      jsonValue.refine(
        (value) => jsonBytes(value) <= MAX_DOCUMENT_BYTES,
        `document exceeds ${MAX_DOCUMENT_BYTES} bytes`,
      ),
    )
    .min(1)
    .max(MAX_DOCUMENTS)
    .refine(
      (value) => jsonBytes(value) <= MAX_DOCUMENTS_BYTES,
      `documents exceed ${MAX_DOCUMENTS_BYTES} bytes`,
    ),
});
export type JsonSchemaValidateSpec = z.infer<typeof jsonSchemaValidateSpecSchema>;

export const jsonSchemaValidateOutputSchema = z.object({
  results: z
    .array(z.object({ index: z.number().int().nonnegative(), valid: z.boolean() }))
    .max(MAX_DOCUMENTS),
});
export type JsonSchemaValidateOutput = z.infer<typeof jsonSchemaValidateOutputSchema>;

/**
 * Validate each document independently, preserving its original index.
 *
 * A client's `pattern` can run for a very long time, so services must use the
 * isolated, time-limited runner (see task-type-runner.ts).
 */
export function runJsonSchemaValidate(spec: JsonSchemaValidateSpec): JsonSchemaValidateOutput {
  const parsed = jsonSchemaValidateSpecSchema.parse(spec);
  let validate: ReturnType<Ajv["compile"]>;
  try {
    // Draft 7 validation. Formats are annotations and are not asserted.
    const ajv = new Ajv({ strict: false, validateFormats: false });
    validate = ajv.compile(parsed.schema as AnySchema);
    if ("$async" in validate && validate.$async)
      throw new Error("asynchronous schemas are not supported");
  } catch (error) {
    throw new TaskInputError(
      `invalid JSON Schema: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return {
    results: parsed.documents.map((document, index) => ({
      index,
      valid: Boolean(validate(document)),
    })),
  };
}

export const jsonSchemaValidateTaskType = defineRecomputedTaskType({
  name: JSON_SCHEMA_VALIDATE,
  version: 1,
  specSchema: jsonSchemaValidateSpecSchema,
  outputSchema: jsonSchemaValidateOutputSchema,
  capabilitySchema: z.object({ taskType: z.literal(JSON_SCHEMA_VALIDATE) }),
  compute: runJsonSchemaValidate,
  isolated: true,
  executorKey: JSON_SCHEMA_VALIDATE,
});
