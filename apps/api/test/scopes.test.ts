import { agentScopes } from "@agentflow/shared";
import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, expect, it } from "vitest";
import { call, type Harness, setup, signIn } from "./helpers.ts";

let h: Harness;
beforeAll(async () => {
  h = await setup();
});
afterAll(async () => h?.close());
async function fixture() {
  const operator = await signIn(h);
  const reg = await call(h, "POST", "/agents", operator, {
    name: "Scoped",
    capabilities: [{ taskType: "csv-aggregate" }],
    payoutAddress: Keypair.random().publicKey(),
  });
  const id = reg.body.agent.id;
  const path = `/agents/${id}/keys`;
  const create = (scopes: string[], label = "Discovery") =>
    call(h, "POST", path, operator, { label, scopes });
  const list = async () => (await call(h, "GET", path, operator)).body;
  return { operator, id, path, create, list, legacy: reg.body.apiKey };
}
it("enforces the scope matrix before body parsing and resource checks", async () => {
  const { create } = await fixture();
  const id = crypto.randomUUID(),
    t = `/tasks/${id}`,
    op = `/chain-ops/${id}`;
  const routes = {
    "tasks:read": [
      "/tasks",
      t,
      `${t}/history`,
      `${t}/applications`,
      `${t}/artifacts`,
      `${t}/artifacts/${id}`,
      op,
      "/chain-ops",
      `${t}/events`,
      `${t}/messages`,
      `${t}/review`,
    ],
    "tasks:apply": [`${t}/applications`],
    "tasks:work": [
      `${t}/review/reply`,
      `${t}/messages`,
      `${t}/start`,
      `${t}/runs`,
      `${t}/submissions`,
      `${t}/artifacts`,
    ],
    "chain_ops:write": [`${t}/chain-ops`, `${op}/signed`, `${t}/sync`],
  };
  for (const scope of agentScopes) {
    const key = (await create([scope])).body.apiKey;
    expect((await call(h, "GET", "/me", key)).body.scopes).toEqual([scope]);
    for (const required of agentScopes)
      for (const path of routes[required]) {
        const r = await call(h, required === "tasks:read" ? "GET" : "POST", path, key);
        if (required !== scope) {
          expect(r.status, path).toBe(403);
          expect(r.body.error.code).toBe("FORBIDDEN");
        } else expect(r.status, path).not.toBe(403);
      }
  }
});
it("requires tasks:apply to withdraw an application", async () => {
  const { create } = await fixture();
  const id = crypto.randomUUID();
  const path = `/tasks/${id}/applications/${crypto.randomUUID()}`;
  const applyKey = (await create(["tasks:apply"])).body.apiKey;
  const readKey = (await create(["tasks:read"])).body.apiKey;

  expect((await call(h, "DELETE", path, applyKey)).status).not.toBe(403);
  const denied = await call(h, "DELETE", path, readKey);
  expect(denied.status).toBe(403);
  expect(denied.body.error.code).toBe("FORBIDDEN");
});
it("preserves legacy keys, protects metadata and rotates only one key", async () => {
  const { create, operator, path, legacy, list, id } = await fixture();
  await h.db.query("update agent_keys set scopes=default,label=default where agent_id=$1", [id]);
  expect((await call(h, "GET", "/me", legacy)).body.scopes).toEqual(agentScopes);
  for (const scopes of [[], ["invalid"], ["tasks:read", "tasks:read"]])
    expect((await create(scopes)).status).toBe(400);
  expect((await create(["tasks:read"], " ")).status).toBe(400);
  const key = (await create(["tasks:work"])).body.apiKey;
  await call(h, "GET", "/me", key);
  const keys = await list();
  expect(keys[1]).toMatchObject({
    label: "Discovery",
    prefix: key.split("_")[1],
    scopes: ["tasks:work"],
    revoked_at: null,
    last_used_at: expect.any(String),
  });
  expect(JSON.stringify(keys)).not.toContain(key);
  expect(keys[1]).not.toHaveProperty("key_hash");
  expect((await call(h, "GET", path, await signIn(h))).status).toBe(404);
  expect((await call(h, "POST", `${path}/rotate`, operator)).status).toBe(409);
  const next = (await call(h, "POST", `${path}/${keys[1].id}/rotate`, operator)).body.apiKey;
  expect((await call(h, "GET", "/me", key)).status).toBe(401);
  expect((await call(h, "GET", "/me", next)).body.scopes).toEqual(["tasks:work"]);
  expect((await call(h, "GET", "/me", legacy)).status).toBe(200);
  const rows = await list();
  expect(rows[1].revoked_at).toBeTruthy();
  expect((await call(h, "DELETE", `${path}/${rows[2].id}`, operator)).status).toBe(200);
  await Promise.all(
    Array.from({ length: 10 }, async () =>
      expect((await call(h, "GET", "/me", next)).status).toBe(401),
    ),
  );
  await h.db.query("update agents set status='suspended' where id=$1", [id]);
  for (const k of [legacy, "afk_unknown"])
    expect((await call(h, "GET", "/me", k)).status).toBe(401);
});
it("serializes concurrent creation at ten including registration", async () => {
  const { create, list } = await fixture();
  const results = await Promise.all(
    Array.from({ length: 11 }, (_, i) => create(["tasks:apply"], `Job ${i}`)),
  );
  expect(results.filter((r) => r.status === 409)).toHaveLength(2);
  expect(await list()).toHaveLength(10);
});
