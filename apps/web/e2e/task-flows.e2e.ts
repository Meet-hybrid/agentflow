import { expect, type Page, test } from "@playwright/test";
import { Keypair } from "@stellar/stellar-sdk";
import {
  api,
  apiSignIn,
  createDisputedTask,
  createFundedTask,
  createUnderReviewTask,
  readArbiterKeypair,
  registerAgent,
} from "./support/api.ts";
import { signInInBrowser } from "./support/wallet.ts";

const statusBadge = (page: Page) => page.locator(".task-head .badge");
const progress = (page: Page) =>
  page.locator("section.actions .alert[role='status'][aria-live='polite']");

async function expectConfirmed(page: Page, status: string): Promise<void> {
  await expect(progress(page)).toContainText("Waiting for network confirmation…");
  await expect(statusBadge(page)).toHaveText(status);
  await expect(progress(page)).toContainText("Confirmed on Stellar.");
}

test("client creates and funds a task", async ({ page }) => {
  const client = Keypair.random();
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
  await expect(page.getByRole("button", { name: "Assign" })).toBeVisible();
  await page.getByRole("button", { name: "Assign" }).click();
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

test("rejected wallet transaction leaves task in draft and surfaces error", async ({ page }) => {
  const client = Keypair.random();
  await signInInBrowser(page, client, { rejectTransactions: true });

  await page.goto("/tasks/new");
  await page.getByRole("button", { name: "Create draft", exact: true }).click();
  await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]+$/);
  await expect(statusBadge(page)).toHaveText("draft");

  await page.getByRole("button", { name: /Fund escrow/ }).click();
  await expect(page.locator("[role='alert']")).toContainText("User rejected transaction");
  await expect(statusBadge(page)).toHaveText("draft");
});

test("client raises a dispute in the browser", async ({ page }) => {
  const client = await apiSignIn();
  const seeded = await createUnderReviewTask(client);

  await signInInBrowser(page, client.kp);
  await page.goto(`/tasks/${seeded.taskId}`);
  await page.getByRole("button", { name: /Raise dispute/ }).click();
  await expectConfirmed(page, "disputed");
});
