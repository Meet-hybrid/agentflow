# Development

## Set up

For TypeScript development, install Node.js 22.12 or newer and pnpm 9.15.9 (the version pinned in `package.json`). The setup scripts use Bash; on Windows, use WSL or Git Bash. If Corepack is available with your Node.js installation, activate the pinned pnpm version:

```bash
corepack enable
corepack prepare pnpm@9.15.9 --activate
```

If Corepack is unavailable, install the pinned pnpm version with `npm install --global pnpm@9.15.9`. Check the installed versions with `node --version` and `pnpm --version`.

From the repository root, install dependencies and check the TypeScript workspaces:

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
```

The package manager is configured not to run dependency install scripts (`.npmrc`). You do not need application credentials, a `.env` file, or Stellar keys for these checks.

To run tests that exercise the API and reference agent, install Docker and start the local Postgres 16 container:

```bash
bash scripts/db.sh up
pnpm test
```

The script creates `agentflow` and `agentflow_test` databases on `127.0.0.1:55432`. Tests connect to `agentflow_test` and recreate its `public` schema; use only this dedicated test database, as its data is discarded. Stop the container with `bash scripts/db.sh down`.

For manual browser verification of funding, submission reviews, public reviews, disputes, and arbiter resolution, follow the [manual browser checklist](manual-browser-checklist.md).

Rust stable (including `rustfmt`, `clippy`, and the `wasm32v1-none` target) is required for contract tests and builds. Stellar CLI 28 is needed to build the contract WASM; neither is needed for routine TypeScript work. Testnet deployment and running the full application require additional setup described in [the deployment guide](../deployment/testnet.md).

| Command | What it does |
|---|---|
| `pnpm lint` | Biome lint + format check |
| `pnpm typecheck` | `tsc` in every package |
| `pnpm test` | Vitest in every package (API and agent tests need the DB) |
| `pnpm hygiene` | repository hygiene check (also in CI) |
| `bash scripts/test-ops.sh` | Hermetic deployment, testnet-verification and repository-hygiene script regressions (fixture data and fake CLI/HTTP tools; no network, Docker or keys) |
| `pnpm contract:test` | contract unit tests (Rust toolchain required) |
| `pnpm contract:build` | WASM build (Rust target and Stellar CLI required) |
| `pnpm db:migrate` | apply SQL migrations (the API also migrates on start) |
| `pnpm db:rollback` | revert the last migration (`-- --steps N` or `-- --all`) |

## Configuration

Copy `.env.example` to `.env`. The API, worker and reconcile command validate their configuration at startup and fail before connecting to Postgres or Stellar if anything is missing or invalid. Errors name each failing field, including nested fields in `ASSETS` (for example `ASSETS.0.contractId`). Required settings include `DATABASE_URL`, `ESCROW_CONTRACT_ID`, `ARBITER_ADDRESS`, `ASSETS` and `SEP10_SERVER_SECRET` (or, in local development, `SEP10_SERVER_SECRET_FILE`, which must be chmod 600); production reads the SEP-10 key from the configured secrets provider and never from a local file. Optional settings such as `PORT`, `LOG_LEVEL`, `RUN_WORKER` and the `ARTIFACT_*` limits are validated too.

The web app's browser-test build includes an in-memory Stellar signer. Start its
Vite server with `pnpm --filter @agentflow/web dev -- --mode test` (or build it
with `pnpm --filter @agentflow/web build -- --mode test`) to enable it. The signer
is only compiled when `import.meta.env.MODE` is `test`; it uses an ephemeral key
and supports Testnet only. Never deploy a test-mode build.

Database migrations live in `apps/api/src/db/migrations/` and are applied in filename order inside an advisory lock. Add a new numbered file; never edit an applied one.

Database backup tools use the `DATABASE_URL` from the operator's environment and do not print it. For safe Postgres backups, restore procedures, and verification, see [testnet deployment](../deployment/testnet.md#database-backup-and-restore). The `PSQL_BIN`, `PG_DUMP_BIN`, `PG_RESTORE_BIN`, `SHA256SUM_BIN`, and `PNPM_BIN` overrides let an isolated test harness provide test doubles without contacting a database.
The operational script harness runs from temporary directories. It covers success and failure cases for `verify-testnet.sh` and `deploy-testnet.sh`, and checks every blocked path/file type, npm install hook and auto-run editor setting in `check-repo-hygiene.sh`, including clean and bad commit refs. It does not contact Stellar or use the real repository as a hygiene fixture.

Adding a task type touches the shared package, the API and the reference agent: run `pnpm new-task-type <name>` for the scaffold, then follow [adding-a-task-type.md](adding-a-task-type.md).

The API and agent tests use `apps/api/test/fake-chain.ts`, an in-memory stand-in for the escrow contract that builds and verifies real transactions. It exists to test backend logic; it is not evidence of Stellar integration.