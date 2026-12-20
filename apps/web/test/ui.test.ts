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

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import {
  MARKETPLACE_SORT_LABELS,
  MARKETPLACE_SORTS,
  Marketplace,
  marketplaceQuery,
  parseMarketplaceFilters,
} from "../src/pages/Marketplace.tsx";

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
      sort: "newest",
    });
    expect(parseMarketplaceFilters(marketplaceQuery(f))).toEqual(f);
  });
  it("ignores unknown statuses and types", () => {
    const f = parseMarketplaceFilters(new URLSearchParams("status=bogus&taskType=nope"));
    expect(f.status).toEqual([]);
    expect(f.taskType).toBe("");
    expect(f.sort).toBe("newest");
  });
});

describe("marketplace sort selector (#185)", () => {
  it("parses and round-trips valid sort options and falls back to newest", () => {
    for (const sort of MARKETPLACE_SORTS) {
      const parsed = parseMarketplaceFilters(new URLSearchParams(`sort=${sort}`));
      expect(parsed.sort).toBe(sort);
      const q = marketplaceQuery(parsed);
      expect(parseMarketplaceFilters(q).sort).toBe(sort);
      if (sort === "newest") expect(q.get("sort")).toBeNull();
      else expect(q.get("sort")).toBe(sort);
    }
    expect(parseMarketplaceFilters(new URLSearchParams("sort=bogus")).sort).toBe("newest");
  });

  it("renders the sort selector with all options and the selected URL value", () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ["/?sort=reward"] },
        createElement(Marketplace),
      ),
    );
    expect(html).toContain("Sort by");
    for (const sort of MARKETPLACE_SORTS) {
      expect(html).toContain(`value="${sort}"`);
      expect(html).toContain(MARKETPLACE_SORT_LABELS[sort]);
    }
    expect(html).toContain('<option value="reward" selected="">');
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
