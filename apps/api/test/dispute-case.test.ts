import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pollSubmittedOps } from "../src/worker.ts";
import {
  buildSubmission,
  call,
  chainOp,
  type Harness,
  setup,
  signIn,
  taskBody,
  type Who,
} from "./helpers.ts";

let h: Harness;
const log = { info: () => {}, warn: () => {}, error: () => {} };
const worker = () => pollSubmittedOps({ db: h.db, chain: h.chain, log });

beforeAll(async () => {
  h = await setup();
});
afterAll(() => h.close());

async function createDisputedTask() {
  const client = await signIn(h);
  const operator = await signIn(h);
  const stranger = await signIn(h);
  const payeeKp = Keypair.random();

  const agentRes = await call(h, "POST", "/agents", operator, {
    name: `agent-${crypto.randomUUID().slice(0, 8)}`,
    payoutAddress: payeeKp.publicKey(),
    capabilities: [{ taskType: "csv-aggregate", maxRows: 100 }],
  });
  expect(agentRes.status).toBe(201);
  const agentKey = agentRes.body.apiKey as string;

  const tRes = await call(h, "POST", "/tasks", client, taskBody());
  expect(tRes.status).toBe(201);
  const taskId = tRes.body.id as string;

  // Fund task
  const fund = await chainOp(h, taskId, client, { action: "fund" });
  expect(fund.status).toBe(200);
  await worker();

  // Assign agent
  const app = await call(h, "POST", `/tasks/${taskId}/applications`, agentKey, {
    message: "Ready",
  });
  expect(app.status).toBe(201);
  const assign = await chainOp(h, taskId, client, {
    action: "accept_application",
    applicationId: app.body.id,
  });
  expect(assign.status).toBe(200);
  await worker();

  // Start + submit
  const start = await call(h, "POST", `/tasks/${taskId}/start`, agentKey, {});
  expect(start.status).toBe(200);
  const sub = await buildSubmission(tRes.body.spec);
  const submitRes = await call(h, "POST", `/tasks/${taskId}/submissions`, agentKey, sub);
  expect(submitRes.status).toBe(201);
  const chainSub = await chainOp(
    h,
    taskId,
    { token: agentKey, kp: payeeKp },
    { action: "submit", submissionId: submitRes.body.id },
  );
  expect(chainSub.status).toBe(200);
  await worker();

  return { client, operator, stranger, payeeKp, agentKey, taskId };
}

async function disputeTask(taskId: string, who: Who) {
  const res = await chainOp(h, taskId, who, {
    action: "dispute",
    reason: "Output does not match acceptance criteria",
  });
  expect(res.status).toBe(200);
  await worker();
}

