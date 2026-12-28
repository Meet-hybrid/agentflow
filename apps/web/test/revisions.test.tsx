import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { compareRevisionOutputs, MAX_DIFF_ENTRIES } from "../src/lib/revisionDiff.ts";
import { Submissions } from "../src/pages/TaskDetail.tsx";

describe("revisionDiff", () => {
  it("computes field-level diffs for JSON with added, removed and changed marks", () => {
    const diff = compareRevisionOutputs(
      { a: 1, b: "old", removedKey: true },
      { a: 1, b: "new", addedKey: 42 },
    );
    expect(diff.kind).toBe("json");
    expect(diff.identical).toBe(false);
    expect(diff.entries).toEqual([
      { kind: "changed", path: "b", before: "old", after: "new" },
      { kind: "removed", path: "removedKey", before: "true" },
      { kind: "added", path: "addedKey", after: "42" },
    ]);
  });

  it("computes row-level diffs for CSV output", () => {
    const diff = compareRevisionOutputs(
      {
        columns: ["region", "sum"],
        rows: [
          ["eu", "10"],
          ["us", "5"],
        ],
      },
      {
        columns: ["region", "sum"],
        rows: [
          ["eu", "12"],
          ["us", "5"],
          ["asia", "3"],
        ],
      },
    );
    expect(diff.kind).toBe("csv");
    expect(diff.entries).toEqual([
      { kind: "changed", path: "Row 1", before: "eu, 10", after: "eu, 12" },
      { kind: "added", path: "Row 3", after: "asia, 3" },
    ]);
  });

  it("computes line-level diffs for text/code output and handles identical revisions", () => {
    const same = compareRevisionOutputs(
      { language: "javascript", code: "function f() { return 1; }" },
      { language: "javascript", code: "function f() { return 1; }" },
    );
    expect(same.identical).toBe(true);
    expect(same.entries).toEqual([]);

    const diff = compareRevisionOutputs(
      { language: "javascript", code: "function f() {\n  return 1;\n}" },
      { language: "javascript", code: "function f() {\n  return 2;\n}" },
    );
    expect(diff.kind).toBe("text");
    expect(diff.entries).toEqual([
      { kind: "changed", path: "Line 2", before: "  return 1;", after: "  return 2;" },
    ]);
  });

  it("truncates long outputs at a safe limit and handles hidden outputs", () => {
    const hidden = compareRevisionOutputs(undefined, { a: 1 });
    expect(hidden.hidden).toBe(true);

    const largeA = Array.from({ length: MAX_DIFF_ENTRIES + 25 }, (_, i) => `line ${i}`).join("\n");
    const largeB = Array.from({ length: MAX_DIFF_ENTRIES + 25 }, (_, i) => `changed ${i}`).join(
      "\n",
    );
    const diff = compareRevisionOutputs(largeA, largeB);
    expect(diff.truncated).toBe(true);
    expect(diff.entries.length).toBe(MAX_DIFF_ENTRIES);
  });
});

describe("Submissions view", () => {
  const baseTask = {
    id: "t1",
    onchainId: "a".repeat(64),
    title: "Test task",
    description: "desc",
    acceptanceCriteria: "crit",
    category: "general",
    taskType: "js-function",
    specSha256: "b".repeat(64),
    status: "under_review",
    reward: { asset: "XLM", assetContract: "C", amount: "10", baseUnits: "100000000" },
    deadline: new Date().toISOString(),
    constraints: { maxDurationSeconds: 120 },
    client: { id: "u1", address: "GCLIENT" },
    assignedAgent: null,
    rejections: 1,
    reviewWindowSeconds: 3600,
    submittedAt: new Date().toISOString(),
    escrow: { contractId: "C", network: "TESTNET" },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  it("lists revisions newest first and renders comparison and text safely", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Submissions
          history={{
            task: baseTask,
            role: "client",
            events: [],
            chainOps: [],
            reviews: [],
            disputes: [],
            agentRuns: [],
            submissions: [
              {
                id: "s1",
                attempt: 1,
                revision: 1,
                run_id: "10",
                status: "rejected",
                output: { language: "javascript", code: "function f() { return '<script>'; }" },
                output_sha256: "c".repeat(64),
                digest: "d".repeat(64),
                verification: { matches: false, method: "test-suite", passed: 0, total: 1 },
                created_at: "2026-01-01T00:00:00.000Z",
              },
              {
                id: "s2",
                attempt: 2,
                revision: 2,
                run_id: "11",
                status: "submitted",
                output: { language: "javascript", code: "function f() { return 1; }" },
                output_sha256: "e".repeat(64),
                digest: "f".repeat(64),
                verification: { matches: true, method: "test-suite", passed: 1, total: 1 },
                created_at: "2026-01-02T00:00:00.000Z",
              },
            ],
          }}
        />
      </MemoryRouter>,
    );
    expect(html.indexOf("Revision #2")).toBeLessThan(html.indexOf("Revision #1"));
    expect(html).toContain("Compare revisions");
    expect(html).toContain("[CHANGED]");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
  });

  it("shows hidden output message when output is absent", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Submissions
          history={{
            task: baseTask,
            role: null,
            events: [],
            chainOps: [],
            reviews: [],
            disputes: [],
            agentRuns: [],
            submissions: [
              {
                id: "s1",
                attempt: 1,
                revision: 1,
                status: "submitted",
                output: undefined,
                output_sha256: "c".repeat(64),
                digest: "d".repeat(64),
                verification: { matches: true, method: "test-suite", passed: 1, total: 1 },
                created_at: "2026-01-01T00:00:00.000Z",
              },
            ],
          }}
        />
      </MemoryRouter>,
    );
    expect(html).toContain("Output is visible to the task&#x27;s parties.");
  });
});
