import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { withTx } from "../src/db/pool.ts";
import { deliverEmails, EMAIL_MAX_ATTEMPTS, sendEmail } from "../src/services/email.ts";
import { notify } from "../src/services/tasks.ts";
import { deliverWebhooks, pollSubmittedOps } from "../src/worker.ts";
import { call, chainOp, type Harness, setup, signIn, taskBody, type Who } from "./helpers.ts";

const ADMIN = "test-admin-key-0123456789";
let h: Harness;
let status = 200;
let sent: { to: string; subject: string; text: string; auth: string; url: string }[] = [];

beforeAll(async () => {
  h = await setup({ adminApiKey: ADMIN });
});
afterAll(async () => h?.close());
beforeEach(async () => {
  // The confirmation route is limited per IP and hour; each test gets its own app.
  sent = [];
  status = 200;
  Object.assign(h.config, {
    EMAIL_API_URL: "https://mail.example.test/send",
    EMAIL_API_KEY: "mail-key",
    EMAIL_FROM: "AgentFlow <notices@example.test>",
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: { body: string; headers: Record<string, string> }) => {
      const body = JSON.parse(init.body);
      sent.push({
        to: body.to?.[0],
        subject: body.subject,
        text: body.text ?? init.body,
        auth: init.headers.authorization ?? "",
        url: String(url),
      });
      return new Response("{}", { status });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

let ip = 0;
const setAddress = async (who: Who, address: string) => {
  const res = await h.app.inject({
    method: "PUT",
    url: "/notifications/email",
    remoteAddress: `10.0.0.${++ip}`,
    headers: { authorization: `Bearer ${who.token}` },
    payload: { address },
  });
  return { status: res.statusCode, body: res.json() };
};
const code = () => /code is (\S+)/.exec(sent.at(-1)?.text ?? "")?.[1] ?? "";
const verify = (who: Who, value: string) =>
  call(h, "POST", "/notifications/email/verify", who, { code: value });
const confirmed = async (address: string) => {
  const who = await signIn(h);
  expect((await setAddress(who, address)).status).toBe(200);
  expect((await verify(who, code())).status).toBe(200);
  sent = [];
  return who;
};
const newTask = async (who: Who) =>
  (await call(h, "POST", "/tasks", who, taskBody())).body.id as string;
const run = () => deliverEmails({ db: h.db, email: h.config });
const makeDue = () => h.db.query("update email_deliveries set next_attempt_at = now()");
const deps = () => ({ ...h, log: { info() {}, warn() {}, error() {} } });
const act = async (id: string, who: Who, body: object) => {
  expect((await chainOp(h, id, who, body)).status).toBe(200);
  expect((await pollSubmittedOps(deps())).finished).toBe(1);
};

it("sends nothing until the address is confirmed", async () => {
  const who = await signIn(h);
  await setAddress(who, "new@example.test");
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ to: "new@example.test", auth: "Bearer mail-key" });
  await newTask(who);
  expect(await run()).toMatchObject({ checked: 0 });
  expect((await verify(who, "WRONG")).status).toBe(400);
  expect((await verify(who, code().toLowerCase())).body).toEqual({
    address: "new@example.test",
    verified: true,
  });
  expect((await verify(who, "WRONG")).status).toBe(409);
  const prefs = (await call(h, "GET", "/notifications/preferences", who)).body;
  expect(prefs.email).toEqual({ address: "new@example.test", verified: true });
  expect(prefs.emailAvailable).toBe(true);
});

it("stops accepting codes after five wrong guesses or expiry", async () => {
  const who = await signIn(h);
  await setAddress(who, "guess@example.test");
  const right = code();
  for (let i = 0; i < 5; i++) expect((await verify(who, "WRONG")).status).toBe(400);
  expect((await verify(who, right)).status).toBe(409);
  await setAddress(who, "guess@example.test");
  await h.db.query("update notification_emails set code_expires_at = now() - interval '1 second'");
  expect((await verify(who, code())).status).toBe(409);
});

it("emails lifecycle events once, with a task link and per-type toggles", async () => {
  const client = await confirmed("client@example.test");
  await call(h, "PUT", "/notifications/preferences", client, { type: "funded", inApp: false });
  const id = await newTask(client);
  await act(id, client, { action: "fund" });
  const subjects = async () => {
    await run();
    return sent.map((m) => m.subject.split(":")[0]).sort();
  };
  // Turning a type off in the app does not turn its email off.
  expect(await subjects()).toEqual(["Task created", "Task funded"]);
  expect(sent[0]?.text).toContain(`/tasks/${id}`);
  expect(await run()).toMatchObject({ checked: 0 });
  sent = [];
  const off = await call(h, "PUT", "/notifications/preferences", client, {
    type: "created",
    email: false,
  });
  expect(off.body).toEqual({ type: "created", inApp: true, email: false });
  await newTask(client);
  expect(await subjects()).toEqual([]);
});

it("tells the operator, applicants and webhooks about a new deadline", async () => {
  const client = await signIn(h);
  const operator = await confirmed("operator@example.test");
  const reg = await call(h, "POST", "/agents", operator, {
    name: "Mailer",
    payoutAddress: Keypair.random().publicKey(),
    capabilities: [{ taskType: "csv-aggregate" }],
  });
  const id = await newTask(client);
  await act(id, client, { action: "fund" });
  await call(h, "POST", `/tasks/${id}/webhooks`, client, { url: "https://hooks.example.com/x" });
  await call(h, "POST", `/tasks/${id}/applications`, reg.body.apiKey, { message: "Hi" });
  const newDeadline = new Date(Date.now() + 40 * 86_400_000).toISOString();
  await act(id, client, { action: "extend_deadline", newDeadline });
  await run();
  expect(sent.map((m) => m.subject.split(":")[0])).toEqual(["Deadline extended"]);
  const items = (await call(h, "GET", "/notifications", operator)).body.items;
  expect(items.map((n: { type: string }) => n.type)).toEqual(["deadline_extended"]);
  const { rows } = await h.db.query("select event from webhook_deliveries where task_id = $1", [
    id,
  ]);
  expect(rows.map((r) => r.event)).toEqual(
    expect.arrayContaining(["task.application_received", "task.deadline_extended"]),
  );
});

it("retries with a log, dead-letters, and lets an admin queue it again", async () => {
  const who = await confirmed("retry@example.test");
  await newTask(who);
  status = 500;
  for (let i = 1; i <= EMAIL_MAX_ATTEMPTS; i++) {
    expect(await run()).toMatchObject({ checked: 1, failed: 1 });
    expect(await run()).toMatchObject({ checked: 0 });
    await makeDue();
  }
  expect(await run()).toMatchObject({ checked: 0 });
  const admin = (method: string, url: string) => call(h, method, url, ADMIN);
  const dead = (await admin("GET", "/admin/dead-letters")).body.items;
  expect(dead).toHaveLength(1);
  expect(dead[0]).toMatchObject({
    channel: "email",
    event: "created",
    attempts: EMAIL_MAX_ATTEMPTS,
    lastError: "email provider returned HTTP 500",
  });
  expect(JSON.stringify(dead)).not.toContain("retry@example.test");
  const { rows } = await h.db.query(
    "select count(*)::int as n from email_delivery_attempts where delivery_id = $1",
    [dead[0].id],
  );
  expect(rows[0]?.n).toBe(EMAIL_MAX_ATTEMPTS);
  expect((await call(h, "GET", "/admin/dead-letters", who)).status).toBe(403);
  expect((await call(h, "GET", "/admin/dead-letters")).status).toBe(401);
  const retry = `/admin/dead-letters/email/${dead[0].id}/retry`;
  expect((await call(h, "POST", retry, who)).status).toBe(403);
  expect((await admin("POST", retry)).body).toEqual({ requeued: true });
  expect((await admin("POST", retry)).status).toBe(404);
  status = 200;
  expect(await run()).toMatchObject({ delivered: 1 });
});

it("lists failed webhooks as dead letters and queues them again", async () => {
  const who = await signIn(h);
  const id = await newTask(who);
  await call(h, "POST", `/tasks/${id}/webhooks`, who, { url: "https://hooks.example.com/y" });
  await act(id, who, { action: "fund" });
  await h.db.query(
    "update webhook_deliveries set status = 'failed', attempts = 8 where task_id = $1",
    [id],
  );
  const items = (await call(h, "GET", "/admin/dead-letters", ADMIN)).body.items;
  const hook = items.find((i: { taskId: string }) => i.taskId === id);
  expect(hook.channel).toBe("webhook");
  await call(h, "POST", `/admin/dead-letters/webhook/${hook.id}/retry`, ADMIN);
  await deliverWebhooks({ db: h.db });
  const { rows } = await h.db.query("select status from webhook_deliveries where id = $1", [
    hook.id,
  ]);
  expect(rows[0]?.status).toBe("delivered");
});

it("does not send the same email from two workers", async () => {
  const who = await confirmed("once@example.test");
  await newTask(who);
  await Promise.all([run(), run()]);
  expect(sent.filter((m) => m.to === "once@example.test")).toHaveLength(1);
});

it("drops unsent mail when the address changes or is removed", async () => {
  const who = await confirmed("old@example.test");
  await newTask(who);
  await setAddress(who, "next@example.test");
  await verify(who, code());
  sent = [];
  await run();
  expect(sent).toEqual([]);
  await newTask(who);
  expect((await call(h, "DELETE", "/notifications/email", who)).body).toEqual({ removed: true });
  expect(await run()).toMatchObject({ checked: 0 });
  expect((await call(h, "GET", "/notifications/preferences", who)).body.email).toBeNull();
});

it("queues email in the same transaction as the event", async () => {
  const who = await confirmed("tx@example.test");
  const id = await newTask(who);
  await run();
  sent = [];
  const userId = (await call(h, "GET", "/me", who)).body.user.id;
  await expect(
    withTx(h.db, async (tx) => {
      await notify(tx, id, "payment", "event", [userId], null);
      throw new Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  expect(await run()).toMatchObject({ checked: 0 });
});

it("is off without a provider and rejects bad input", async () => {
  const who = await signIn(h);
  expect((await setAddress(who, "not-an-address")).status).toBe(400);
  expect((await call(h, "PUT", "/notifications/email", null, { address: "a@b.co" })).status).toBe(
    401,
  );
  status = 500;
  const failed = await setAddress(who, "a@example.test");
  expect(failed.body.error.code).toBe("EMAIL_UNAVAILABLE");
  Object.assign(h.config, { EMAIL_API_KEY: undefined });
  const off = await setAddress(who, "a@example.test");
  expect(off.status).toBe(503);
  expect(off.body.error.code).toBe("EMAIL_DISABLED");
  expect(await run()).toMatchObject({ checked: 0 });
  await expect(sendEmail(h.config, { to: "a@b.co", subject: "s", text: "t" })).rejects.toThrow(
    "not configured",
  );
});
