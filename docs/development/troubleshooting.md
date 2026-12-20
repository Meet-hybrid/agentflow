# Troubleshooting Local Setup and Testnet Resets

Common local setup, database, toolchain, and Stellar testnet failure modes with their symptom, cause, and fix.

See [Development](README.md) for normal setup and [Testnet deployment](../deployment/testnet.md) for deployment details.

---

## 1. Postgres & Docker (`scripts/db.sh`, port `55432`)

### Docker daemon is not running

- **Symptom:** `bash scripts/db.sh up` (or `pnpm db:up`) fails with `Cannot connect to the Docker daemon` or `docker: command not found`.
- **Cause:** Docker Desktop / the Docker engine is stopped or not installed.
- **Fix:** Start Docker, then bring up the container:
  ```bash
  docker info >/dev/null
  pnpm db:up
  ```

### Port `55432` is already in use

- **Symptom:** `docker: Error response from daemon: ... bind: address already in use` on `127.0.0.1:55432`.
- **Cause:** Another process or stale container is listening on `55432`.
- **Fix:** Either stop the existing `agentflow-postgres` container or pick an alternate port via `AGENTFLOW_DB_PORT` (and update `DATABASE_URL` in `.env` to match):
  ```bash
  pnpm db:down
  # or run on another port:
  AGENTFLOW_DB_PORT=55433 bash scripts/db.sh up
  ```

### `agentflow_test` database is missing or container is unhealthy

- **Symptom:** `database "agentflow_test" does not exist` or `scripts/db.sh` hangs waiting for healthy status.
- **Cause:** The `agentflow-postgres` container was interrupted before `createdb` ran or has corrupted local state.
- **Fix:** Recreate the local development container cleanly:
  ```bash
  docker rm -f agentflow-postgres
  pnpm db:up
  pnpm db:migrate
  ```

---

## 2. API and agent tests fail while Postgres is down

- **Symptom:** `pnpm test` fails in `@agentflow/api` or `@agentflow/reference-agent` with `ECONNREFUSED 127.0.0.1:55432`.
- **Cause:** API and reference-agent test suites connect to the `agentflow_test` database on `127.0.0.1:55432` (while `packages/shared` and `apps/web` tests do not need Postgres).
- **Fix:** Start Postgres before running `pnpm test`:
  ```bash
  pnpm db:up
  pnpm test
  ```

---

## 3. Toolchain version mismatches

### Node version too old (`< 22.12`)

- **Symptom:** `SyntaxError` on TypeScript syntax when running `node src/main.ts` or `pnpm` engine warnings (`engines.node: >=22.12.0`).
- **Cause:** AgentFlow executes `.ts` files directly using Node ≥ 22.12's native TypeScript stripping (`tsc` is used for type-checking only).
- **Fix:** Verify and upgrade Node to ≥ 22.12:
  ```bash
  node -v
  ```

### Wrong `pnpm` version or blocked install scripts

- **Symptom:** `pnpm` fails with a version mismatch against `packageManager: "pnpm@9.15.9"` or warns that dependency install scripts were ignored.
- **Cause:** `.npmrc` intentionally sets `ignore-scripts=true` and `package.json` pins `pnpm@9.15.9` (`onlyBuiltDependencies: []`) for supply-chain safety (see [`SECURITY.md`](../../SECURITY.md)).
- **Fix:** Enable Corepack or use pnpm 9 and run a clean install without overriding `ignore-scripts`:
  ```bash
  corepack enable
  pnpm --version
  pnpm install
  ```

### Missing Rust target `wasm32v1-none` or wrong Stellar CLI

- **Symptom:** `pnpm contract:build` or `scripts/deploy-testnet.sh` fails with `error[E0463]: can't find crate for 'core'` or `missing required tool: stellar`.
- **Cause:** The `wasm32v1-none` Rust target is not installed for the active/pinned toolchain (`1.96.0` for reproducible builds), or Stellar CLI ≥ 28 is missing.
- **Fix:** Install the required Rust target and verify both tool versions:
  ```bash
  rustup target add wasm32v1-none
  # For reproducible contract builds matching scripts/verify-testnet.sh --rebuild:
  rustup toolchain install 1.96.0 --target wasm32v1-none
  rustc --version
  stellar --version
  ```

---

## 4. `.env` and secret file configuration errors

### Missing required environment variables on API startup

- **Symptom:** `@agentflow/api` exits immediately on startup complaining about missing `ESCROW_CONTRACT_ID`, `ARBITER_ADDRESS`, `ASSETS`, or `SEP10_SERVER_SECRET`.
- **Cause:** `.env` has not been created from [`.env.example`](../../.env.example), or contract deployment values have not been filled in.
- **Fix:** Copy `.env.example` to `.env` (never commit `.env`) and populate the contract values from `deployments/testnet.json` or `scripts/deploy-testnet.sh`:
  ```bash
  cp .env.example .env
  ```

### Overly permissive secret file permissions

- **Symptom:** Startup fails with `<path> must not be readable by group or others (chmod 600)`.
- **Cause:** `resolveSecret` in [`packages/stellar/src/secrets.ts`](../../packages/stellar/src/secrets.ts) rejects `SEP10_SERVER_SECRET_FILE` or `AGENT_PAYOUT_SECRET_FILE` when group/other permission bits are set.
- **Fix:** Tighten file permissions:
  ```bash
  chmod 600 ~/.config/agentflow/sep10.secret
  ```

---

## 5. Stellar testnet reset breaks `scripts/verify-testnet.sh`

- **Symptom:** `bash scripts/verify-testnet.sh` fails at step 1 (`stellar contract fetch`) with contract-not-found / ledger-not-found errors, or step 3 reports recorded E2E transaction hashes missing on Horizon (`404`).
- **Cause:** SDF periodically resets Stellar Testnet, wiping all deployed contracts, account balances, and historical transactions — so the contract ID and transaction hashes in `deployments/testnet.json` and `deployments/e2e-testnet-*.json` no longer exist on the new testnet ledger.
- **Fix:**
  1. Re-fund your keyring accounts and redeploy the escrow contract (this automatically funds `agentflow-deployer` and `agentflow-arbiter` via Friendbot, builds and deploys the WASM, and updates `deployments/testnet.json`):
     ```bash
     bash scripts/deploy-testnet.sh
     ```
  2. Copy the printed `ESCROW_CONTRACT_ID`, `ARBITER_ADDRESS`, `ASSETS`, and `SEP10_SERVER_SECRET_FILE` values into `.env`.
  3. Re-fund any local agent payout keys (`stellar keys fund <alias> --network testnet`) and re-run the testnet E2E workflow if you want fresh evidence JSON:
     ```bash
     pnpm --filter @agentflow/e2e testnet
     bash scripts/verify-testnet.sh
     ```
  4. If your local database still holds tasks from before the reset, reset or reconcile it after restarting the API against the new contract ID (`pnpm --filter @agentflow/api reconcile`).
