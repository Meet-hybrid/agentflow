/** Post a task: the form, drafts, templates, and the hand-off to funding. */
import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import type { TaskTemplate } from "../src/api.ts";
import {
  api,
  button,
  expectSignedOnce,
  findAlert,
  makeHistory,
  makeTask,
  openApp,
  PAST,
  replyChainOp,
  replyTask,
} from "./app.tsx";
import { apiError } from "./helpers.ts";

type User = ReturnType<typeof openApp>["user"];

const draft = makeTask({ status: "draft" });
const template: TaskTemplate = {
  id: "tpl-1",
  title: "Monthly totals",
  description: "Totals for {{month}}",
  acceptanceCriteria: "Matches the recomputed table",
  category: "general",
  taskType: "csv-aggregate",
  spec: {
    type: "csv-aggregate",
    version: 1,
    csv: "team,cost\na,1\nb,2\n",
    groupBy: "team",
    metrics: [{ column: "cost", op: "sum" }],
    decimals: 2,
  },
  reward: { asset: "XLM", amount: "7" },
  deadlineLengthSeconds: 86_400,
  variables: ["month"],
  createdAt: PAST,
  updatedAt: PAST,
};

beforeEach(() => api.reply("GET", "/templates", { body: [] }));

async function openForm() {
  const opened = openApp("/tasks/new", {});
  await screen.findByRole("heading", { name: "Step 1 of 4: Basics" });
  return opened;
}

const nextStep = async (user: User, step: number) => {
  await user.click(button("Continue"));
  await screen.findByRole("heading", { name: new RegExp(`^Step ${step} of 4`) });
};

it("asks a visitor to connect a wallet", async () => {
  openApp("/tasks/new");
  expect(await screen.findByText("Connect your wallet to post a task.")).toBeVisible();
});

it("creates a task and funds it", async () => {
  const { router, user } = await openForm();
  const title = screen.getByLabelText("Title");
  await user.clear(title);
  await user.type(title, "Aggregate sales");
  await nextStep(user, 2);
  expect(screen.getByRole("cell", { name: "10.75" })).toBeVisible();
  await nextStep(user, 3);
  await nextStep(user, 4);

  api.reply("POST", "/tasks", { status: 201, body: draft });
  replyTask(makeHistory("client", { status: "draft" }));
  const prepared = replyChainOp({ status: "confirmed" }, makeHistory("client"));
  await user.click(button("Save and continue to funding"));

  const fund = await screen.findByRole("button", { name: "Fund escrow (10 XLM)" });
  expect(router.state.location.pathname).toBe("/tasks/task-1");
  expect(api.sent("POST", "/tasks").map((call) => call.body)).toEqual([
    expect.objectContaining({
      title: "Aggregate sales",
      reward: { asset: "XLM", amount: "10" },
      spec: expect.objectContaining({ type: "csv-aggregate", groupBy: "region" }),
    }),
  ]);

  await waitFor(() => expect(fund).toBeEnabled());
  await user.click(fund);
  expect(await screen.findByText(/Confirmed on Stellar/)).toBeVisible();
  expect(await screen.findByText(/No agent has applied yet/)).toBeVisible();
  expect(api.sent("POST", "/tasks/task-1/chain-ops")[0]?.body).toEqual({ action: "fund" });
  expectSignedOnce(prepared);
});

it("stays on a step until its fields are valid", async () => {
  const { user } = await openForm();
  await user.clear(screen.getByLabelText("Title"));
  await user.click(button("Continue"));
  expect(await findAlert("Enter a title of at least 3 characters.")).toBeVisible();
  expect(screen.getByLabelText("Title")).toHaveFocus();
  expect(screen.getByRole("heading", { name: "Step 1 of 4: Basics" })).toBeVisible();
});

it.each([
  [401, "session expired, sign in again"],
  [403, "your account cannot post tasks"],
  [409, "a task with this title exists"],
])("keeps the form when the API answers %i", async (code, message) => {
  api.reply("POST", "/tasks", apiError(code, message));
  const { router, user } = await openForm();
  await user.click(button("Save draft"));
  expect(await findAlert(message)).toBeVisible();
  expect(screen.queryByText(/Draft saved/)).not.toBeInTheDocument();
  expect(router.state.location.pathname + router.state.location.search).toBe("/tasks/new");
  expect(button("Save draft")).toBeEnabled();
});

