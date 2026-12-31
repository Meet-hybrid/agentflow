import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAuditInsertFailureCount } from "../src/services/audit.ts";
import { call, type Harness, setup, signIn, taskBody } from "./helpers.ts";

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const ADMIN_KEY = "test-admin-secret-key-12345";

describe("redacted audit log (#144)", () => {
  it("logs write routes, redacts secrets, excludes GETs, and enforces admin auth & filters", async () => {
    h = await setup({ adminApiKey: ADMIN_KEY });
    const user = await signIn(h);

    // Read requests are not logged.
    await call(h, "GET", "/tasks");
    const afterGet = await h.app.inject({
      method: "GET",
      url: "/admin/audit-logs",
      headers: { "x-admin-key": ADMIN_KEY },
    });
    expect(afterGet.statusCode).toBe(200);
    // Only the POST /auth/challenge and POST /auth/token from signIn should be present.
    const authLogs = afterGet.json().items;
    expect(authLogs.every((r: { method: string }) => r.method !== "GET")).toBe(true);
    expect(authLogs.some((r: { routePattern: string }) => r.routePattern === "/auth/token")).toBe(
      true,
    );

    // Register agent + create key + create task + failed validation write with secret-looking values.
    const payout = Keypair.random();
    const reg = await call(h, "POST", "/agents", user.token, {
      name: "secret-agent-afk_leak123",
      description: "Bearer afs_secret_token_value",
      payoutAddress: payout.publicKey(),
      capabilities: [{ taskType: "csv-aggregate", maxRows: 100 }],
    });
    expect(reg.status).toBe(201);
    const agentId = reg.body.agent.id as string;

    await call(h, "POST", `/agents/${agentId}/keys`, user.token, {
      label: "afk_super_secret_label",
      scopes: ["tasks:read"],
    });

    const created = await call(
      h,
      "POST",
      "/tasks",
      user.token,
      taskBody({ title: "Task with SecretToken=XYZ_SECRET_999" }),
    );
    expect(created.status).toBe(201);

    // Failed validation request must not leak input values.
    const badReq = await call(h, "POST", "/tasks", user.token, {
      title: "LEAKED_INPUT_SECRET_VALUE_123",
    });
    expect(badReq.status).toBe(400);

    // Admin auth checks: missing -> 401, wrong -> 401, non-admin user -> 403.
    expect((await call(h, "GET", "/admin/audit-logs")).status).toBe(401);
    expect(
      (
        await h.app.inject({
          method: "GET",
          url: "/admin/audit-logs",
          headers: { "x-admin-key": "wrong-key" },
        })
      ).statusCode,
    ).toBe(401);
    expect((await call(h, "GET", "/admin/audit-logs", user.token)).status).toBe(403);

    // Query with filters and cursor paging.
    const allRes = await h.app.inject({
      method: "GET",
      url: "/admin/audit-logs?limit=3",
      headers: { "x-admin-key": ADMIN_KEY },
    });
    expect(allRes.statusCode).toBe(200);
    const page1 = allRes.json();
    expect(page1.items).toHaveLength(3);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = await h.app.inject({
      method: "GET",
      url: `/admin/audit-logs?limit=10&cursor=${page1.nextCursor}`,
      headers: { "x-admin-key": ADMIN_KEY },
    });
    expect(page2.statusCode).toBe(200);
    expect(page2.json().items.length).toBeGreaterThan(0);

    // Failed writes are audited after the response is sent, so wait for the 400's
    // row before reading the table.
    await vi.waitFor(async () => {
      const { rows } = await h.db.query("select 1 from audit_logs where outcome_status = 400");
      expect(rows).toHaveLength(1);
    });

    // Verify no secret-looking strings or input values appear in any stored audit row.
    const { rows: stored } = await h.db.query("select * from audit_logs");
    const serialized = JSON.stringify(stored);
    expect(serialized).not.toContain("afs_secret_token_value");
    expect(serialized).not.toContain("afk_super_secret_label");
    expect(serialized).not.toContain("XYZ_SECRET_999");
    expect(serialized).not.toContain("LEAKED_INPUT_SECRET_VALUE_123");
    expect(serialized).not.toContain(user.token);
    expect(serialized).not.toContain(reg.body.apiKey);

    // Filter by outcome=failure catches the 400 validation failure with errorCode.
    const failedRes = await h.app.inject({
      method: "GET",
      url: "/admin/audit-logs?outcome=failure&resourceType=task",
      headers: { "x-admin-key": ADMIN_KEY },
    });
    expect(failedRes.statusCode).toBe(200);
    expect(failedRes.json().items[0].outcomeStatus).toBe(400);
    expect(failedRes.json().items[0].errorCode).toBe("BAD_REQUEST");
  });

  it("does not break the main request if audit insert fails", async () => {
    h = await setup({ adminApiKey: ADMIN_KEY });
    const user = await signIn(h);
    const beforeFailures = getAuditInsertFailureCount();

    // Temporarily break audit_logs insert via a trigger.
    await h.db.query(`
      create or replace function fail_audit_insert() returns trigger as $$
      begin
        raise exception 'simulated audit failure';
      end;
      $$ language plpgsql;
      create trigger audit_fail_trg before insert on audit_logs
      for each row execute function fail_audit_insert();
    `);

    const created = await call(h, "POST", "/tasks", user.token, taskBody());
    expect(created.status).toBe(201);
    expect(getAuditInsertFailureCount()).toBeGreaterThan(beforeFailures);
  });
});
