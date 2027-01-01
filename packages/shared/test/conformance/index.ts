/** Conformance cases by `name@version`. `pnpm new-task-type` adds entries here. */
import type { ConformanceCases } from "./cases.ts";
import { csvAggregateCases } from "./csv-aggregate.ts";
import { jsFunctionCases } from "./js-function.ts";
import { jsonSchemaValidateCases } from "./json-schema-validate.ts";
import { pythonCases } from "./python.ts";
import { regexExtractCases } from "./regex-extract.ts";
import { rubricReviewCases } from "./rubric-review.ts";

export const CASES: Record<string, ConformanceCases> = {
  "csv-aggregate@1": csvAggregateCases,
  "js-function@1": jsFunctionCases,
  "regex-extract@1": regexExtractCases,
  "json-schema-validate@1": jsonSchemaValidateCases,
  "python@1": pythonCases,
  "rubric-review@1": rubricReviewCases,
};
