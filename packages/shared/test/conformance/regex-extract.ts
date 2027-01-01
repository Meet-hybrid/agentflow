import { MAX_REGEX_MATCHES, MAX_REGEX_TEXT_BYTES } from "../../src/regex-extract.ts";
import type { ConformanceCases } from "./cases.ts";

const spec = { type: "regex-extract", version: 1, text: "a1 b22", pattern: "\\d+", flags: "g" };
const output = { matches: ["1", "22"] };

export const regexExtractCases: ConformanceCases = {
  accepted: [
    { name: "every match in order", spec, output },
    { name: "no match", spec: { ...spec, pattern: "z" }, output: { matches: [] } },
    {
      name: "the most matches allowed",
      spec: { ...spec, text: "1 ".repeat(MAX_REGEX_MATCHES) },
      output: { matches: Array(MAX_REGEX_MATCHES).fill("1") },
    },
  ],
  mismatched: [
    { name: "matches out of order", spec, output: { matches: ["22", "1"] } },
    {
      name: "too many matches",
      spec: { ...spec, text: "1 ".repeat(MAX_REGEX_MATCHES + 1) },
      output,
    },
  ],
  rejectedSpecs: [
    { name: "nested quantifiers", value: { ...spec, pattern: "(a+)+$" } },
    { name: "an invalid pattern", value: { ...spec, pattern: "(" } },
    { name: "oversized text", value: { ...spec, text: "x".repeat(MAX_REGEX_TEXT_BYTES + 1) } },
  ],
  rejectedOutputs: [{ name: "matches that are not text", value: { matches: [1] } }],
};
