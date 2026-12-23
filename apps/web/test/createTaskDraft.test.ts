import { describe, expect, it } from "vitest";
import {
  type CreateTaskDraft,
  createTaskDraftKey,
  parseCreateTaskDraft,
} from "../src/createTaskDraft.ts";

const draft: CreateTaskDraft = {
  version: 1,
  taskType: "js-function",
  title: "Sum values",
  description: "Return a sum.",
  criteria: "Pass the tests.",
  functionName: "sum",
  prompt: "Sum the input.",
  publicTests: [{ id: "p1", args: "[[1, 2]]", expected: "3" }],
  hiddenTests: [{ id: "h1", args: "[[4]]", expected: "4" }],
  csv: "",
  groupBy: "",
  metrics: [{ id: "m1", column: "amount", op: "sum" }],
  decimals: 2,
  amount: "10",
  asset: "XLM",
  deadline: "2026-12-23T12:00",
};

describe("create-task draft persistence", () => {
  it("uses an account-specific key and restores every task field", () => {
    expect(createTaskDraftKey("user-1")).not.toBe(createTaskDraftKey("user-2"));
    expect(parseCreateTaskDraft(JSON.stringify(draft))).toEqual(draft);
  });

  it("rejects malformed, unsupported, or invalid stored drafts", () => {
    expect(parseCreateTaskDraft(JSON.stringify({ ...draft, version: 2 }))).toBeNull();
    expect(
      parseCreateTaskDraft(JSON.stringify({ ...draft, metrics: [{ op: "drop" }] })),
    ).toBeNull();
    expect(() => parseCreateTaskDraft("{")).toThrow();
  });
});
