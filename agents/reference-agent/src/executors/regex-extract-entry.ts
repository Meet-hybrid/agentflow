import { regexExtractSpecSchema, runRegexExtract } from "@agentflow/shared";

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  input += c;
});
process.stdin.on("end", () => {
  try {
    const spec = regexExtractSpecSchema.parse(JSON.parse(input).spec);
    process.stdout.write(JSON.stringify({ ok: true, result: runRegexExtract(spec) }));
  } catch (e) {
    process.stdout.write(
      JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }),
    );
  }
});
