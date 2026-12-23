import { link, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keypairSigner } from "@agentflow/stellar";
import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { pollSubmittedOps } from "../../../apps/api/src/worker.ts";
import {
  buildSubmission,
  call,
  chainOp,
  type Harness,
  SPEC,
  setup,
  signIn,
  taskBody,
} from "../../../apps/api/test/helpers.ts";
import { ReferenceAgent } from "../src/agent.ts";
import { csvAggregateExecutor } from "../src/executors/index.ts";
import { SandboxError } from "../src/sandbox.ts";

let h: Harness;
let dir: string;
beforeAll(async () => {
  h = await setup();
});
afterAll(async () => h?.close());
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function scenario() {
  vi.useFakeTimers({ toFake: ["Date"] });
  dir = await mkdtemp(join(tmpdir(), "agent-recovery-"));
  const client = await signIn(h);
  const payout = Keypair.random();
  const reg = await call(h, "POST", "/agents", await signIn(h), {
    name: `test-${crypto.randomUUID().slice(0, 8)}`,
    payoutAddress: payout.publicKey(),
    capabilities: [{ taskType: "csv-aggregate", maxRows: 1000 }],
  });
  const token = reg.body.apiKey;
  const id = (await call(h, "POST", "/tasks", client, taskBody())).body.id;
  const path = `/tasks/${id}`;
  const tick = async () => pollSubmittedOps({ ...h, log: { info() {}, warn() {}, error() {} } });
  await chainOp(h, id, client, { action: "fund" });
  await tick();
  const logs: string[] = [];
  const actions: string[] = [];
  const runs: string[] = [];
  const faults = { conflict: false, crash: false, bad: false, mismatch: false };
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    const route = new URL(url).pathname + new URL(url).search;
    const body = options.body ? JSON.parse(String(options.body)) : undefined;
    if (route === `${path}/runs`) runs.push(body.status);
    if (route === `${path}/chain-ops`) {
      actions.push(body.action);
      if (faults.conflict) {
        faults.conflict = false;
        return Response.json({ error: { code: "BUSY" } }, { status: 409 });
      }
    }
    const res = await call(h, options.method ?? "GET", route, token, body);
    if (route === `${path}/submissions`) {
      if (faults.crash) {
        faults.crash = false;
        throw Error("lost response");
      }
      if (faults.mismatch) res.body.verification.matches = false;
    }
    if (route === `${path}/chain-ops` && faults.bad) res.body.xdr = "invalid";
    return Response.json(res.body, { status: res.status });
  });
  const execute = vi.fn(() => buildSubmission(SPEC));
  const signer = keypairSigner(payout.secret());
  const sign = vi.fn(signer.sign);
  const wait = vi.fn(async (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
    await tick();
  });
  async function restart() {
    const agent = new ReferenceAgent({
      apiUrl: "http://test",
      apiKey: token,
      signer: { ...signer, sign },
      stateDir: dir,
      maxExecutionAttempts: 2,
      minReward: "1",
      maxFeeStroops: 50000000n,
      executors: { "csv-aggregate": { ...csvAggregateExecutor, execute } },
      wait,
      log: (e) => logs.push(String(e.event)),
    });
    await agent.init();
    return agent;
  }
  const agent = await restart();
  await agent.runOnce();
  const file = join(dir, "state.json");
  const copy = `${file}.old`;
  await link(file, copy);
  await (await restart()).runOnce();
  const apps = (await call(h, "GET", `${path}/applications`, client)).body;
  expect(apps).toHaveLength(1);
  await chainOp(h, id, client, { action: "accept_application", applicationId: apps[0].id });
  await tick();
  const history = async () => (await call(h, "GET", `${path}/history`, client)).body;
  return {
    agent,
    execute,
    sign,
    logs,
    actions,
    runs,
    restart,
    file,
    copy,
    history,
    faults,
    client,
    id,
    tick,
    wait,
  };
}
it("recovers a transient failure and atomically replaces private state", async () => {
  const s = await scenario();
  s.execute.mockRejectedValueOnce(Error("crash"));
  await s.agent.runOnce();
  expect(JSON.parse(await readFile(s.copy, "utf8")).attempts).toEqual({});
  if (process.platform !== "win32") expect((await stat(s.file)).mode & 0o777).toBe(0o600);
  await writeFile(`${s.file}.tmp`, "{", { mode: 0o600 });
  await (await s.restart()).runOnce();
  expect(s.runs.slice(-5)).toEqual(["executing", "failed", "executing", "succeeded", "submitted"]);
  expect(s.actions).toEqual(["submit"]);
  expect(s.sign).toHaveBeenCalledOnce();
  expect(s.logs).not.toContain("task_error");
});
it.each(["task_error", "timeout", "crashed"] as const)(
  "limits %s and retries deferred abandon without execution",
  async (kind) => {
    const s = await scenario();
    s.execute.mockRejectedValue(new SandboxError(kind, "failed"));
    s.faults.conflict = true;
    const count = kind === "task_error" ? 1 : 2;
    for (let i = 0; i < count; i++) await s.agent.runOnce();
    expect(s.logs).toContain("chain_op_deferred");
    expect(s.runs).not.toContain("declined");
    await (await s.restart()).runOnce();
    expect(s.execute).toHaveBeenCalledTimes(count);
    expect(s.actions).toEqual(["abandon", "abandon"]);
    expect(s.runs.at(-1)).toBe("declined");
    expect((await s.history()).submissions).toHaveLength(0);
  },
);
it.each(["crash", "conflict"] as const)(
  "resumes one pending submission after %s",
  async (fault) => {
    const s = await scenario();
    s.faults[fault] = true;
    await s.agent.runOnce();
    expect(s.logs).toContain(fault === "crash" ? "task_error" : "chain_op_deferred");
    await writeFile(s.file, "{");
    await (await s.restart()).runOnce();
    await (await s.restart()).runOnce();
    expect(s.execute).toHaveBeenCalledOnce();
    expect(s.sign).toHaveBeenCalledOnce();
    expect((await s.history()).submissions).toHaveLength(1);
    expect(s.runs.filter((r) => r === "submitted")).toHaveLength(1);
  },
);
it("never signs a malformed preparation", async () => {
  const s = await scenario();
  s.faults.bad = true;
  await s.agent.runOnce();
  expect(s.logs).toContain("task_error");
  expect(s.sign).not.toHaveBeenCalled();
});
it("does not submit mismatched verification", async () => {
  const s = await scenario();
  s.faults.mismatch = true;
  await s.agent.runOnce();
  expect(s.logs).toContain("verification_mismatch");
  expect(s.actions).toEqual([]);
  expect(s.runs.at(-1)).toBe("failed");
});
it("starts another round when rejected output does not match", async () => {
  const s = await scenario();
  await s.agent.runOnce();
  await chainOp(h, s.id, s.client, { action: "reject", reason: "Incorrect totals" });
  await s.tick();
  await h.db.query(
    "update submissions set verification=jsonb_set(verification,'{matches}','false') where task_id=$1",
    [s.id],
  );
  await s.agent.runOnce();
  expect(s.actions).toEqual(["submit", "submit"]);
  expect((await s.history()).submissions).toHaveLength(2);
});
it("stops polling on abort", async () => {
  const s = await scenario();
  const controller = new AbortController();
  s.wait.mockImplementation(async (ms) => {
    if (ms === 9000) controller.abort();
    else await s.tick();
  });
  await s.agent.runForever(9, controller.signal);
  expect(s.execute).toHaveBeenCalledOnce();
  expect(s.logs).not.toContain("pass_failed");
});
