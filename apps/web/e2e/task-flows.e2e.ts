import { hashJson, runCsvAggregate } from "@agentflow/shared";
import { expect, type Page, test } from "@playwright/test";
import { Keypair } from "@stellar/stellar-sdk";
import {
  api,
  apiSignIn,
  chainOp,
  createAssignedTask,
  createDisputedTask,
  createFundedTask,
  createUnderReviewTask,
  fixtureKey,
  readArbiterKeypair,
  registerAgent,
  SPEC,
  taskBody,
  waitForTaskStatus,
} from "./support/api.ts";
import { API_URL } from "./support/test-env.ts";
import { installTestWallet, signInInBrowser } from "./support/wallet.ts";

const statusBadge = (page: Page) => page.locator(".task-head .badge");
const progress = (page: Page) =>
  page.locator("section.actions .alert[role='status'][aria-live='polite']");

async function expectConfirmed(page: Page, status: string): Promise<void> {
  await expect(progress(page)).toContainText("Waiting for network confirmation…");
  await expect(statusBadge(page)).toHaveText(status);
  await expect(progress(page)).toContainText("Confirmed on Stellar.");
}

test("client creates and funds a task", async ({ page }) => {
  const client = fixtureKey("fund");
  await signInInBrowser(page, client);

  await page.goto("/tasks/new");
  await expect(page.getByRole("heading", { name: "Post a task" })).toBeVisible();
  await page.getByRole("button", { name: "Create draft", exact: true }).click();
  await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]+$/);
  await expect(statusBadge(page)).toHaveText("draft");

  await page.getByRole("button", { name: /Fund escrow/ }).click();
  await expectConfirmed(page, "open");
});

test("client accepts an agent application", async ({ page }) => {
  const client = await apiSignIn();
  const funded = await createFundedTask(client);
  const agent = await registerAgent();
  await api("POST", `/tasks/${funded.taskId}/applications`, agent.apiKey, {
    message: "I can aggregate this CSV.",
  });

  await signInInBrowser(page, client.kp);
  await page.goto(`/tasks/${funded.taskId}`);
  await expect(page.getByRole("button", { name: /^Assign agent/ })).toBeVisible();
  await page.getByRole("button", { name: /^Assign agent/ }).click();
  await expectConfirmed(page, "assigned");
});

