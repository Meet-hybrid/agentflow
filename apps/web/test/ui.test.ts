import { describe, expect, it } from "vitest";
import { ApiError, parseSseFrames } from "../src/api.ts";
import { explorer, short } from "../src/components/ui.tsx";
import {
  readPendingChainOps,
  removePendingChainOp,
  storePendingChainOp,
} from "../src/useChainOp.ts";

describe("explorer links", () => {
  it("links testnet data to the testnet explorer only", () => {
    expect(explorer("tx", "abc", "Test SDF Network ; September 2015")).toBe(
      "https://stellar.expert/explorer/testnet/tx/abc",
    );
    expect(explorer("tx", "abc", "Public Global Stellar Network ; September 2015")).toBe(
      "https://stellar.expert/explorer/public/tx/abc",
    );
    expect(explorer("tx", "abc", "Standalone Network ; February 2017")).toBeNull();
  });

  it("shortens long identifiers", () => {
    expect(short("GABCDEFGHIJKLMNOPQRSTUVWXYZ", 4)).toBe("GABC…WXYZ");
    expect(short("short", 4)).toBe("short");
  });
});

import {
  marketplaceQuery,
  parseMarketplaceFilters,
  searchSnippetParts,
} from "../src/pages/Marketplace.tsx";

describe("marketplace filters (#86)", () => {
  it("defaults to open and round-trips through the URL query", () => {
    expect(parseMarketplaceFilters(new URLSearchParams()).status).toEqual(["open"]);
    const f = parseMarketplaceFilters(
      new URLSearchParams(
        "q=hello+world&status=open&status=paid&taskType=js-function&category=data&minReward=2&maxReward=9",
      ),
    );
    expect(f).toEqual({
      q: "hello world",
      status: ["open", "paid"],
      taskType: "js-function",
      category: "data",
      minReward: "2",
      maxReward: "9",
    });
    expect(parseMarketplaceFilters(marketplaceQuery(f))).toEqual(f);
    for (const taskType of ["python", "rubric-review"]) {
      expect(parseMarketplaceFilters(new URLSearchParams(`taskType=${taskType}`)).taskType).toBe(
        taskType,
      );
    }
  });
  it("keeps search and filters together and removes q when cleared", () => {
    const filters = parseMarketplaceFilters(
      new URLSearchParams("q=needle&status=paid&taskType=js-function"),
    );
    expect(marketplaceQuery(filters).get("q")).toBe("needle");
    const cleared = marketplaceQuery({ ...filters, q: "" });
    expect(cleared.has("q")).toBe(false);
    expect(cleared.get("status")).toBe("paid");
    expect(cleared.get("taskType")).toBe("js-function");
  });
  it("keeps a non-default sort in the URL query", () => {
    const f = parseMarketplaceFilters(new URLSearchParams("sort=reward_desc"));
    expect(f.sort).toBe("reward_desc");
    expect(marketplaceQuery(f).get("sort")).toBe("reward_desc");
    for (const qs of ["", "sort=newest", "sort=nope", "sort=toString"]) {
      const parsed = parseMarketplaceFilters(new URLSearchParams(qs));
      expect(parsed.sort, qs).toBeUndefined();
      expect(marketplaceQuery(parsed).has("sort"), qs).toBe(false);
    }
  });
  it("shows search matches as text, never as markup from a task", () => {
    expect(searchSnippetParts("&lt;img src=x&gt; <mark>cobalt</mark> &amp;lt;")).toEqual([
      { text: "<img src=x> ", match: false },
      { text: "cobalt", match: true },
      { text: " &lt;", match: false },
    ]);
  });
  it("ignores unknown statuses and types", () => {
    const f = parseMarketplaceFilters(new URLSearchParams("status=bogus&taskType=nope"));
    expect(f.status).toEqual([]);
    expect(f.taskType).toBe("");
    expect(f.category).toBe("");
  });
  it("keeps custom task categories so filters combine across facets (#161)", () => {
    const f = parseMarketplaceFilters(
      new URLSearchParams("status=open&category=machine-learning&minReward=5&maxReward=20"),
    );
    expect(f).toEqual({
      q: "",
      status: ["open"],
      taskType: "",
      category: "machine-learning",
      minReward: "5",
      maxReward: "20",
    });
    expect(parseMarketplaceFilters(marketplaceQuery(f))).toEqual(f);
  });
});

