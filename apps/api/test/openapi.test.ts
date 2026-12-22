import { vi } from "vitest";

const collected: { method: string; url: string }[] = [];
vi.mock("fastify", async () => {
  // biome-ignore lint/suspicious/noExplicitAny: mock typing
  const actual: any = await vi.importActual("fastify");
  const origFastify = actual.default;
  // biome-ignore lint/suspicious/noExplicitAny: mock typing
  const wrapped = (...args: any[]) => {
    const app = origFastify(...args);
    for (const m of ["get", "post", "put", "patch", "delete", "head", "options", "route"]) {
      const orig = app[m].bind(app);
      // biome-ignore lint/suspicious/noExplicitAny: mock typing
      app[m] = (...a: any[]) => {
        if (m === "route")
          collected.push({
            method: String(a[0]?.method ?? "").toUpperCase(),
            url: String(a[0]?.url ?? ""),
          });
        else collected.push({ method: m.toUpperCase(), url: String(a[0] ?? "") });
        return orig(...a);
      };
    }
    return app;
  };
  return { ...actual, default: wrapped };
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { migrate } from "../src/db/migrate.ts";
import { createPool } from "../src/db/pool.ts";

// biome-ignore lint/suspicious/noExplicitAny: test harness
let h: any;

function normalizePath(p: string): string {
  return p.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, "{$1}");
}

beforeAll(async () => {
  const { buildApp } = await import("../src/app.ts");
  const db = createPool(
    process.env.AGENTFLOW_TEST_DATABASE_URL ??
      "postgres://agentflow:agentflow-dev@127.0.0.1:55432/agentflow_test",
  );
  await db.query("drop schema public cascade; create schema public;");
  await migrate(db);
  const config = loadConfig({
    DATABASE_URL: "postgres://agentflow:agentflow-dev@127.0.0.1:55432/agentflow_test",
    LOG_LEVEL: "silent",
    ESCROW_CONTRACT_ID: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M",
    ARBITER_ADDRESS: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    ASSETS: JSON.stringify([
      {
        code: "XLM",
        contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M",
        decimals: 7,
      },
    ]),
    SEP10_SERVER_SECRET: "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
    ARTIFACT_DIR: "/tmp/scratchpad/art",
  });
  // biome-ignore lint/suspicious/noExplicitAny: test harness
  const app = buildApp({ config, db, chain: { contractId: "x" } as any });
  await app.ready();
  h = { app, db };
});

afterAll(async () => {
  await h?.app?.close();
  await h?.db?.end();
});

describe("openapi route drift", () => {
  it("documents exactly the registered routes", async () => {
    const res = await h.app.inject({ method: "GET", url: "/openapi.json" });
    expect(res.statusCode).toBe(200);
    const doc = res.json();
    const documented = new Set<string>();
    for (const [p, ops] of Object.entries(doc.paths ?? {})) {
      for (const method of Object.keys(ops as Record<string, unknown>)) {
        documented.add(`${method.toUpperCase()} ${p}`);
      }
    }
    const registered = new Set(
      collected
        .filter((r) => r.method !== "HEAD" && r.method !== "OPTIONS")
        .map((r) => `${r.method} ${normalizePath(r.url)}`),
    );
    expect([...registered].sort()).toEqual([...documented].sort());
  });

  it("returns the documented error shape for a bad request", async () => {
    const res = await h.app.inject({ method: "GET", url: "/tasks?status=nope" });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body).toHaveProperty("error.code");
    expect(body).toHaveProperty("error.message");
  });
});
