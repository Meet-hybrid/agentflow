import { createTaskRequest } from "@agentflow/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiError, extractFieldErrors, type Task } from "../src/api.ts";
import {
  buildCreateTaskPayload,
  JsFunctionFields,
  type JsTestRow,
  submitCreateTask,
} from "../src/pages/CreateTask.tsx";

const publicRows: JsTestRow[] = [
  { id: "p1", args: "[[1, 2, 3]]", expected: "6" },
  { id: "p2", args: "[[]]", expected: "0" },
];

describe("create js-function task web flow (#184)", () => {
  it("builds a valid POST /tasks payload accepted by the shared API schema and submits cleanly", async () => {
    const payload = buildCreateTaskPayload({
      taskType: "js-function",
      title: "Sum an array",
      description: "Return the sum of numbers in an array.",
      criteria: "All public tests must pass.",
      jsInput: {
        functionName: "sumArray",
        prompt: "Return the sum of all numbers in the array; empty returns 0.",
        publicTests: publicRows,
        hiddenTests: [],
      },
      asset: "XLM",
      amount: "15.5",
      deadline: "2027-01-15T12:00:00.000Z",
    });

    const parsed = createTaskRequest.safeParse(payload);
    expect(parsed.success).toBe(true);
    expect(payload.spec).toEqual({
      type: "js-function",
      version: 1,
      functionName: "sumArray",
      prompt: "Return the sum of all numbers in the array; empty returns 0.",
      tests: [
        { args: [[1, 2, 3]], expected: 6 },
        { args: [[]], expected: 0 },
      ],
    });
    expect(payload.hiddenTests).toBeUndefined();

    let captured: unknown = null;
    const res = await submitCreateTask(payload, async (body) => {
      captured = body;
      return { id: "task-123", title: body.title } as Task;
    });
    expect(captured).toEqual(payload);
    expect(res).toEqual({ ok: true, task: { id: "task-123", title: "Sum an array" } });
  });

  it("maps rejected API submission errors per field and renders them inline", async () => {
    const payload = buildCreateTaskPayload({
      taskType: "js-function",
      title: "Sum an array",
      description: "Return the sum of numbers in an array.",
      criteria: "All public tests must pass.",
      jsInput: {
        functionName: "sumArray",
        prompt: "Return the sum of all numbers in the array.",
        publicTests: publicRows,
        hiddenTests: [],
      },
      asset: "XLM",
      amount: "15.5",
      deadline: "2027-01-15T12:00:00.000Z",
    });

    const rejected = new ApiError(400, "BAD_REQUEST", "invalid request", [
      { path: "title", message: "Too small: expected string to have >=3 characters" },
      { path: "spec.functionName", message: "Invalid identifier" },
      { path: "spec.tests.0.args", message: "Test arguments exceed size limit" },
      { path: "reward.amount", message: "amount must be greater than zero" },
    ]);

    const res = await submitCreateTask(payload, async () => {
      throw rejected;
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;

    expect(res.fieldErrors).toEqual({
      title: "Too small: expected string to have >=3 characters",
      "spec.functionName": "Invalid identifier",
      "spec.tests.0.args": "Test arguments exceed size limit",
      "spec.tests": "Test arguments exceed size limit",
      "reward.amount": "amount must be greater than zero",
    });
    expect(res.message).toContain("spec.functionName: Invalid identifier");
    expect(extractFieldErrors(new Error("generic"))).toEqual({});

    const html = renderToStaticMarkup(
      createElement(JsFunctionFields, {
        functionName: "sumArray",
        setFunctionName: () => {},
        prompt: "Return the sum.",
        setPrompt: () => {},
        publicTests: publicRows,
        setPublicTests: () => {},
        hiddenTests: [],
        setHiddenTests: () => {},
        fieldErrors: res.fieldErrors,
      }),
    );
    expect(html).toContain("Invalid identifier");
    expect(html).toContain("Test arguments exceed size limit");
    expect(html).toContain('role="alert"');
  });

  it("keeps csv-aggregate payload construction unchanged and schema-valid", () => {
    const payload = buildCreateTaskPayload({
      taskType: "csv-aggregate",
      title: "Aggregate sales",
      description: "Group sales by region.",
      criteria: "Matches recomputation.",
      csvSpec: {
        type: "csv-aggregate",
        version: 1,
        csv: "region,amount\neu,10\n",
        groupBy: "region",
        metrics: [{ column: "amount", op: "sum" }],
        decimals: 2,
      },
      asset: "XLM",
      amount: "10",
      deadline: "2027-01-15T12:00:00.000Z",
    });

    expect(createTaskRequest.safeParse(payload).success).toBe(true);
    expect(payload.spec.type).toBe("csv-aggregate");
  });
});
