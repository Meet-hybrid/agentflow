import { MAX_JS_CODE_BYTES, MAX_JS_TESTS } from "../../src/js-function.ts";
import type { ConformanceCases } from "./cases.ts";

const spec = {
  type: "js-function",
  version: 1,
  functionName: "add",
  prompt: "Add two numbers.",
  tests: [
    { args: [1, 2], expected: 3 },
    { args: [-1, 1], expected: 0 },
  ],
};
const js = (code: string) => ({ language: "javascript", code });
const good = js("function add(a, b) { return a + b; }");

export const jsFunctionCases: ConformanceCases = {
  accepted: [
    { name: "passes every test", spec, output: good },
    {
      name: "the most tests allowed",
      spec: { ...spec, tests: Array.from({ length: MAX_JS_TESTS }, () => spec.tests[0]) },
      output: good,
    },
  ],
  mismatched: [
    { name: "a wrong answer", spec, output: js("function add(a, b) { return a - b; }") },
    { name: "a syntax error", spec, output: js("function add(") },
    { name: "an endless loop", spec, output: js("function add() { for (;;) {} }") },
    {
      name: "code reaching for the host",
      spec,
      output: js("function add() { return process.exit(0); }"),
    },
  ],
  rejectedSpecs: [
    { name: "no tests", value: { ...spec, tests: [] } },
    { name: "code as a function name", value: { ...spec, functionName: "a;process.exit()" } },
  ],
  rejectedOutputs: [
    { name: "another language", value: { ...good, language: "python" } },
    { name: "oversized code", value: js("x".repeat(MAX_JS_CODE_BYTES + 1)) },
  ],
};
