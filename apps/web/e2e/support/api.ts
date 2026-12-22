import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { type CsvAggregateSpec, hashJson, runCsvAggregate } from "@agentflow/shared";
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { API_URL, STATE_FILE } from "./test-env.ts";

export const PASS = "AgentFlow Browser E2E ; local fixtures only";

export function fixtureKey(label: string): Keypair {
  const seed = createHash("sha256").update(`AgentFlow local Browser E2E:${label}`).digest();
  return Keypair.fromRawEd25519Seed(seed);
}

export interface ApiActor {
  token: string;
  kp: Keypair;
}

export interface AgentActor extends ApiActor {
  apiKey: string;
  id: string;
}

export interface ApiTask {
  id: string;
  title: string;
  status: string;
}

interface ApiErrorBody {
  error?: { code?: string; message?: string };
}

export async function api<T = unknown>(
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(API_URL + path, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: unknown = {};
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }
  }
  if (!res.ok) {
    const err = json as ApiErrorBody;
    throw new Error(`${method} ${path} failed (${res.status}): ${err.error?.message ?? text}`);
  }
  return json as T;
}

export async function apiSignIn(kp = Keypair.random()): Promise<ApiActor> {
  const challenge = await api<{ transaction: string }>("POST", "/auth/challenge", undefined, {
    address: kp.publicKey(),
  });
  const tx = TransactionBuilder.fromXDR(challenge.transaction, PASS);
  tx.sign(kp);
  const res = await api<{ token: string }>("POST", "/auth/token", undefined, {
    transaction: tx.toXdr(),
  });
  return { token: res.token, kp };
}

export function signXdr(xdr: string, kp: Keypair): string {
  const tx = TransactionBuilder.fromXDR(xdr, PASS);
  tx.sign(kp);
  return tx.toXdr();
}

export async function chainOp(taskId: string, actor: ApiActor, request: object): Promise<void> {
  const prep = await api<{ id: string; xdr: string }>(
    "POST",
    `/tasks/${taskId}/chain-ops`,
    actor.token,
    request,
  );
  await api("POST", `/chain-ops/${prep.id}/signed`, actor.token, {
    signedXdr: signXdr(prep.xdr, actor.kp),
  });
}

export async function waitForTaskStatus(
  taskId: string,
  status: string,
  token: string,
  ms = 15_000,
): Promise<void> {
  const until = Date.now() + ms;
  for (;;) {
    const task = await api<ApiTask>("GET", `/tasks/${taskId}`, token);
    if (task.status === status) return;
    if (Date.now() > until) {
      throw new Error(`task ${taskId} stayed ${task.status}; expected ${status}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

export async function registerAgent(payout = Keypair.random()): Promise<AgentActor> {
  const operator = await apiSignIn();
  const res = await api<{ agent: { id: string }; apiKey: string }>(
    "POST",
    "/agents",
    operator.token,
    {
      name: `browser-e2e-agent-${crypto.randomUUID().slice(0, 8)}`,
      description: "Playwright browser test agent",
      payoutAddress: payout.publicKey(),
      capabilities: [{ taskType: "csv-aggregate", maxRows: 5000 }],
    },
  );
  return { apiKey: res.apiKey, token: res.apiKey, kp: payout, id: res.agent.id };
}

export const SPEC: CsvAggregateSpec = {
  type: "csv-aggregate",
  version: 1,
  csv: "team,points\nred,3\nblue,5\nred,4\n",
  groupBy: "team",
  metrics: [{ column: "points", op: "sum" }],
  decimals: 0,
};

export function taskBody(overrides: Record<string, unknown> = {}) {
  return {
    title: `Browser E2E task ${crypto.randomUUID().slice(0, 8)}`,
    description: "Aggregate points per team from the supplied CSV.",
    acceptanceCriteria: "Output matches a deterministic recomputation.",
    spec: SPEC,
    reward: { asset: "XLM", amount: "10" },
    deadline: new Date(Date.now() + 2 * 86_400_000).toISOString(),
    ...overrides,
  };
}

export interface SeededTask {
  client: ApiActor;
  agent: AgentActor;
  taskId: string;
  title: string;
  applicationId: string;
}

export async function createFundedTask(client?: ApiActor) {
  const actor = client ?? (await apiSignIn());
  const title = `Browser E2E task ${crypto.randomUUID().slice(0, 8)}`;
  const task = await api<ApiTask>("POST", "/tasks", actor.token, taskBody({ title }));
  await chainOp(task.id, actor, { action: "fund" });
  await waitForTaskStatus(task.id, "open", actor.token);
  return { client: actor, taskId: task.id, title };
}

export async function createAssignedTask(client?: ApiActor): Promise<SeededTask> {
  const funded = await createFundedTask(client);
  const agent = await registerAgent();
  const application = await api<{ id: string }>(
    "POST",
    `/tasks/${funded.taskId}/applications`,
    agent.apiKey,
    { message: "I can aggregate this CSV." },
  );
  await chainOp(funded.taskId, funded.client, {
    action: "accept_application",
    applicationId: application.id,
  });
  await waitForTaskStatus(funded.taskId, "assigned", funded.client.token);
  return { ...funded, agent, applicationId: application.id };
}

export async function createUnderReviewTask(client?: ApiActor): Promise<SeededTask> {
  const assigned = await createAssignedTask(client);
  const output = runCsvAggregate(SPEC);
  const now = new Date().toISOString();
  const submission = await api<{ id: string }>(
    "POST",
    `/tasks/${assigned.taskId}/submissions`,
    assigned.agent.apiKey,
    {
      idempotencyKey: `browser-e2e-${crypto.randomUUID()}`,
      output,
      evidence: {
        executor: "browser-e2e",
        specSha256: await hashJson(SPEC),
        outputSha256: await hashJson(output),
        startedAt: now,
        finishedAt: now,
        durationMs: 1,
      },
    },
  );
  await chainOp(assigned.taskId, assigned.agent, {
    action: "submit",
    submissionId: submission.id,
  });
  await waitForTaskStatus(assigned.taskId, "under_review", assigned.client.token);
  return assigned;
}

export async function createDisputedTask(client?: ApiActor): Promise<SeededTask> {
  const assigned = await createAssignedTask(client);
  await chainOp(assigned.taskId, assigned.client, {
    action: "dispute",
    reason: "The delivered result does not meet the acceptance criteria.",
  });
  await waitForTaskStatus(assigned.taskId, "disputed", assigned.client.token);
  return assigned;
}

interface E2EState {
  arbiterSecret: string;
}

export async function readArbiterKeypair(): Promise<Keypair> {
  const state = JSON.parse(await readFile(STATE_FILE, "utf8")) as E2EState;
  return Keypair.fromSecret(state.arbiterSecret);
}