import { profileState } from "../src/pages/AgentProfile.tsx";

describe("agent profile states (#89)", () => {
  const data = { agent: {}, stats: {}, recentTasks: [] } as never;
  it("covers loading, error, empty and ready", () => {
    expect(profileState({ loading: true, error: null, data: null })).toBe("loading");
    expect(profileState({ loading: false, error: "boom", data: null })).toBe("error");
    expect(profileState({ loading: false, error: null, data })).toBe("empty");
    expect(
      profileState({
        loading: false,
        error: null,
        data: { ...(data as object), recentTasks: [{}] } as never,
      }),
    ).toBe("ready");
  });
});

import {
  draftResumePath,
  draftSaveTarget,
  fundingHandoffPath,
  isStaleDraftConflict,
  TASK_CREATION_STEPS,
  templateToForm,
  validateCreationStep,
} from "../src/pages/CreateTask.tsx";

describe("loading a template into the form (#92)", () => {
  it("fills the form and sets the deadline from the stored length", () => {
    const now = Date.UTC(2026, 11, 19, 12, 0, 0);
    const f = templateToForm(
      {
        id: "t1",
        title: "Weekly",
        description: "d",
        acceptanceCriteria: "c",
        category: "data",
        taskType: "csv-aggregate",
        spec: {
          type: "csv-aggregate",
          version: 1,
          csv: "region,amount\neu,1\n",
          groupBy: "region",
          metrics: [{ column: "amount", op: "sum" }],
          decimals: 2,
        },
        reward: { asset: "XLM", amount: "12.5" },
        deadlineLengthSeconds: 86_400,
        variables: [],
        createdAt: "",
        updatedAt: "",
      },
      now,
    );
    expect(f.title).toBe("Weekly");
    expect(f.category).toBe("data");
    expect(f.csv).toContain("eu,1");
    expect(f.metrics).toEqual([{ id: "m1", column: "amount", op: "sum" }]);
    expect(f.amount).toBe("12.5");
    expect(f.deadline.getTime()).toBe(now + 86_400_000);
  });

  it("substitutes variables before filling the creation form", () => {
    const f = templateToForm(
      {
        id: "t2",
        title: "Sales for {{region}}",
        description: "Sum {{amount}}",
        acceptanceCriteria: "Region {{region}} is processed",
        category: "general",
        taskType: "csv-aggregate",
        spec: {
          type: "csv-aggregate",
          version: 1,
          csv: "region,amount\n{{region}},{{amount}}\n",
          groupBy: "region",
          metrics: [{ column: "amount", op: "sum" }],
          decimals: 2,
        },
        reward: { asset: "XLM", amount: "{{reward}}" },
        deadlineLengthSeconds: 86_400,
        variables: ["amount", "region", "reward"],
        createdAt: "",
        updatedAt: "",
      },
      Date.UTC(2026, 11, 19, 12, 0, 0),
      { region: "eu", amount: "10", reward: "2.5" },
    );
    expect(f.title).toBe("Sales for eu");
    expect(f.csv).toContain("eu,10");
    expect(f.amount).toBe("2.5");
  });

  describe("draft creation wizard (#130)", () => {
    const now = Date.UTC(2026, 11, 19, 12, 0, 0);
    const values = {
      title: "Create a report",
      description: "Summarize records.",
      acceptanceCriteria: "Output is accurate.",
      category: "data",
      spec: {
        type: "csv-aggregate" as const,
        version: 1 as const,
        csv: "region,value\neu,2\n",
        groupBy: "region",
        metrics: [{ column: "value", op: "sum" as const }],
        decimals: 2,
      },
      reward: { asset: "XLM", amount: "1.0000001" },
      deadline: new Date(now + 3_600_000).toISOString(),
    };
    it("validates the ordered basics, specification, and reward steps", () => {
      expect(TASK_CREATION_STEPS).toHaveLength(4);
      expect(validateCreationStep(0, { ...values, title: "" }, now)).toHaveLength(1);
      expect(validateCreationStep(0, { ...values, category: "" }, now)).toHaveLength(1);
      expect(validateCreationStep(0, { ...values, category: "x".repeat(51) }, now)).toHaveLength(1);
      expect(validateCreationStep(0, values, now)).toEqual([]);
      expect(validateCreationStep(1, values, now)).toEqual([]);
      expect(validateCreationStep(2, values, now)).toEqual([]);
      expect(
        validateCreationStep(
          2,
          { ...values, reward: { ...values.reward, amount: "1.12345678" } },
          now,
        ),
      ).toHaveLength(1);
    });

    it("builds save, resume, conflict-reload, and funding handoff routes", () => {
      expect(draftSaveTarget(null, null)).toEqual({
        method: "POST",
        path: "/tasks",
        updatedAt: null,
      });
      expect(draftSaveTarget("draft-1", "2026-01-01T00:00:00.000000Z")).toEqual({
        method: "PATCH",
        path: "/tasks/draft-1",
        updatedAt: "2026-01-01T00:00:00.000000Z",
      });
      expect(draftResumePath("draft-1")).toBe("/tasks/draft-1");
      expect(fundingHandoffPath("draft-1")).toBe("/tasks/draft-1");
      expect(isStaleDraftConflict(new ApiError(409, "DRAFT_STALE", "stale"))).toBe(true);
      expect(isStaleDraftConflict(new Error("network"))).toBe(false);
    });
  });
});

