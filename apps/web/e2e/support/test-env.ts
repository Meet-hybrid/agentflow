import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Shared defaults for the Playwright config, browser tests and API test server. */
export const API_PORT = Number(process.env.E2E_API_PORT ?? 8790);
export const API_URL = process.env.E2E_API_URL ?? `http://127.0.0.1:${API_PORT}`;
export const WEB_ORIGIN = process.env.E2E_WEB_ORIGIN ?? "http://127.0.0.1:5173";
export const STATE_FILE =
  process.env.E2E_STATE_FILE ?? join(tmpdir(), `agentflow-browser-e2e-${randomUUID()}.json`);
