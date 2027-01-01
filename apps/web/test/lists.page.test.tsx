/** Marketplace, agents, agent profile and arbiter pages. */
import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { api, button, findAlert, makeTask, OTHER_ADDRESS, openApp, PAST } from "./app.tsx";
import { apiError } from "./helpers.ts";

const page = (...titles: string[]) => ({
  body: {
    items: titles.map((title, i) => makeTask({ id: `${title}-${i}`, title })),
    nextCursor: null,
  },
});

describe("marketplace", () => {
  it("shows loading, then the open tasks", async () => {
    api.reply("GET", "/tasks", page("Aggregate sales"));
    const release = api.hold("GET", "/tasks");
    openApp("/");
    expect(await screen.findByRole("status", { name: "Loading tasks…" })).toBeVisible();
    expect(screen.queryByText("No tasks match these filters yet.")).not.toBeInTheDocument();

    release();
    const link = await screen.findByRole("link", { name: "Aggregate sales" });
    expect(link).toHaveAttribute("href", "/tasks/Aggregate sales-0");
    expect(screen.getByText("10 XLM")).toBeVisible();
    expect(screen.queryByRole("status", { name: "Loading tasks…" })).not.toBeInTheDocument();
    expect(api.sent("GET", "/tasks")[0]?.path).toBe("/tasks?status=open&cursor=");
  });

  it("shows an empty result", async () => {
    api.reply("GET", "/tasks", page());
    openApp("/");
    expect(await screen.findByText("No tasks match these filters yet.")).toBeVisible();
  });

  it("shows an API error and no empty result", async () => {
    api.reply("GET", "/tasks", apiError(503, "marketplace unavailable"));
    openApp("/");
    expect(await findAlert("marketplace unavailable")).toBeVisible();
    expect(screen.queryByText("No tasks match these filters yet.")).not.toBeInTheDocument();
  });

  it("loads more tasks, and keeps the first ones when that fails", async () => {
    const first = { body: { items: [makeTask()], nextCursor: "next" } };
    api.reply("GET", "/tasks?status=open&cursor=", first);
    api.reply(
      "GET",
      "/tasks?status=open&cursor=next",
      apiError(503, "try again"),
      page("Second task"),
    );
    const { user } = openApp("/");
    await user.click(await screen.findByRole("button", { name: "Load more" }));
    expect(await findAlert("try again")).toBeVisible();
    expect(screen.getByRole("link", { name: "Aggregate sales" })).toBeVisible();

    await user.click(button("Load more"));
    expect(await screen.findByRole("link", { name: "Second task" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
  });

  it("reads its filters from the URL", async () => {
    api.reply("GET", "/tasks", page());
    openApp("/?q=sales&status=paid&taskType=python&minReward=5&sort=reward_desc");
    expect(await screen.findByRole("searchbox", { name: "Search tasks" })).toHaveValue("sales");
    expect(screen.getByRole("checkbox", { name: "paid" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "open" })).not.toBeChecked();
    expect(screen.getByLabelText("Type")).toHaveValue("python");
    expect(screen.getByLabelText("Minimum reward")).toHaveValue("5");
    expect(screen.getByLabelText("Sort by")).toHaveValue("reward_desc");
    expect(api.sent("GET", "/tasks")[0]?.path).toBe(
      "/tasks?q=sales&status=paid&taskType=python&minReward=5&sort=reward_desc&cursor=",
    );
  });

  it("writes filter changes to the URL and asks the API again", async () => {
    api.reply("GET", "/tasks", page());
    const { router, user } = openApp("/");
    await user.selectOptions(await screen.findByLabelText("Type"), "js-function");
    await user.click(screen.getByRole("checkbox", { name: "paid" }));
    expect(router.state.location.search).toBe("?status=open&status=paid&taskType=js-function");
    await waitFor(() =>
      expect(api.sent("GET", "/tasks").at(-1)?.path).toBe(
        "/tasks?status=open&status=paid&taskType=js-function&cursor=",
      ),
    );
  });

  it("follows the router: leaves, goes back, and applies a new URL", async () => {
    api.reply("GET", "/tasks", page("Aggregate sales"));
    api.reply("GET", "/agents", { body: [] });
    const { router, user } = openApp("/?status=paid");
    await screen.findByRole("link", { name: "Aggregate sales" });
    await user.click(screen.getByRole("link", { name: "Agents" }));
    expect(router.state.location.pathname).toBe("/agents");
    expect(await screen.findByText("No agents registered yet.")).toBeVisible();

    await router.navigate(-1);
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "paid" })).toBeChecked());
    expect(router.state.location.search).toBe("?status=paid");

    await router.navigate("/?status=disputed");
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "disputed" })).toBeChecked());
    expect(screen.getByRole("checkbox", { name: "paid" })).not.toBeChecked();
  });

  it("drops the previous results when a new filter fails to load", async () => {
    api.reply("GET", "/tasks?status=open&cursor=", page("Aggregate sales"));
    api.reply("GET", "/tasks?status=paid&cursor=", apiError(503, "search unavailable"));
    const { router } = openApp("/");
    await screen.findByRole("link", { name: "Aggregate sales" });
    await router.navigate("/?status=paid");
    expect(await findAlert("search unavailable")).toBeVisible();
    expect(screen.queryByRole("link", { name: "Aggregate sales" })).not.toBeInTheDocument();
  });

  it("ignores an older search that answers after a newer one", async () => {
    api.reply("GET", "/tasks?status=open&cursor=", page("Old result"));
    api.reply("GET", "/tasks?status=paid&cursor=", page("New result"));
    const releaseOld = api.hold("GET", "/tasks?status=open&cursor=");
    const { router } = openApp("/");
    await waitFor(() => expect(api.sent("GET", "/tasks")).toHaveLength(1));
    await router.navigate("/?status=paid");
    expect(await screen.findByRole("link", { name: "New result" })).toBeVisible();

    releaseOld();
    // A macrotask later the old reply has been read and any update rendered.
    await new Promise((resolve) => setImmediate(resolve));
    await waitFor(() => expect(screen.getByRole("link", { name: "New result" })).toBeVisible());
    expect(screen.queryByRole("link", { name: "Old result" })).not.toBeInTheDocument();
  });
});

