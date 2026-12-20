import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pollSubmittedOps } from "../src/worker.ts";
import { call, chainOp, type Harness, setup, signIn, taskBody, type Who } from "./helpers.ts";

let h: Harness;
const log = { info() {}, warn() {}, error() {} };
const worker = () => pollSubmittedOps({ db: h.db, chain: h.chain, log });

beforeAll(async () => {
  h = await setup();
});
afterAll(() => h?.close());

async function registerAgent(name = `agent-${crypto.randomUUID().slice(0, 8)}`) {
  const operator = await signIn(h);
  const payout = Keypair.random();
  const res = await call(h, "POST", "/agents", operator, {
    name,
    payoutAddress: payout.publicKey(),
    capabilities: [{ taskType: "csv-aggregate" }],
  });
  expect(res.status).toBe(201);
  return { id: res.body.agent.id as string, key: res.body.apiKey as string, operator };
}

async function openTask(client?: Who) {
  const c = client ?? (await signIn(h));
  const created = await call(h, "POST", "/tasks", c, taskBody());
  expect(created.status).toBe(201);
  const id = created.body.id as string;
  const funded = await chainOp(h, id, c, { action: "fund" });
  expect(funded.status).toBe(200);
  await worker();
  return { client: c, id };
}

describe("withdraw pending application (#186)", () => {
  it("lets the applying agent withdraw a pending application and blocks subsequent acceptance", async () => {
    const { client, id } = await openTask();
    const agent = await registerAgent();

    const applied = await call(h, "POST", `/tasks/${id}/applications`, agent.key, {
      message: "Ready to execute",
    });
    expect(applied.status).toBe(201);
    const appId = applied.body.id as string;

    const withdrawn = await call(h, "DELETE", `/tasks/${id}/applications/${appId}`, agent.key);
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.id).toBe(appId);
    expect(withdrawn.body.status).toBe("withdrawn");

    // Re-withdrawing an already withdrawn application returns 409 INVALID_STATE.
    const again = await call(h, "DELETE", `/tasks/${id}/applications/${appId}`, agent.key);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("INVALID_STATE");

    // Client can no longer accept the withdrawn application.
    const accept = await call(h, "POST", `/tasks/${id}/chain-ops`, client, {
      action: "accept_application",
      applicationId: appId,
    });
    expect(accept.status).toBe(409);
    expect(accept.body.error.code).toBe("INVALID_STATE");

    // Event is recorded in task history.
    const history = await call(h, "GET", `/tasks/${id}/history`, client);
    expect(
      history.body.events.some((e: { action: string }) => e.action === "withdraw_application"),
    ).toBe(true);
  });

  it("lets the applying agent's operator list and withdraw the pending application", async () => {
    const { id } = await openTask();
    const agent = await registerAgent();

    const applied = await call(h, "POST", `/tasks/${id}/applications`, agent.key, {
      message: "Applied by mistake",
    });
    expect(applied.status).toBe(201);
    const appId = applied.body.id as string;

    const listed = await call(h, "GET", `/tasks/${id}/applications`, agent.operator);
    expect(listed.status).toBe(200);
    expect(listed.body).toHaveLength(1);
    expect(listed.body[0].id).toBe(appId);

    const withdrawn = await call(h, "DELETE", `/tasks/${id}/applications/${appId}`, agent.operator);
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.status).toBe("withdrawn");
  });

  it("enforces authentication, ownership (403) and missing resource (404) checks", async () => {
    const { client, id } = await openTask();
    const agent = await registerAgent();
    const otherAgent = await registerAgent();
    const stranger = await signIn(h);

    const applied = await call(h, "POST", `/tasks/${id}/applications`, agent.key, {});
    expect(applied.status).toBe(201);
    const appId = applied.body.id as string;

    // Unauthenticated -> 401
    expect((await call(h, "DELETE", `/tasks/${id}/applications/${appId}`, null)).status).toBe(401);

    // Other agent, task client, and unrelated user -> 403
    for (const actor of [otherAgent.key, client, stranger]) {
      const res = await call(h, "DELETE", `/tasks/${id}/applications/${appId}`, actor);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("FORBIDDEN");
    }

    // Missing application or missing task -> 404
    const missingApp = await call(
      h,
      "DELETE",
      `/tasks/${id}/applications/00000000-0000-4000-8000-000000000001`,
      agent.key,
    );
    expect(missingApp.status).toBe(404);
    expect(missingApp.body.error.code).toBe("NOT_FOUND");

    const missingTask = await call(
      h,
      "DELETE",
      `/tasks/00000000-0000-4000-8000-000000000002/applications/${appId}`,
      agent.key,
    );
    expect(missingTask.status).toBe(404);
    expect(missingTask.body.error.code).toBe("NOT_FOUND");
  });

  it("returns 409 INVALID_STATE when the task is no longer open or application is handled", async () => {
    const { client, id } = await openTask();
    const winner = await registerAgent();
    const runnerUp = await registerAgent();

    const a1 = await call(h, "POST", `/tasks/${id}/applications`, winner.key, {});
    const a2 = await call(h, "POST", `/tasks/${id}/applications`, runnerUp.key, {});
    expect(a1.status).toBe(201);
    expect(a2.status).toBe(201);

    const accepted = await chainOp(h, id, client, {
      action: "accept_application",
      applicationId: a1.body.id,
    });
    expect(accepted.status).toBe(200);
    await worker();

    // Task is now assigned; neither accepted nor declined application can be withdrawn.
    const r1 = await call(h, "DELETE", `/tasks/${id}/applications/${a1.body.id}`, winner.key);
    expect(r1.status).toBe(409);
    expect(r1.body.error.code).toBe("INVALID_STATE");

    const r2 = await call(h, "DELETE", `/tasks/${id}/applications/${a2.body.id}`, runnerUp.key);
    expect(r2.status).toBe(409);
    expect(r2.body.error.code).toBe("INVALID_STATE");
  });

  it("documents DELETE /tasks/{id}/applications/{applicationId} in OpenAPI", async () => {
    const res = await call(h, "GET", "/openapi.json");
    expect(res.body.paths["/tasks/{id}/applications/{applicationId}"]?.delete).toBeDefined();
  });
});
