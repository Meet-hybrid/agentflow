import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { api } from "../src/api.ts";
import { Empty, ErrorBox, Loading } from "../src/components/ui.tsx";
import { profileState } from "../src/pages/AgentProfile.tsx";
import { connectWallet, signXdr } from "../src/wallet.ts";
import { FakeApi, FakeWallet } from "./helpers.ts";

describe("page-level test helpers", () => {
  it("uses a controllable API fake and inspects calls", async () => {
    const fake = new FakeApi();
    fake.reply("GET", "/tasks?status=open", { body: [{ id: "task-1" }] });
    fake.install();
    try {
      await expect(api("GET", "/tasks?status=open")).resolves.toEqual([{ id: "task-1" }]);
      expect(fake.calls).toEqual([
        expect.objectContaining({
          method: "GET",
          url: expect.stringContaining("/tasks?status=open"),
        }),
      ]);
    } finally {
      fake.restore();
    }
  });

  it("uses a controllable wallet fake and inspects signing", async () => {
    const wallet = new FakeWallet();
    wallet.install();
    try {
      await expect(connectWallet(wallet.networkPassphrase)).resolves.toBe("GFAKE");
      await expect(signXdr("tx-xdr", wallet.networkPassphrase, "GFAKE")).resolves.toBe(
        "signed-xdr",
      );
      expect(wallet.signCalls).toEqual([
        {
          xdr: "tx-xdr",
          networkPassphrase: wallet.networkPassphrase,
          address: "GFAKE",
        },
      ]);
    } finally {
      wallet.restore();
    }
  });

  it("covers representative profile states as visible page content", () => {
    const data = { agent: {}, stats: {}, recentTasks: [], reputation: {} } as never;
    expect(profileState({ loading: true, error: null, data: null })).toBe("loading");
    expect(profileState({ loading: false, error: "profile failed", data: null })).toBe("error");
    expect(profileState({ loading: false, error: null, data })).toBe("empty");
    expect(
      profileState({
        loading: false,
        error: null,
        data: { ...(data as object), recentTasks: [{}] } as never,
      }),
    ).toBe("ready");

    expect(renderToStaticMarkup(createElement(Loading, { what: "Loading profile" }))).toContain(
      "Loading profile",
    );
    expect(renderToStaticMarkup(createElement(ErrorBox, { message: "profile failed" }))).toContain(
      "profile failed",
    );
    expect(renderToStaticMarkup(createElement(Empty, null, "No recent tasks."))).toContain(
      "No recent tasks.",
    );
  });

  it("shows a failed wallet action without a success state", async () => {
    const wallet = new FakeWallet();
    wallet.signError = { message: "wallet rejected the signature" };
    wallet.install();
    try {
      let errorMessage = "";
      try {
        await signXdr("tx-xdr", wallet.networkPassphrase, "GFAKE");
      } catch (error) {
        errorMessage = (error as Error).message;
      }
      const html = renderToStaticMarkup(createElement(ErrorBox, { message: errorMessage }));
      expect(html).toContain("wallet rejected the signature");
      expect(html).not.toContain("Confirmed");
    } finally {
      wallet.restore();
    }
  });
});
