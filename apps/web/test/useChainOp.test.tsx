import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readPendingChainOps, useChainOp } from "../src/useChainOp.ts";

const session = vi.hoisted(() => ({
  config: { network: "Test SDF Network ; September 2015", sponsorshipEnabled: false },
  me: { user: { address: "GCLIENT" } },
}));
vi.mock("../src/session.tsx", () => ({ useSession: () => session }));
vi.mock("../src/wallet.ts", () => ({ signXdr: vi.fn(async (xdr: string) => `signed:${xdr}`) }));

const op = {
  id: "op-1",
  taskId: "task-1",
  action: "fund",
  status: "prepared",
  xdr: "prepared-xdr",
  expiresAt: new Date(0).toISOString(),
  error: null,
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

let submitted: unknown[];
let signedResponse: () => Response;

beforeEach(() => {
  localStorage.clear();
  submitted = [];
  signedResponse = () => json({ ...op, status: "confirmed", sponsored: true });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (url.includes("/signed")) {
        submitted.push(JSON.parse(String(init.body)));
        return signedResponse();
      }
      return init.method === "POST" ? json(op, 201) : json({ items: [] });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function fund() {
  const onDone = vi.fn();
  const { result } = renderHook(() => useChainOp("task-1", onDone));
  await act(async () => {
    await result.current.run({ action: "fund" });
  });
  await waitFor(() => expect(result.current.busy).toBe(false));
  expect(onDone).toHaveBeenCalled();
  return result;
}

describe("useChainOp submission", () => {
  it("asks the API to sponsor the signed transaction when sponsorship is on", async () => {
    session.config.sponsorshipEnabled = true;
    const result = await fund();
    expect(submitted).toEqual([{ signedXdr: "signed:prepared-xdr", sponsor: true }]);
    expect(result.current.step).toBe("confirmed");
    expect(result.current.error).toBeNull();
    expect(readPendingChainOps()).toEqual([]);
  });

  it("submits normally when sponsorship is off", async () => {
    session.config.sponsorshipEnabled = false;
    const result = await fund();
    expect(submitted).toEqual([{ signedXdr: "signed:prepared-xdr", sponsor: false }]);
    expect(result.current.step).toBe("confirmed");
  });

  it("shows the API error when sponsoring fails", async () => {
    session.config.sponsorshipEnabled = true;
    signedResponse = () =>
      json({ error: { code: "BAD_REQUEST", message: "fee bump exceeds configured maximum" } }, 400);
    const result = await fund();
    expect(result.current.step).toBe("failed");
    expect(result.current.error).toBe("fee bump exceeds configured maximum");
  });

  it("says no funds moved when a sponsored transaction fails on the network", async () => {
    session.config.sponsorshipEnabled = true;
    signedResponse = () => json({ ...op, status: "failed", error: "txBadSeq", sponsored: true });
    const result = await fund();
    expect(result.current.step).toBe("failed");
    expect(result.current.error).toBe("Transaction failed: txBadSeq. No funds moved.");
    expect(readPendingChainOps()).toEqual([]);
  });
});
