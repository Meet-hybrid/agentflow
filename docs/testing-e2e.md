# Browser End-to-End Testing (Playwright)

The browser E2E suite in `apps/web/e2e/` exercises the full web application against the real Fastify API, Postgres, and the in-memory `FakeChain`.

## Running Locally

1. Start Postgres (`pnpm db:up`) and ensure `AGENTFLOW_TEST_DATABASE_URL` points to a test database (defaults to `postgres://agentflow:agentflow-dev@127.0.0.1:55432/agentflow_test`).
2. Run the headless suite:

```bash
pnpm --filter @agentflow/web test:e2e
```

## Test-Only Signer

- Controlled by `VITE_TEST_SIGNER_ENABLED=true` (and optional `VITE_TEST_SIGNER_SEED`).
- Disabled by default and strictly forbidden in production builds (`import.meta.env.PROD` throws if enabled).
- In Playwright runs, `apps/web/e2e/support/wallet.ts` also provides an in-memory Freighter postMessage bridge for multi-actor flows (client, agent, arbiter).
