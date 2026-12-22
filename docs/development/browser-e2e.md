# Browser end-to-end tests

Run the suite from the repository root with Node 22.23+, pnpm and a local PostgreSQL database. The database user needs permission to create schemas. CI uses PostgreSQL 16.

~~~sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter @agentflow/web exec playwright install chromium
AGENTFLOW_TEST_DATABASE_URL=postgres://agentflow:agentflow-dev@127.0.0.1:55432/agentflow_test pnpm test:e2e
~~~

The harness starts Vite, the API, and its worker, then applies migrations in a fresh schema. It drops that schema at teardown. For local port conflicts, set E2E_API_PORT and E2E_WEB_ORIGIN before running the suite.

The browser talks to an in-memory Freighter fixture. It exchanges SEP-10 challenges with the API and signs fixture XDR in the Playwright process. The fake chain drives confirmation locally. The web application and its production build have no flag or import that can enable the fixture.

The suite covers wallet connection, sign-in, browsing, funding, assignment, agent submission through the API, review, and disputes. It checks rejected wallet access and signatures, missing tasks, invalid submission evidence, and missing dispute reasons. CI runs the suite on pull requests.
