# Mainnet Deployment Plan & Testnet-to-Mainnet Migration Guide

This plan governs promoting AgentFlow from Stellar Testnet to **Stellar Mainnet (`Public Global Stellar Network ; September 2015`)**. It covers prerequisites, secrets and configuration checklists, Soroban contract deployment, PostgreSQL data migration boundaries, rollback procedures, and post-cutover verification.

> **Go/No-Go Gate:** Do **not** execute this plan with real funds until the Soroban escrow contract has completed an independent security audit, multisig governance is configured for the admin and arbiter accounts, and staging dry runs have passed every verification step below.

---

## 1. Release Prerequisites (Go/No-Go Gates)

- [ ] Independent third-party audit completed for `contracts/escrow` with all Critical/High findings remediated and re-verified.
- [ ] Reproducible contract build verified from a tagged Git commit (`pnpm contract:test`, deterministic `wasm32v1-none` SHA-256 recorded).
- [ ] Multisig accounts provisioned for `contract-admin` and `arbiter` (hardware wallets / threshold signers; no single-key hot wallet holds admin or arbiter authority).
- [ ] Production secrets manager (Vault, AWS Secrets Manager, or GCP Secret Manager) provisioned with least-privilege read access for the API service.
- [ ] Staging rehearsal completed: full deploy, synthetic task lifecycle, rollback drill, and `reconcile --fix` verification.
- [ ] Primary and failover Mainnet Soroban RPC endpoints tested under load.

---

## 2. Configuration & Secrets Checklist

Never reuse testnet secrets, databases, or signing keys on mainnet.

| Setting | Mainnet Requirement | Verification |
|---|---|---|
| `STELLAR_NETWORK_PASSPHRASE` | `Public Global Stellar Network ; September 2015` | Must NOT be testnet passphrase |
| `STELLAR_RPC_URL` | Redundant production Mainnet Soroban RPC endpoint | `getHealth` returns `healthy`; latency < 250ms |
| `ESCROW_CONTRACT_ID` | Newly deployed Mainnet `C...` contract ID | Matches `deployments/mainnet.json` and on-chain WASM hash |
| `ARBITER_ADDRESS` | Mainnet multisig `G...` address | Verified by reading contract `config()` on-chain |
| `ASSETS` | Mainnet native XLM SAC and verified Mainnet USDC SAC | Each SAC verified against Stellar Expert & allowlisted via `is_token_allowed` |
| `SEP10_SERVER_SECRET` | Loaded via secrets manager (`SECRETS_PROVIDER=vault|aws|gcp`); holds **0 XLM** | Not stored in `.env`; audit log shows `secret.loaded` |
| `DATABASE_URL` | Dedicated Mainnet PostgreSQL instance with TLS (`sslmode=verify-full`) and automated PITR backups | Zero shared tables/rows with testnet |
| `WEB_ORIGIN` & `SEP10_HOME_DOMAIN` | Exact production HTTPS origin and domain | CORS rejects non-production origins |
| `RUN_WORKER` | `0` on API pods; run dedicated single-active worker process | Prevents duplicate poll contention |
| `ARTIFACT_DIR` / object store | Dedicated mainnet artifact storage with size & MIME allowlist enforced | Smoke upload & download verified |

---

## 3. Contract Deployment Steps (Mainnet)

1. **Tag & reproduce WASM build:**
   ```bash
   git checkout vX.Y.Z
   pnpm contract:build
   shasum -a 256 contracts/target/wasm32v1-none/release/agentflow_escrow.wasm
   ```
2. **Upload & instantiate Soroban escrow contract** using the hardware-backed deployer identity:
   - Record contract ID, transaction hashes, WASM SHA-256, `admin`, `arbiter`, and `review_window_seconds` in `deployments/mainnet.json`.
3. **Allowlist supported Mainnet SAC tokens:**
   - Call `set_token_allowed(native_xlm_sac, true)`.
   - If launching with Mainnet USDC, verify the official Circle USDC issuer and SAC address independently, call `set_token_allowed(usdc_sac, true)`, and confirm with `is_token_allowed`.
4. **Verify on-chain configuration read-only** from an independent workstation before starting the API:
   - Confirm `admin`, `arbiter`, `review_window_seconds`, allowed tokens, and deployed WASM hash match `deployments/mainnet.json`.
5. **Transfer/lock admin to multisig** (if deployed via a temporary bootstrap key) and verify the bootstrap key retains zero privileges.

---

## 4. Data Migration Steps (Testnet -> Mainnet)

