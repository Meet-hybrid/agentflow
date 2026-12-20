import { afterEach, describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { call, type Harness, setup, signIn, taskBody } from "./helpers.ts";

let h: Harness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe("API rate limits", () => {
  it("limits an IP and includes Retry-After", async () => {
    h = await setup({
      rateLimitReadIpMax: 1,
      rateLimitReadAccountMax: 100,
      rateLimitWriteIpMax: 1,
      rateLimitWriteAccountMax: 100,
    });
    expect((await call(h, "GET", "/config")).status).toBe(200);
    const limited = await call(h, "GET", "/config");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);

    const challenge = { address: Keypair.random().publicKey() };
    expect((await call(h, "POST", "/auth/challenge", null, challenge)).status).toBe(200);
    expect((await call(h, "POST", "/auth/challenge", null, challenge)).status).toBe(429);
  });

  it("limits authenticated read and write requests independently per account", async () => {
    h = await setup({
      rateLimitReadIpMax: 100,
      rateLimitReadAccountMax: 1,
      rateLimitWriteIpMax: 100,
      rateLimitWriteAccountMax: 1,
    });
    const first = await signIn(h);
    expect((await call(h, "GET", "/me", first)).status).toBe(200);
    const limited = await call(h, "GET", "/me", first);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect((await call(h, "POST", "/tasks", first, taskBody())).status).toBe(201);
    const writeLimited = await call(h, "POST", "/tasks", first, taskBody());
    expect(writeLimited.status).toBe(429);
    expect(Number(writeLimited.headers["retry-after"])).toBeGreaterThan(0);

    const second = await signIn(h);
    expect((await call(h, "GET", "/me", second)).status).toBe(200);
  });
});
