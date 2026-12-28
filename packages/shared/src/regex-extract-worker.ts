import { regexExtractSpecSchema, runRegexExtract } from "./regex-extract.ts";

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  input += c;
});
process.stdin.on("end", () => {
  try {
    const parsed = JSON.parse(input) as { spec: unknown };
    const spec = regexExtractSpecSchema.parse(parsed.spec);
    const result = runRegexExtract(spec);
    process.stdout.write(JSON.stringify({ ok: true, result }));
  } catch (e) {
    process.stdout.write(
      JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }),
    );
  }
});
