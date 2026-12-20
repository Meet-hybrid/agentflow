import { describe, expect, it } from "vitest";
import { explorer, short } from "../src/components/ui.tsx";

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

import { marketplaceQuery, parseMarketplaceFilters } from "../src/pages/Marketplace.tsx";

describe("marketplace filters (#86)", () => {
  it("defaults to open and round-trips through the URL query", () => {
    expect(parseMarketplaceFilters(new URLSearchParams()).status).toEqual(["open"]);
    const f = parseMarketplaceFilters(
      new URLSearchParams("status=open&status=paid&taskType=js-function&minReward=2&maxReward=9"),
    );
    expect(f).toEqual({
      status: ["open", "paid"],
      taskType: "js-function",
      minReward: "2",
      maxReward: "9",
    });
    expect(parseMarketplaceFilters(marketplaceQuery(f))).toEqual(f);
  });
  it("ignores unknown statuses and types", () => {
    const f = parseMarketplaceFilters(new URLSearchParams("status=bogus&taskType=nope"));
    expect(f.status).toEqual([]);
    expect(f.taskType).toBe("");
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

import { templateToForm } from "../src/pages/CreateTask.tsx";

describe("loading a template into the form (#92)", () => {
  it("fills the form and sets the deadline from the stored length", () => {
    const now = Date.UTC(2026, 11, 19, 12, 0, 0);
    const f = templateToForm(
      {
        id: "t1",
        title: "Weekly",
        description: "d",
        acceptanceCriteria: "c",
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
        createdAt: "",
        updatedAt: "",
      },
      now,
    );
    expect(f.title).toBe("Weekly");
    expect(f.csv).toContain("eu,1");
    expect(f.metrics).toEqual([{ id: "m1", column: "amount", op: "sum" }]);
    expect(f.amount).toBe("12.5");
    expect(f.deadline.getTime()).toBe(now + 86_400_000);
  });
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import {
  canWithdrawApplication,
  OwnApplicationList,
  submitWithdrawApplication,
} from "../src/pages/TaskDetail.tsx";

describe("withdrawing a pending application (#186)", () => {
  const pendingApp = {
    id: "app-1",
    agent_id: "agent-1",
    agent_name: "Alpha Agent",
    agent_description: "CSV worker",
    payout_address: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    message: "Ready to help",
    status: "pending",
  };

  it("allows withdraw only when the task is open and the application is pending", () => {
    expect(canWithdrawApplication("open", "pending")).toBe(true);
    expect(canWithdrawApplication("open", "withdrawn")).toBe(false);
    expect(canWithdrawApplication("open", "accepted")).toBe(false);
    expect(canWithdrawApplication("assigned", "pending")).toBe(false);
  });

  it("renders the withdraw button for pending applications on open tasks and hides it otherwise", () => {
    const openHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(OwnApplicationList, {
          taskStatus: "open",
          applications: [pendingApp],
          withdrawingId: null,
          error: null,
          onWithdraw: () => {},
        }),
      ),
    );
    expect(openHtml).toContain("Alpha Agent");
    expect(openHtml).toContain("Withdraw application");

    const withdrawnHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(OwnApplicationList, {
          taskStatus: "open",
          applications: [{ ...pendingApp, status: "withdrawn" }],
          withdrawingId: null,
          error: "application is withdrawn, not pending",
          onWithdraw: () => {},
        }),
      ),
    );
    expect(withdrawnHtml).not.toContain("Withdraw application");
    expect(withdrawnHtml).toContain("application is withdrawn, not pending");
  });

  it("handles withdraw success and failure responses", async () => {
    const ok = await submitWithdrawApplication(
      "task-1",
      "app-1",
      async (taskId, applicationId) => ({
        id: applicationId,
        agent_id: "agent-1",
        message: taskId,
        status: "withdrawn",
      }),
    );
    expect(ok).toEqual({
      ok: true,
      application: { id: "app-1", agent_id: "agent-1", message: "task-1", status: "withdrawn" },
    });

    const fail = await submitWithdrawApplication("task-1", "app-1", async () => {
      throw new Error("task is assigned, not open");
    });
    expect(fail).toEqual({ ok: false, error: "task is assigned, not open" });
  });
});