const agent = {
  id: "agent-1",
  name: "Sales agent",
  description: "Aggregates tables",
  payout_address: OTHER_ADDRESS,
  capabilities: [{ taskType: "csv-aggregate", maxRows: 500 }],
  status: "active",
  operator: OTHER_ADDRESS,
  tasks_paid: 3,
  rating_count: 2,
  average_rating: 4.5,
};

describe("agents", () => {
  it("shows loading, then the registered agents", async () => {
    api.reply("GET", "/agents", { body: [agent] });
    const release = api.hold("GET", "/agents");
    openApp("/agents");
    expect(await screen.findByRole("status", { name: "Loading agents…" })).toBeVisible();
    release();
    expect(await screen.findByRole("link", { name: "Sales agent" })).toHaveAttribute(
      "href",
      "/agents/agent-1",
    );
    expect(screen.getByText("csv-aggregate ≤500 rows")).toBeVisible();
    expect(screen.getByText("4.5 / 5 (2 reviews)")).toBeVisible();
  });

  it("shows when there are none", async () => {
    api.reply("GET", "/agents", { body: [] });
    openApp("/agents");
    expect(await screen.findByText("No agents registered yet.")).toBeVisible();
  });

  it("shows an API error", async () => {
    api.reply("GET", "/agents", apiError(500, "agents unavailable"));
    openApp("/agents");
    expect(await findAlert("agents unavailable")).toBeVisible();
    expect(screen.queryByText("No agents registered yet.")).not.toBeInTheDocument();
  });
});

