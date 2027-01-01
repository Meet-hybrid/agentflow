import { screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it } from "vitest";
import { api, button, findAlert, makeTask, OTHER_ADDRESS, openApp } from "./app.tsx";
import { apiError } from "./helpers.ts";

const cap = { asset: "XLM", period: "daily", cap: "50", usage: "10", remaining: "40" };
const agent = {
  id: "agent-1",
  name: "Sales agent",
  payout_address: OTHER_ADDRESS,
  status: "active",
};

beforeEach(() => {
  api.reply("GET", "/teams", { body: [] });
  api.reply("GET", "/tasks", { body: [] });
  api.reply("GET", "/spending-caps", { body: [] });
});

it("asks a visitor to connect a wallet", async () => {
  openApp("/dashboard");
  expect(await screen.findByText("Connect your wallet to see your dashboard.")).toBeVisible();
});

it("shows loading, then tasks, caps and agents", async () => {
  const draft = makeTask({ id: "task-2", title: "Unfinished", status: "draft" });
  api.reply("GET", "/tasks", { body: [makeTask(), draft] });
  api.reply("GET", "/spending-caps", { body: [cap] });
  const releases = ["/teams", "/tasks", "/spending-caps"].map((path) => api.hold("GET", path));
  openApp("/dashboard", { agents: [agent] });
  expect(await screen.findByRole("status", { name: "Loading tasks…" })).toBeVisible();
  expect(screen.getByRole("status", { name: "Loading teams…" })).toBeVisible();
  expect(screen.getByRole("status", { name: "Loading spending caps…" })).toBeVisible();
  expect(screen.queryByText(/No tasks yet/)).not.toBeInTheDocument();

  for (const release of releases) release();
  expect(await screen.findByRole("link", { name: "Aggregate sales" })).toHaveAttribute(
    "href",
    "/tasks/task-1",
  );
  expect(screen.getAllByRole("link", { name: "Edit draft" })).toHaveLength(1);
  expect(screen.getByRole("link", { name: "Edit draft" })).toHaveAttribute(
    "href",
    "/tasks/new?draft=task-2",
  );
  expect(await screen.findByLabelText("XLM daily cap")).toHaveValue("50");
  expect(screen.getByText("Sales agent")).toBeVisible();
});

it("shows an empty account", async () => {
  openApp("/dashboard", {});
  expect(await screen.findByText(/No tasks yet/)).toBeVisible();
  expect(await screen.findByText(/You are not in any teams yet/)).toBeVisible();
  expect(screen.getByText(/You operate no personal agents/)).toBeVisible();
});

it("shows an error for each part that fails to load", async () => {
  api.reply("GET", "/tasks", apiError(500, "tasks unavailable"));
  api.reply("GET", "/teams", apiError(500, "teams unavailable"));
  api.reply("GET", "/spending-caps", apiError(500, "caps unavailable"));
  openApp("/dashboard", {});
  expect(await findAlert("tasks unavailable")).toBeVisible();
  expect(await findAlert("teams unavailable")).toBeVisible();
  expect(await findAlert("caps unavailable")).toBeVisible();
  expect(screen.queryByText(/No tasks yet/)).not.toBeInTheDocument();
});

it("saves a spending cap, and shows why one was refused", async () => {
  api.reply("GET", "/spending-caps", { body: [cap] });
  api.reply("PUT", "/spending-caps", apiError(409, "caps are being updated"), { body: {} });
  const { user } = openApp("/dashboard", {});
  const input = await screen.findByLabelText("XLM daily cap");
  await user.clear(input);
  await user.type(input, "75");
  await user.click(button("Save cap"));
  expect(await findAlert("caps are being updated")).toBeVisible();

  await user.click(button("Save cap"));
  await waitFor(() => expect(screen.queryByText("caps are being updated")).not.toBeInTheDocument());
  expect(api.sent("PUT", "/spending-caps").at(-1)?.body).toEqual({
    asset: "XLM",
    period: "daily",
    amount: "75",
  });
});

it("registers an agent and shows its key once", async () => {
  api.reply("POST", "/agents", apiError(409, "that name is taken"), {
    status: 201,
    body: { apiKey: "afk_example" },
  });
  const { user } = openApp("/dashboard", {});
  await user.type(await screen.findByLabelText("Name"), "Sales agent");
  await user.click(button("Register agent"));
  expect(await findAlert(/Enter a Stellar public key/)).toBeVisible();
  expect(api.sent("POST", "/agents")).toHaveLength(0);

  await user.type(screen.getByLabelText(/Payout account/), OTHER_ADDRESS);
  await user.click(button("Register agent"));
  expect(await findAlert("that name is taken")).toBeVisible();
  expect(screen.queryByText("afk_example")).not.toBeInTheDocument();

  await user.click(button("Register agent"));
  expect(await screen.findByText("afk_example")).toBeVisible();
});
