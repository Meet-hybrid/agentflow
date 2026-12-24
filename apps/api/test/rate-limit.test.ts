import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, type Harness, setup, signIn } from "./helpers.ts";

let h: Harness;

beforeAll(async () => {
  h = await setup({
    rateLimits: JSON.stringify({
      default: {
        ip: { max: 100, windowMs: 60_000 },
        user: { max: 100, windowMs: 60_000 },
      },
      routes: {
        "GET /me": { user: { max: 1, windowMs: 60_000 } },
        "GET /health": { ip: { max: 1, windowMs: 60_000 } },
      },
    }),
  });
});

afterAll(async () => {
  await h?.close();
});

describe("API rate limits", () => {
  it("limits authenticated principals independently and returns a retry delay", async () => {
    const firstUser = await signIn(h);
    const secondUser = await signIn(h);

    expect((await call(h, "GET", "/me", firstUser)).status).toBe(200);
    const blocked = await h.app.inject({
      method: "GET",
      url: "/me",
      headers: { authorization: `Bearer ${firstUser.token}` },
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers["retry-after"]).toMatch(/^\d+$/);
    expect(blocked.json()).toMatchObject({
      error: {
        code: "RATE_LIMITED",
        details: { retryAfterSeconds: expect.any(Number) },
      },
    });

    expect((await call(h, "GET", "/me", secondUser)).status).toBe(200);
  });

  it("limits each client IP independently", async () => {
    const first = await h.app.inject({
      method: "GET",
      url: "/health",
      remoteAddress: "192.0.2.10",
    });
    const blocked = await h.app.inject({
      method: "GET",
      url: "/health",
      remoteAddress: "192.0.2.10",
    });
    const otherIp = await h.app.inject({
      method: "GET",
      url: "/health",
      remoteAddress: "192.0.2.11",
    });

    expect(first.statusCode).toBe(200);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers["retry-after"]).toMatch(/^\d+$/);
    expect(blocked.json().error.code).toBe("RATE_LIMITED");
    expect(otherIp.statusCode).toBe(200);
  });

  it("keeps the stricter default limit on sign-in", async () => {
    const defaults = await setup({ rateLimits: null });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 21; i++) {
        const res = await defaults.app.inject({
          method: "POST",
          url: "/auth/challenge",
          remoteAddress: "192.0.2.20",
          payload: {},
        });
        statuses.push(res.statusCode);
      }
      expect(statuses.slice(0, 20)).not.toContain(429);
      expect(statuses[20]).toBe(429);
    } finally {
      await defaults.close();
    }
  });
});