describe("drafts", () => {
  it("saves a draft and puts it in the URL", async () => {
    api.reply("POST", "/tasks", { status: 201, body: draft });
    const { router, user } = await openForm();
    await user.click(button("Save draft"));
    expect(await screen.findByText(/Draft saved/)).toBeVisible();
    expect(await screen.findByRole("button", { name: "Cancel draft" })).toBeEnabled();
    expect(router.state.location.search).toBe("?draft=task-1");
  });

  it("shows loading, then resumes a draft from the URL", async () => {
    api.reply("GET", "/tasks/task-1", { body: draft });
    const release = api.hold("GET", "/tasks/task-1");
    openApp("/tasks/new?draft=task-1", {});
    expect(await screen.findByText("Loading saved draft…")).toBeVisible();
    release();
    expect(await screen.findByLabelText("Title")).toHaveValue("Aggregate sales");
  });

  it.each([
    ["a missing draft", apiError(404, "task not found"), "task not found"],
    ["a funded task", { body: makeTask() }, "Only an unfunded draft can be resumed."],
  ])("shows an error for %s", async (_name, reply, message) => {
    api.reply("GET", "/tasks/task-1", reply);
    openApp("/tasks/new?draft=task-1", {});
    expect(await findAlert(message)).toBeVisible();
    expect(screen.queryByLabelText("Title")).not.toBeInTheDocument();
  });

  it("offers the newer version when the draft changed elsewhere", async () => {
    api.reply("GET", "/tasks/task-1", { body: draft });
    api.reply("PATCH", "/tasks/task-1", apiError(409, "draft is out of date", "DRAFT_STALE"));
    const { user } = openApp("/tasks/new?draft=task-1", {});
    await user.click(await screen.findByRole("button", { name: "Save draft" }));
    expect(await findAlert("draft is out of date")).toBeVisible();

    api.reply("GET", "/tasks/task-1", { body: { ...draft, title: "Newer title" } });
    await user.click(button("Reload latest draft"));
    await waitFor(() => expect(screen.getByLabelText("Title")).toHaveValue("Newer title"));
    expect(screen.queryByText("draft is out of date")).not.toBeInTheDocument();
  });
});

describe("templates", () => {
  const choose = async (user: User) => {
    await screen.findByRole("option", { name: "Monthly totals" });
    await user.selectOptions(screen.getByRole("combobox", { name: /^Template/ }), "tpl-1");
  };

  it("has nothing to load until one is chosen", async () => {
    await openForm();
    expect(button("Load template")).toBeDisabled();
    expect(button("Create draft from template")).toBeDisabled();
  });

  it("saves the form as a template", async () => {
    api.reply("POST", "/templates", { status: 201, body: template });
    const { user } = await openForm();
    await user.click(button("Save current form as template"));
    expect(await screen.findByText('Saved template "Monthly totals".')).toBeVisible();
    expect(api.sent("POST", "/templates").map((call) => call.body)).toEqual([
      expect.objectContaining({ reward: { asset: "XLM", amount: "10" }, category: "general" }),
    ]);
    expect(button("Load template")).toBeEnabled();
  });

  it("shows why a template was not saved", async () => {
    api.reply("POST", "/templates", apiError(409, "too many templates"));
    const { user } = await openForm();
    await user.click(button("Save current form as template"));
    expect(await findAlert("too many templates")).toBeVisible();
    expect(screen.queryByText(/Saved template/)).not.toBeInTheDocument();
  });

  it("opens a template with its variables filled in", async () => {
    api.reply("GET", "/templates", { body: [template] });
    const { user } = await openForm();
    await choose(user);
    await user.type(screen.getByLabelText("month"), "May");
    await user.click(button("Load template"));
    expect(await screen.findByText(/Loaded template "Monthly totals"/)).toBeVisible();
    expect(screen.getByLabelText("Title")).toHaveValue("Monthly totals");
    expect(screen.getByLabelText("Description")).toHaveValue("Totals for May");
  });

  it("creates a draft straight from a template", async () => {
    api.reply("GET", "/templates", { body: [template] });
    api.reply("POST", "/templates/tpl-1/instantiate", { status: 201, body: draft });
    replyTask(makeHistory("client", { status: "draft" }));
    const { router, user } = await openForm();
    await choose(user);
    await user.type(screen.getByLabelText("month"), "May");
    await user.click(button("Create draft from template"));
    expect(await screen.findByRole("button", { name: "Fund escrow (10 XLM)" })).toBeVisible();
    expect(router.state.location.pathname).toBe("/tasks/task-1");
    expect(api.sent("POST", "/templates/tpl-1/instantiate")[0]?.body).toEqual({
      variables: { month: "May" },
    });
  });

  it("shows when templates cannot be loaded", async () => {
    api.reply("GET", "/templates", apiError(500, "templates unavailable"));
    await openForm();
    expect(await findAlert("templates unavailable")).toBeVisible();
  });
});