describe("SSE framing and pending-operation local recovery metadata", () => {
  it("parses SSE frames correctly", () => {
    expect(parseSseFrames("data: test\n\n").frames).toEqual([{ data: "test" }]);
    expect(parseSseFrames("data: test1\ndata: test2\n\n").frames).toEqual([
      { data: "test1\ntest2" },
    ]);
  });

  it("stores, reads, and removes pending chain operations", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: (key: string) => {
        values.delete(key);
      },
      clear: () => values.clear(),
      key: (index: number) => [...values.keys()][index] ?? null,
      get length() {
        return values.size;
      },
    } as Storage;
    const op = { id: "1", taskId: "task-1", expiresAt: "2030-01-01T00:00:00Z" };
    storePendingChainOp(op, storage);
    expect(readPendingChainOps(storage)).toEqual([op]);
    removePendingChainOp(op.id, storage);
    expect(readPendingChainOps(storage)).toEqual([]);
  });
});

describe("task SSE and chain recovery helpers", () => {
  it("parses SSE ids, names and JSON data while preserving partial frames", () => {
    const parsed = parseSseFrames(
      'id: 42\nevent: task_updated\ndata: {"status":"paid"}\n\npartial',
    );
    expect(parsed.frames).toEqual([{ id: "42", event: "task_updated", data: '{"status":"paid"}' }]);
    expect(parsed.remainder).toBe("partial");
  });

  it("stores only operation recovery metadata and removes it on discard", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: (key: string) => {
        values.delete(key);
      },
      clear: () => values.clear(),
      key: (index: number) => [...values.keys()][index] ?? null,
      get length() {
        return values.size;
      },
    } as Storage;
    storePendingChainOp(
      { id: "op-1", taskId: "task-1", expiresAt: "2030-01-01T00:00:00Z" },
      storage,
    );
    const serialized = storage.getItem("agentflow.pending-chain-ops") ?? "";
    expect(serialized).not.toContain("xdr");
    expect(serialized).not.toContain("signedXdr");
    expect(readPendingChainOps(storage)).toEqual([
      { id: "op-1", taskId: "task-1", expiresAt: "2030-01-01T00:00:00Z" },
    ]);
    removePendingChainOp("op-1", storage);
    expect(readPendingChainOps(storage)).toEqual([]);
  });
});
