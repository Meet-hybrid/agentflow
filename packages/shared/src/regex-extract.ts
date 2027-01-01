/**
 * `regex-extract`: the agent extracts every match of a regular expression
 * from a piece of text. The platform re-runs the same expression itself and
 * compares the ordered list of matches, so a submission is only accepted when
 * it agrees with an independent computation.
 *
 * Two protections against catastrophic backtracking: `safe-regex2` refuses
 * nested quantifiers up front, and because it misses other slow patterns (such
 * as overlapping alternation), the platform runs every pattern in a separate
 * process with a time limit (see task-type-runner.ts).
 */
import safeRegex from "safe-regex2";
import { z } from "zod";
import { TaskInputError } from "./csv-aggregate.ts";
import { defineRecomputedTaskType } from "./task-type.ts";

export const REGEX_EXTRACT = "regex-extract" as const;
export const MAX_REGEX_TEXT_BYTES = 256 * 1024;
export const MAX_REGEX_PATTERN_BYTES = 1024;
export const MAX_REGEX_FLAGS = 8;
export const MAX_REGEX_MATCHES = 10_000;
export const MAX_REGEX_MATCH_BYTES = 4096;

const byteLength = (s: string) => new TextEncoder().encode(s).length;

const regexFlags = z
  .string()
  .max(MAX_REGEX_FLAGS)
  .regex(/^[gimsuy]*$/, "flags may only contain g, i, m, s, u, y")
  .refine((f) => new Set(f).size === f.length, "flags must not repeat");

export const regexExtractSpecSchema = z
  .object({
    type: z.literal(REGEX_EXTRACT),
    version: z.literal(1),
    text: z.string().refine((s) => byteLength(s) <= MAX_REGEX_TEXT_BYTES, {
      message: `text must be at most ${MAX_REGEX_TEXT_BYTES} bytes`,
    }),
    pattern: z
      .string()
      .min(1)
      .refine((s) => byteLength(s) <= MAX_REGEX_PATTERN_BYTES, {
        message: `pattern must be at most ${MAX_REGEX_PATTERN_BYTES} bytes`,
      })
      .refine((s) => {
        try {
          // eslint-disable-next-line no-new
          new RegExp(s);
          return true;
        } catch {
          return false;
        }
      }, "pattern must be a valid regular expression")
      .refine((s) => safeRegex(s), "pattern may backtrack catastrophically"),
    flags: regexFlags.default(""),
  })
  .refine((spec) => {
    try {
      // eslint-disable-next-line no-new
      new RegExp(spec.pattern, spec.flags);
      return true;
    } catch {
      return false;
    }
  }, "pattern and flags must form a valid regular expression");
export type RegexExtractSpec = z.infer<typeof regexExtractSpecSchema>;

export const regexExtractOutputSchema = z.object({
  matches: z
    .array(z.string().refine((s) => byteLength(s) <= MAX_REGEX_MATCH_BYTES, "match is too large"))
    .max(MAX_REGEX_MATCHES),
});
export type RegexExtractOutput = z.infer<typeof regexExtractOutputSchema>;

// Reuse the shared task input error class so callers can `instanceof` it.
export { TaskInputError as RegexExtractError };

export function runRegexExtract(spec: RegexExtractSpec): { matches: string[] } {
  let regex: RegExp;
  try {
    // Always extract every occurrence: a missing global flag is treated as
    // "find all", because the expected output is the ordered list of matches.
    const flags = spec.flags.includes("g") ? spec.flags : `${spec.flags}g`;
    regex = new RegExp(spec.pattern, flags);
  } catch (e) {
    throw new TaskInputError((e as Error).message);
  }
  if (!safeRegex(spec.pattern)) {
    throw new TaskInputError("pattern may backtrack catastrophically");
  }
  const matches: string[] = [];
  let match: RegExpExecArray | null = regex.exec(spec.text);
  while (match !== null) {
    if (matches.length >= MAX_REGEX_MATCHES) {
      throw new TaskInputError(`more than ${MAX_REGEX_MATCHES} matches`);
    }
    if (byteLength(match[0]) > MAX_REGEX_MATCH_BYTES) {
      throw new TaskInputError(`a match is larger than ${MAX_REGEX_MATCH_BYTES} bytes`);
    }
    matches.push(match[0]);
    if (match[0] === "") {
      // Avoid an infinite loop on zero-width patterns.
      regex.lastIndex += 1;
      if (regex.lastIndex > spec.text.length) break;
    }
    match = regex.exec(spec.text);
  }
  return { matches };
}

export const regexExtractTaskType = defineRecomputedTaskType({
  name: REGEX_EXTRACT,
  version: 1,
  specSchema: regexExtractSpecSchema,
  outputSchema: regexExtractOutputSchema,
  capabilitySchema: z.object({ taskType: z.literal(REGEX_EXTRACT) }),
  compute: runRegexExtract,
  isolated: true,
  executorKey: REGEX_EXTRACT,
});
