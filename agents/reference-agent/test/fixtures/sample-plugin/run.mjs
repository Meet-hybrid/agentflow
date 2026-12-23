// Sample external executor plugin for tests.
// Reads a JSON request envelope from stdin, transforms text, writes logs to
// stderr, and replies with a versioned JSON object on stdout.
import { readFileSync } from "node:fs";

const raw = readFileSync(0, "utf8");
const request = JSON.parse(raw);

process.stderr.write(`sample-plugin handling ${request.taskType}\n`);

if (request.protocolVersion !== 1) {
  process.stdout.write(
    JSON.stringify({
      protocolVersion: 1,
      ok: false,
      error: `unsupported protocolVersion ${request.protocolVersion}`,
    }),
  );
  process.exit(0);
}

const spec = request.spec ?? {};
if (typeof spec.text !== "string") {
  process.stdout.write(
    JSON.stringify({
      protocolVersion: 1,
      ok: false,
      error: "spec.text must be a string",
    }),
  );
  process.exit(0);
}

const mode = spec.mode ?? "upper";
const transformed =
  mode === "reverse"
    ? [...spec.text].reverse().join("")
    : mode === "lower"
      ? spec.text.toLowerCase()
      : spec.text.toUpperCase();

process.stdout.write(
  JSON.stringify({
    protocolVersion: 1,
    ok: true,
    output: {
      transformed,
      length: transformed.length,
    },
    summary: `transformed ${transformed.length} chars (${mode})`,
  }),
);
