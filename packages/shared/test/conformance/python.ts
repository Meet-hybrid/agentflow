import type { ConformanceCases } from "./cases.ts";

const spec = { type: "python", version: 1, code: "print(1)" };
const output = { stdout: "1\n", stderr: "", exitCode: 0 };

/** Only the format is checked; the client judges the content. */
export const pythonCases: ConformanceCases = {
  accepted: [
    { name: "a clean run", spec, output },
    { name: "the highest exit code", spec, output: { ...output, exitCode: 255 } },
    {
      name: "hostile text, which is never run",
      spec: { ...spec, code: "__import__('os')._exit(1)" },
      output: { ...output, stdout: "<script>alert(1)</script>" },
    },
  ],
  mismatched: [],
  rejectedSpecs: [
    { name: "no code", value: { ...spec, code: "" } },
    { name: "oversized code", value: { ...spec, code: "x".repeat(64_001) } },
  ],
  rejectedOutputs: [
    { name: "an exit code out of range", value: { ...output, exitCode: 256 } },
    { name: "oversized stdout", value: { ...output, stdout: "x".repeat(1_048_577) } },
  ],
};
