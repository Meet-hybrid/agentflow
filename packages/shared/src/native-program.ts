import { z } from "zod";

export const nativeLanguages = ["go", "rust"] as const;
export type NativeLanguage = (typeof nativeLanguages)[number];
const text = z
  .string()
  .refine((value) => new TextEncoder().encode(value).length <= 64 * 1024, "must be at most 64 KiB");
const fields = {
  version: z.literal(1),
  source: text.refine((source) => source.trim().length > 0),
  stdin: text,
  expectedStdout: text,
};
export const goProgramSpecSchema = z.strictObject({
  type: z.literal("go-program"),
  language: z.literal("go"),
  ...fields,
});
export const rustProgramSpecSchema = z.strictObject({
  type: z.literal("rust-program"),
  language: z.literal("rust"),
  ...fields,
});
export const nativeTaskSpecSchema = z.discriminatedUnion("type", [
  goProgramSpecSchema,
  rustProgramSpecSchema,
]);
export const nativeProgramOutputSchema = z.strictObject({ stdout: text });