test("client approves a verified submission", async ({ page }) => {
  const client = await apiSignIn();
  const seeded = await createUnderReviewTask(client);

  await signInInBrowser(page, client.kp);
  await page.goto(`/tasks/${seeded.taskId}`);
  await expect(
    page.getByText("Verified: matches an independent deterministic recomputation."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Approve and release payment" }).click();
  await expectConfirmed(page, "paid");
});

test("client rejects a submission with a reason", async ({ page }) => {
  const client = await apiSignIn();
  const seeded = await createUnderReviewTask(client);
  const reason = "The output does not match the acceptance criteria.";

  await signInInBrowser(page, client.kp);
  await page.goto(`/tasks/${seeded.taskId}`);
  await page.getByLabel(/Reason/).fill(reason);
  await page.getByRole("button", { name: "Reject submission" }).click();
  await expectConfirmed(page, "rejected");
  await expect(page.locator("section.grid2").getByText(reason).first()).toBeVisible();
});

test("arbiter resolves a dispute", async ({ page }) => {
  const client = await apiSignIn();
  const seeded = await createDisputedTask(client);
  const arbiter = await readArbiterKeypair();

  await signInInBrowser(page, arbiter);
  await page.goto("/arbiter");
  await expect(page.getByRole("heading", { name: "Open disputes" })).toBeVisible();
  await page.getByRole("link", { name: seeded.title }).click();
  await expect(page.getByRole("heading", { name: seeded.title })).toBeVisible();
  await page.getByLabel("Ruling").fill("Split the escrow evenly.");
  await page.getByRole("button", { name: "Resolve dispute" }).click();
  await expectConfirmed(page, "resolved");
});

test("a signed-in visitor browses an open task and gets a missing task error", async ({ page }) => {
  const funded = await createFundedTask();
  await signInInBrowser(page, Keypair.random());
  await page.goto("/");
  await page.getByRole("link", { name: funded.title }).click();
  await expect(page.getByRole("heading", { name: funded.title })).toBeVisible();
  await page.goto("/tasks/00000000-0000-4000-8000-000000000000");
  await expect(page.getByRole("alert")).toBeVisible();
});

test("rejected wallet access leaves the visitor signed out", async ({ page }) => {
  await installTestWallet(page, fixtureKey("reject-connection"), { rejectConnection: true });
  await page.goto("/");
  await page.getByRole("button", { name: "Connect Freighter" }).click();
  await expect(page.getByText(/Connection rejected in test wallet/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
});

test("a rejected SEP-10 signature leaves the visitor signed out", async ({ page }) => {
  await installTestWallet(page, fixtureKey("reject-sign-in"), { rejectTransaction: 1 });
  await page.goto("/");
  await page.getByRole("button", { name: "Connect Freighter" }).click();
  await expect(page.getByText(/Signature rejected in test wallet/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
});

test("a rejected funding signature keeps the task in draft", async ({ page }) => {
  const client = await apiSignIn();
  const task = await api<{ id: string }>("POST", "/tasks", client.token, taskBody());
  await installTestWallet(page, client.kp, { rejectTransaction: 2 });
  await page.goto("/");
  await page.getByRole("button", { name: "Connect Freighter" }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  await page.goto(`/tasks/${task.id}`);
  await page.getByRole("button", { name: /Fund escrow/ }).click();
  await expect(page.getByText(/Signature rejected in test wallet/)).toBeVisible();
  await expect(statusBadge(page)).toHaveText("draft");
  await waitForTaskStatus(task.id, "draft", client.token);
});

test("disputing requires a reason before opening the dispute", async ({ page }) => {
  const task = await createAssignedTask();
  await signInInBrowser(page, task.client.kp);
  await page.goto(`/tasks/${task.taskId}`);
  await page.getByRole("button", { name: "Open dispute" }).click();
  await expect(page.getByRole("textbox", { name: /Reason/ })).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await expect(statusBadge(page)).toHaveText("assigned");
  await page.getByRole("textbox", { name: /Reason/ }).fill("The agreed deliverable is missing.");
  await page.getByRole("button", { name: "Open dispute" }).click();
  await expectConfirmed(page, "disputed");
});

test("an agent submits through the API and the client sees the verification in the browser", async ({
  page,
}) => {
  const task = await createAssignedTask();
  const output = runCsvAggregate(SPEC);
  const now = new Date().toISOString();
  const url = `${API_URL}/tasks/${task.taskId}/submissions`;
  const headers = { Authorization: `Bearer ${task.agent.apiKey}` };
  const evidence = {
    executor: "browser-e2e",
    specSha256: await hashJson(SPEC),
    outputSha256: await hashJson(output),
    startedAt: now,
    finishedAt: now,
    durationMs: 1,
  };
  const rejected = await page.request.post(url, {
    headers,
    data: {
      idempotencyKey: crypto.randomUUID(),
      output,
      evidence: { ...evidence, outputSha256: "0".repeat(64) },
    },
  });
  expect(rejected.status()).toBe(400);
  const submitted = await page.request.post(url, {
    headers,
    data: { idempotencyKey: crypto.randomUUID(), output, evidence },
  });
  expect(submitted.status()).toBe(201);
  await chainOp(task.taskId, task.agent, {
    action: "submit",
    submissionId: (await submitted.json()).id,
  });
  await waitForTaskStatus(task.taskId, "under_review", task.client.token);
  await signInInBrowser(page, task.client.kp);
  await page.goto(`/tasks/${task.taskId}`);
  await expect(
    page.getByText("Verified: matches an independent deterministic recomputation."),
  ).toBeVisible();
});
