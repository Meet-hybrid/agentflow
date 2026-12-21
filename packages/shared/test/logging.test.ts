import { expect, it } from "vitest";
import { allowlistLogFields } from "../src/logging.ts";

it("projects only allowlisted log fields", () => {
  expect(
    allowlistLogFields(
      { traceId: "trace-1", opId: "op-1", authorization: "Bearer secret" },
      ["traceId", "opId"],
    ),
  ).toEqual({ traceId: "trace-1", opId: "op-1" });
});