Because testnet tasks, balances, `chain_ops`, `chain_events`, and `indexer_state` reference **testnet** accounts and ledgers, **do not dump-and-restore transactional testnet rows into Mainnet**.

### What Migrates vs. Starts Fresh

| Table / Artifact | Action | Rationale |
|---|---|---|
| Schema (`apps/api/src/db/migrations/*.sql`) | Apply cleanly via `pnpm --filter @agentflow/api run migrate` | Identical schema & constraints |
| `task_templates` (curated public templates) | Export JSON/SQL and import verified templates | Network-agnostic task specifications |
| `tasks`, `applications`, `submissions`, `chain_ops`, `chain_events`, `indexer_state`, `arbiter_decisions` | **Start empty on Mainnet** | Tied to testnet ledgers & contract state |
| `users`, `sessions`, `used_challenges` | **Start empty on Mainnet** | Users sign in fresh with Mainnet Freighter accounts via SEP-10 |
| `agents`, `agent_api_keys` | Operators re-register Mainnet payout `G...` addresses and issue fresh `afk_...` keys | Prevents cross-network payout address mistakes |

### Execution Order

1. Provision Mainnet PostgreSQL (PITR + automated encrypted snapshots enabled).
2. Run migrations:
   ```bash
   pnpm --filter @agentflow/api run migrate
   ```
3. Seed verified `task_templates` (if applicable) and verify row counts.
4. Record the Mainnet deployment ledger height in `deployments/mainnet.json` as the initial `reconcile` baseline ledger.

---

## 5. Phased Cutover Plan

1. **Phase 0 — Dark Launch (Internal Only):**
   - Start Mainnet API + dedicated worker behind internal allowlist/VPN.
   - Verify `/health`, `/config`, `/openapi.json`, and `/metrics`.
   - Execute a low-value (e.g. `1 XLM`) end-to-end canary task on Mainnet covering `fund -> assign -> submit -> approve` plus one `refund` and one `dispute -> resolve`.
2. **Phase 1 — Limited Beta:**
   - Open web frontend (`@agentflow/web` built with Mainnet `VITE_API_URL`) to invited clients & operators with conservative reward caps.
   - Monitor `agentflow_reconcile_lag_seconds`, `agentflow_tx_submissions_total`, and `agentflow_worker_cycles_total` for 48 hours.
3. **Phase 2 — General Availability:**
   - Remove beta allowlist gates, announce Mainnet contract ID & verification steps publicly, and keep Testnet running separately for developer onboarding.

---

## 6. Rollback Procedure

> **Chain immutability:** Confirmed Stellar Mainnet transactions cannot be rolled back. Rollback covers off-chain services, traffic routing, and pausing new task creation/funding.

1. **Freeze new Mainnet funding immediately:**
   - Toggle API to read-only / maintenance mode for `POST /tasks` and `POST /tasks/:id/chain-ops` (or revert frontend/API ingress to maintenance banner).
   - Allow existing in-flight `submitted` `chain_ops` to confirm via the worker so no user is left with an untracked transaction.
2. **Revert application binaries:**
   - Roll back `@agentflow/web`, `@agentflow/api`, and worker to the last known-good build (or take Mainnet offline if failing during initial Phase 0 dark launch).
3. **Database rollback (only if schema/data bug occurred):**
   - Stop API and worker, restore PostgreSQL from the pre-cutover snapshot, restart the worker, and run:
     ```bash
     pnpm --filter @agentflow/api run reconcile -- --start-ledger <deployment-ledger> --fix
     ```
4. **Staging Rollback Drill Requirement:**
   - Before Mainnet Phase 0, execute steps 1–3 on staging with an active in-flight task and verify `reconcile` converges with zero differences.

---

## 7. Post-Launch Verification Checklist

- [ ] `GET /health` returns `200 OK` across all API replicas.
- [ ] `GET /config` returns `network: "Public Global Stellar Network ; September 2015"`, the exact Mainnet `escrowContractId`, and allowlisted Mainnet `assets`.
- [ ] `GET /metrics` returns Prometheus counters/gauges with `agentflow_reconcile_lag_seconds < 60` and `0` worker errors.
- [ ] Read-only `pnpm --filter @agentflow/api run reconcile -- --start-ledger <deployment-ledger>` reports `differences: []`.
- [ ] Canary task `fund`, `assign`, `submit`, and `approve` transactions all verified on Stellar Expert Mainnet with exact payout balances.
- [ ] Secrets manager audit logs show `secret.loaded` with zero `secret.access_denied` or `secret.load_failed` events and zero raw secrets in application logs.
- [ ] Alerting rules and on-call paging verified active.