describe("dispute evidence cases (#135)", () => {
  it("rejects anonymous requests with 401 and strangers with 404, and enforces disputed state", async () => {
    const { client, stranger, agentKey, taskId } = await createDisputedTask();

    // Anonymous -> 401
    expect((await call(h, "GET", `/tasks/${taskId}/dispute-case`)).status).toBe(401);
    expect(
      (await call(h, "PUT", `/tasks/${taskId}/dispute-case`, null, { statement: "hi", links: [] }))
        .status,
    ).toBe(401);

    // Before dispute -> 404 on GET, 409 INVALID_STATE on PUT
    expect((await call(h, "GET", `/tasks/${taskId}/dispute-case`, client)).status).toBe(404);
    const prePut = await call(h, "PUT", `/tasks/${taskId}/dispute-case`, client, {
      statement: "Too early",
      links: [],
    });
    expect(prePut.status).toBe(409);
    expect(prePut.body.error.code).toBe("INVALID_STATE");

    // Open dispute
    await disputeTask(taskId, client);

    // Stranger -> 404 on both GET and PUT
    expect((await call(h, "GET", `/tasks/${taskId}/dispute-case`, stranger)).status).toBe(404);
    expect(
      (
        await call(h, "PUT", `/tasks/${taskId}/dispute-case`, stranger, {
          statement: "Nosy",
          links: [],
        })
      ).status,
    ).toBe(404);

    // Unrelated agent -> 404
    const otherOp = await signIn(h);
    const otherAgent = await call(h, "POST", "/agents", otherOp, {
      name: `other-${crypto.randomUUID().slice(0, 8)}`,
      payoutAddress: Keypair.random().publicKey(),
      capabilities: [{ taskType: "csv-aggregate", maxRows: 100 }],
    });
    expect(
      (await call(h, "GET", `/tasks/${taskId}/dispute-case`, otherAgent.body.apiKey)).status,
    ).toBe(404);

    // Assigned agent can read
    const agentGet = await call(h, "GET", `/tasks/${taskId}/dispute-case`, agentKey);
    expect(agentGet.status).toBe(200);
    expect(agentGet.body.myParty).toBe("payee");
    expect(agentGet.body.canEdit).toBe(true);
    expect(agentGet.body.locked).toBe(false);
    expect(agentGet.body.onchainEvidenceDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("validates statement length, link count, https-only and non-private URLs", async () => {
    const { client, taskId } = await createDisputedTask();
    await disputeTask(taskId, client);

    // Empty statement
    expect(
      (
        await call(h, "PUT", `/tasks/${taskId}/dispute-case`, client, {
          statement: "   ",
          links: [],
        })
      ).status,
    ).toBe(400);

    // Over 5000 chars
    expect(
      (
        await call(h, "PUT", `/tasks/${taskId}/dispute-case`, client, {
          statement: "a".repeat(5001),
          links: [],
        })
      ).status,
    ).toBe(400);

    // Over 5 links
    const sixLinks = Array.from({ length: 6 }, (_, i) => ({
      url: `https://example.com/e/${i}`,
      label: `Link ${i}`,
    }));
    expect(
      (
        await call(h, "PUT", `/tasks/${taskId}/dispute-case`, client, {
          statement: "Valid statement",
          links: sixLinks,
        })
      ).status,
    ).toBe(400);

    // Bad URLs
    const badUrls = [
      "http://example.com/insecure",
      "javascript:alert(1)",
      "https://localhost/secret",
      "https://127.0.0.1/secret",
      "https://10.0.0.1/internal",
      "https://192.168.1.5/lan",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/loopback",
      "https://user:pass@example.com/auth",
      "https://intranet/single-label",
    ];
    for (const url of badUrls) {
      const res = await call(h, "PUT", `/tasks/${taskId}/dispute-case`, client, {
        statement: "Valid statement",
        links: [{ url, label: "Bad" }],
      });
      expect(res.status, `expected 400 for ${url}`).toBe(400);
    }
  });

  it("allows submitting, editing, arbiter reading, records privacy-safe history, and locks on resolution", async () => {
    const { client, operator, agentKey, taskId } = await createDisputedTask();
    await disputeTask(taskId, client);
    const arbiter = await signIn(h, h.arbiter);

    // Arbiter cannot submit party evidence (403)
    const arbiterPut = await call(h, "PUT", `/tasks/${taskId}/dispute-case`, arbiter, {
      statement: "Arbiter note",
      links: [],
    });
    expect(arbiterPut.status).toBe(403);

    const secretClientText = "UNIQUE_CLIENT_STATEMENT_TEXT_DO_NOT_COPY";
    const digest = "ab".repeat(32);

    // Client submits
    const c1 = await call(h, "PUT", `/tasks/${taskId}/dispute-case`, client, {
      statement: secretClientText,
      links: [{ url: "https://example.com/proof.txt", label: "Proof", sha256: digest }],
    });
    expect(c1.status).toBe(200);
    expect(c1.body.client.statement).toBe(secretClientText);
    expect(c1.body.client.links).toHaveLength(1);

    // Payee submits via agent key, then edits via operator wallet
    const p1 = await call(h, "PUT", `/tasks/${taskId}/dispute-case`, agentKey, {
      statement: "Initial payee statement",
      links: [],
    });
    expect(p1.status).toBe(200);
    expect(p1.body.payee.statement).toBe("Initial payee statement");

    const p2 = await call(h, "PUT", `/tasks/${taskId}/dispute-case`, operator, {
      statement: "Updated payee statement",
      links: [{ url: "https://example.org/log.json", label: "Run log" }],
    });
    expect(p2.status).toBe(200);
    expect(p2.body.payee.statement).toBe("Updated payee statement");
    expect(p2.body.payee.links).toHaveLength(1);

    // Arbiter reads both /tasks/:id/dispute-case and /arbiter/disputes
    const arbCase = await call(h, "GET", `/tasks/${taskId}/dispute-case`, arbiter);
    expect(arbCase.status).toBe(200);
    expect(arbCase.body.myParty).toBeNull();
    expect(arbCase.body.canEdit).toBe(false);
    expect(arbCase.body.client.statement).toBe(secretClientText);
    expect(arbCase.body.payee.statement).toBe("Updated payee statement");

    const arbList = await call(h, "GET", "/arbiter/disputes", arbiter);
    expect(arbList.status).toBe(200);
    const listed = (arbList.body as unknown as Array<Record<string, unknown>>).find(
      (d) => d.task_id === taskId,
    );
    expect(listed).toBeDefined();
    expect((listed as { case: { client: { statement: string } } }).case.client.statement).toBe(
      secretClientText,
    );

    // Task history records evidence events without copying statement text
    const hist = await call(h, "GET", `/tasks/${taskId}/history`, client);
    expect(hist.status).toBe(200);
    const evidenceEvents = (hist.body.events as Array<{ action: string; detail: unknown }>).filter(
      (e) => e.action === "dispute_evidence_submitted" || e.action === "dispute_evidence_updated",
    );
    expect(evidenceEvents.length).toBe(3);
    expect(JSON.stringify(evidenceEvents)).not.toContain(secretClientText);
    expect(JSON.stringify(evidenceEvents)).not.toContain("Updated payee statement");

    // Resolve dispute
    const resolve = await chainOp(h, taskId, arbiter, {
      action: "resolve",
      payeeBps: 5000,
      reason: "Split evenly",
    });
    expect(resolve.status).toBe(200);
    await worker();

    // Writes rejected with 409 DISPUTE_LOCKED
    const lockedClient = await call(h, "PUT", `/tasks/${taskId}/dispute-case`, client, {
      statement: "Late edit",
      links: [],
    });
    expect(lockedClient.status).toBe(409);
    expect(lockedClient.body.error.code).toBe("DISPUTE_LOCKED");

    const lockedPayee = await call(h, "PUT", `/tasks/${taskId}/dispute-case`, agentKey, {
      statement: "Late edit",
      links: [],
    });
    expect(lockedPayee.status).toBe(409);
    expect(lockedPayee.body.error.code).toBe("DISPUTE_LOCKED");

    // Read-only case view remains accessible
    const afterResolve = await call(h, "GET", `/tasks/${taskId}/dispute-case`, client);
    expect(afterResolve.status).toBe(200);
    expect(afterResolve.body.locked).toBe(true);
    expect(afterResolve.body.canEdit).toBe(false);
  });
});
