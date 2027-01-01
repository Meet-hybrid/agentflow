import { MAX_DOCUMENTS } from "../../src/json-schema-validate.ts";
import type { ConformanceCases } from "./cases.ts";

const spec = {
  type: "json-schema-validate",
  version: 1,
  schema: { type: "integer" },
  documents: [1, "one"],
};
const output = {
  results: [
    { index: 0, valid: true },
    { index: 1, valid: false },
  ],
};

export const jsonSchemaValidateCases: ConformanceCases = {
  accepted: [
    { name: "valid and invalid documents", spec, output },
    {
      name: "the most documents allowed",
      spec: { ...spec, documents: Array(MAX_DOCUMENTS).fill(1) },
      output: {
        results: Array.from({ length: MAX_DOCUMENTS }, (_, index) => ({ index, valid: true })),
      },
    },
  ],
  mismatched: [
    { name: "a wrong verdict", spec, output: { results: [{ index: 0, valid: false }] } },
    { name: "a schema that does not compile", spec: { ...spec, schema: { type: "nope" } }, output },
    {
      name: "a remote reference",
      spec: { ...spec, schema: { $ref: "https://example.com/schema.json" } },
      output,
    },
  ],
  rejectedSpecs: [
    { name: "no documents", value: { ...spec, documents: [] } },
    { name: "too many documents", value: { ...spec, documents: Array(MAX_DOCUMENTS + 1).fill(1) } },
  ],
  rejectedOutputs: [{ name: "a negative index", value: { results: [{ index: -1, valid: true }] } }],
};
