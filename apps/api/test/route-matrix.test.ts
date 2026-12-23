import { afterAll, beforeAll, expect, it } from "vitest";
import { type Harness, setup } from "./helpers.ts";

let h: Harness;

beforeAll(async () => {
  h = await setup();
});
afterAll(async () => h?.close());

const routes = [
  ["GET", "/health"],
  ["GET", "/config"],
  ["GET", "/openapi.json"],
  ["POST", "/auth/challenge"],
  ["POST", "/auth/token"],
  ["POST", "/auth/logout"],
  ["GET", "/me"],
  ["GET", "/notifications"],
  ["GET", "/notifications/unread-count"],
  ["POST", "/notifications/:id/read"],
  ["POST", "/notifications/read-all"],
  ["POST", "/agents"],
  ["GET", "/agents"],
  ["GET", "/agents/:id"],
  ["GET", "/agents/:id/stats"],
  ["PATCH", "/agents/:id"],
  ["GET", "/agents/:id/keys"],
  ["POST", "/agents/:id/keys"],
  ["DELETE", "/agents/:id/keys/:keyId"],
  ["POST", "/agents/:id/keys/rotate"],
  ["POST", "/agents/:id/keys/:keyId/rotate"],
  ["GET", "/tasks"],
  ["POST", "/tasks"],
  ["GET", "/tasks/:id"],
  ["GET", "/tasks/:id/history"],
  ["POST", "/tasks/:id/cancel"],
  ["POST", "/tasks/:id/sync"],
  ["POST", "/tasks/:id/applications"],
  ["GET", "/tasks/:id/applications"],
  ["POST", "/tasks/:id/start"],
  ["POST", "/tasks/:id/runs"],
  ["POST", "/tasks/:id/submissions"],
  ["POST", "/tasks/:id/artifacts"],
  ["GET", "/tasks/:id/artifacts"],
  ["GET", "/tasks/:id/artifacts/:artifactId"],
  ["POST", "/templates"],
  ["GET", "/templates"],
  ["GET", "/templates/:id"],
  ["PATCH", "/templates/:id"],
  ["DELETE", "/templates/:id"],
  ["POST", "/tasks/:id/chain-ops"],
  ["GET", "/chain-ops/:id"],
  ["POST", "/chain-ops/:id/signed"],
  ["GET", "/chain-ops"],
  ["GET", "/arbiter/decisions"],
  ["GET", "/arbiter/disputes"],
  ["GET", "/tasks/:id/dispute-case"],
  ["PUT", "/tasks/:id/dispute-case"],
  ["POST", "/teams"],
  ["GET", "/teams"],
  ["GET", "/teams/:id"],
  ["PATCH", "/teams/:id"],
  ["DELETE", "/teams/:id"],
  ["GET", "/teams/:id/members"],
  ["POST", "/teams/:id/members"],
  ["POST", "/teams/:id/accept"],
  ["PATCH", "/teams/:id/members/:userId"],
  ["DELETE", "/teams/:id/members/me"],
  ["DELETE", "/teams/:id/members/:userId"],
  ["POST", "/teams/:id/transfer"],
  ["GET", "/teams/:id/tasks"],
  ["GET", "/teams/:id/agents"],
  ["GET", "/tasks/:id/messages"],
  ["POST", "/tasks/:id/messages"],
  ["GET", "/tasks/:id/review"],
  ["POST", "/tasks/:id/review"],
  ["PATCH", "/tasks/:id/review"],
  ["POST", "/tasks/:id/review/reply"],
  ["GET", "/agents/:id/reviews"],
  ["GET", "/tasks/:id/events"],
] as const;

it("keeps the authorization matrix inventory in sync with registered Fastify routes", () => {
  const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
  for (const method of methods) {
    const expected = routes.filter(([routeMethod]) => routeMethod === method);
    for (const [, url] of expected) {
      expect(h.app.hasRoute({ method, url }), `${method} ${url}`).toBe(true);
    }

    const rendered = h.app.printRoutes({ method, commonPrefix: false });
    const actualCount = rendered.match(new RegExp(`\\(${method}\\)`, "g"))?.length ?? 0;
    expect(actualCount, `unlisted ${method} route in Fastify inventory`).toBe(expected.length);
  }
});