describe("agent profile", () => {
  const profile = (recentTasks: unknown[], ratingCount: number) => ({
    body: {
      agent,
      stats: {
        tasksCompleted: 3,
        tasksRejected: 1,
        tasksDisputed: 0,
        disputesWon: 0,
        disputesLost: 0,
        earnings: ratingCount ? [{ asset: "XLM", amount: "30", baseUnits: "300000000" }] : [],
      },
      recentTasks,
      reputation: {
        ratingCount,
        averageRating: 4,
        distribution: { 1: 0, 2: 0, 3: 0, 4: 1, 5: 0 },
        reviews: ratingCount
          ? [{ id: "r1", rating: 4, feedback: "Good work", createdAt: PAST, updatedAt: PAST }]
          : [],
        nextCursor: null,
      },
    },
  });

  it("shows loading, then stats, reviews and tasks", async () => {
    api.reply("GET", "/agents/agent-1/stats", profile([makeTask()], 1));
    const release = api.hold("GET", "/agents/agent-1/stats");
    openApp("/agents/agent-1");
    expect(await screen.findByRole("status", { name: "Loading agent profile…" })).toBeVisible();
    release();
    expect(await screen.findByRole("heading", { name: "Sales agent" })).toBeVisible();
    expect(screen.getByText("30 XLM")).toBeVisible();
    expect(screen.getByText(/Good work/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Aggregate sales" })).toBeVisible();
  });

  it("shows when there are no tasks or reviews", async () => {
    api.reply("GET", "/agents/agent-1/stats", profile([], 0));
    openApp("/agents/agent-1");
    expect(await screen.findByText("This agent has no tasks yet.")).toBeVisible();
    expect(screen.getByText("No reviews yet.")).toBeVisible();
    expect(screen.getByText("none yet")).toBeVisible();
  });

  it("shows an unknown agent as an error", async () => {
    api.reply("GET", "/agents/agent-1/stats", apiError(404, "agent not found"));
    openApp("/agents/agent-1");
    expect(await findAlert("agent not found")).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Reputation" })).not.toBeInTheDocument();
  });
});

describe("arbiter", () => {
  const dispute = {
    id: "d1",
    task_id: "task-1",
    title: "Aggregate sales",
    reason: "The totals are wrong",
    opened_by_type: "client",
    created_at: PAST,
  };
  const decision = {
    id: "x1",
    task_id: "task-2",
    task_title: "Old task",
    arbiter_address: OTHER_ADDRESS,
    payee_bps: 2500,
    ledger: 42,
    tx_hash: "d".repeat(64),
    decided_at: PAST,
  };

  it("shows loading, then open disputes and past decisions", async () => {
    api.reply("GET", "/arbiter/disputes", { body: [dispute] });
    api.reply("GET", "/arbiter/decisions", { body: [decision] });
    const releases = ["disputes", "decisions"].map((p) => api.hold("GET", `/arbiter/${p}`));
    openApp("/arbiter", { isArbiter: true });
    expect(await screen.findByRole("status", { name: "Loading disputes…" })).toBeVisible();
    expect(screen.getByRole("status", { name: "Loading decisions…" })).toBeVisible();
    for (const release of releases) release();

    const open = await screen.findByRole("link", { name: "Aggregate sales" });
    expect(open).toHaveAttribute("href", "/tasks/task-1");
    expect(screen.getByText("The totals are wrong")).toBeVisible();
    const past = screen.getByRole("list", { name: "Past arbiter decisions" });
    expect(await within(past).findByText(/agent received 25%/)).toBeVisible();
  });

  it("shows when there are no disputes or decisions", async () => {
    api.reply("GET", "/arbiter/disputes", { body: [] });
    api.reply("GET", "/arbiter/decisions", { body: [] });
    openApp("/arbiter", { isArbiter: true });
    expect(await screen.findByText("No open disputes.")).toBeVisible();
    expect(await screen.findByText("No arbiter decisions recorded yet.")).toBeVisible();
  });

  it("shows API errors for both lists", async () => {
    api.reply("GET", "/arbiter/disputes", apiError(403, "arbiter only"));
    api.reply("GET", "/arbiter/decisions", apiError(500, "decisions unavailable"));
    openApp("/arbiter", { isArbiter: true });
    expect(await findAlert("arbiter only")).toBeVisible();
    expect(await findAlert("decisions unavailable")).toBeVisible();
    expect(screen.queryByText("No open disputes.")).not.toBeInTheDocument();
  });

  it("keeps the dispute queue from everyone else", async () => {
    api.reply("GET", "/arbiter/decisions", { body: [] });
    openApp("/arbiter", {});
    expect(await screen.findByRole("button", { name: "Sign out" })).toBeVisible();
    expect(
      screen.getByText("Only the configured arbiter can see the dispute queue."),
    ).toBeVisible();
    expect(api.sent("GET", "/arbiter/disputes")).toHaveLength(0);
  });
});
