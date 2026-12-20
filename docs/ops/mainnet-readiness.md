# Mainnet Readiness Checklist

> **Current status: Testnet-only.** AgentFlow runs on **Stellar testnet only** today and has **not** been independently audited. Do **not** deploy to Stellar mainnet or use with real funds until every item below is signed off. See [`README.md`](../../README.md#security-limitations) and [`docs/KNOWN-LIMITATIONS.md`](../KNOWN-LIMITATIONS.md).

This checklist defines what must be true before any Stellar mainnet deployment. Every gate links to the governing doc, script, or tracking issue.

---

## 1. Security & independent audit

- [ ] **Independent smart-contract & off-chain security audit completed** with all Critical/High findings remediated and re-verified against the release commit ([`ROADMAP.md`](../../ROADMAP.md), [`docs/security/threat-model.md`](../security/threat-model.md)).
- [ ] **All contract tests and property tests pass** (`pnpm contract:test`, `cargo clippy --all-targets -- -D warnings`, `cargo audit`, and `contracts/deny.toml` checks — see [`docs/contracts/escrow.md`](../contracts/escrow.md) and [`SECURITY.md`](../../SECURITY.md)).
- [ ] **Multisig arbiter in place** — replace the single-key testnet arbiter with a threshold multisig account so no single compromised or lost key can arbitrarily split or stall disputed escrows ([#15](https://github.com/Meet-hybrid/agentflow/issues/15), [`docs/security/threat-model.md`](../security/threat-model.md#residual-risks)).
- [ ] **End-to-end browser & wallet flows verified** — automated browser E2E suite passing across funding, review, rejection, dispute, and payout ([#5](https://github.com/Meet-hybrid/agentflow/issues/5), [`docs/FEATURE-STATUS.md`](../FEATURE-STATUS.md)).
- [ ] **Repository hygiene and dependency audits green** — `pnpm hygiene`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm audit` pass on the release commit ([`scripts/check-repo-hygiene.sh`](../../scripts/check-repo-hygiene.sh), [`SECURITY.md`](../../SECURITY.md)).

## 2. Reproducible build & artifact hash verification

- [ ] **Pinned toolchain build reproduced independently** — rebuild `contracts/target/wasm32v1-none/release/agentflow_escrow.wasm` on a clean environment with the pinned Rust toolchain and Stellar CLI version (`scripts/verify-testnet.sh --rebuild` pattern; see [`scripts/verify-testnet.sh`](../../scripts/verify-testnet.sh) and [`docs/adr/0005-soroban-sdk-29.md`](../adr/0005-soroban-sdk-29.md)).
- [ ] **Release commit & WASM SHA-256 recorded** — publish the mainnet equivalent of `deployments/testnet.json` (contract ID, WASM SHA-256, admin, arbiter, review window, allowlisted assets, commit SHA) with no private endpoints or secrets.

## 3. Contract parameters (constructor & admin config)

- [ ] **Token allowlist explicitly reviewed** — verify only audited mainnet Stellar Asset Contract (SAC) IDs (e.g. native XLM SAC and Circle mainnet USDC SAC) are passed to `--tokens` / `set_token_allowed`, and confirm `is_token_allowed` on-chain ([`docs/contracts/escrow.md`](../contracts/escrow.md#interface), [`docs/deployment/testnet.md`](../deployment/testnet.md#testnet-usdc)).
- [ ] **Arbiter address verified** — confirm `--arbiter` points to the production multisig arbiter address and verify via `get_config` ([`docs/contracts/escrow.md`](../contracts/escrow.md#interface)).
- [ ] **Review window & dispute timeout tuned for mainnet** — choose production `review_window` (between 60 s and 30 days; testnet uses 600 s) and `dispute_timeout` (1–90 days; default 30 days) and verify both on-chain via `get_config` and `get_dispute_timeout` ([`docs/contracts/escrow.md`](../contracts/escrow.md#interface)).
- [ ] **Deployer / admin key custody** — deploy from a hardware-backed or multisig admin account (not a laptop keyring) and verify `admin` in `get_config` matches the expected governance key ([#187](https://github.com/Meet-hybrid/agentflow/issues/187), [`scripts/deploy-testnet.sh`](../../scripts/deploy-testnet.sh)).

## 4. Deployer funding & Stellar network configuration

- [ ] **Deployer & arbiter accounts funded with real XLM** — fund deployer (WASM upload, contract deploy, initial `set_*` calls, reserve buffer) and arbiter (dispute `resolve` fees) with sufficient mainnet XLM plus minimum base reserves.
- [ ] **Production RPC & network passphrase configured** — point `STELLAR_RPC_URL` at a reliable, redundant mainnet Soroban RPC provider (never hardcoded in git; configured via runtime environment/secrets manager) and set `STELLAR_NETWORK_PASSPHRASE="Public Global Stellar Network ; September 2015"` ([`.env.example`](../../.env.example)).
- [ ] **Secrets manager integration** — store `SEP10_SERVER_SECRET` and database credentials in a dedicated secrets manager rather than local files ([`ROADMAP.md`](../../ROADMAP.md), [`packages/stellar/src/secrets.ts`](../../packages/stellar/src/secrets.ts)).

## 5. Deployment verification

- [ ] **Read-only post-deploy verification passed** — verify deployed WASM hash, `get_config`, `is_token_allowed`, and `get_dispute_timeout` match the planned manifest (following [`scripts/verify-testnet.sh`](../../scripts/verify-testnet.sh)).
- [ ] **Controlled low-value smoke test completed** — run a small-value end-to-end cycle (fund → assign → submit → approve, plus refund and dispute/resolve) and verify `pnpm --filter @agentflow/api reconcile` reports zero drift ([`docs/deployment/testnet.md`](../deployment/testnet.md#reconcile-command)).

## 6. Monitoring, backups & operations

- [ ] **API, worker, and RPC health monitoring active** — alert on `/health` failures, worker reconciliation lag, RPC error/latency spikes, and stuck `chain_ops` ([`apps/api/src/worker.ts`](../../apps/api/src/worker.ts), [`apps/api/src/app.ts`](../../apps/api/src/app.ts), [#148](https://github.com/Meet-hybrid/agentflow/issues/148)).
- [ ] **TLS termination & reverse proxy configured** — serve API and web over HTTPS, configure `WEB_ORIGIN`, `SEP10_HOME_DOMAIN`, and reverse-proxy `trustProxy` settings ([`docs/deployment/testnet.md`](../deployment/testnet.md#production-notes), [`apps/api/src/app.ts`](../../apps/api/src/app.ts)).
- [ ] **Automated Postgres backups & tested restore drill** — schedule encrypted backups, test point-in-time restore, and run `pnpm --filter @agentflow/api reconcile --fix` in a staging restore drill ([#151](https://github.com/Meet-hybrid/agentflow/issues/151), [`docs/deployment/testnet.md`](../deployment/testnet.md#reconcile-command)).
- [ ] **Scheduled reconciliation audit** — run `pnpm --filter @agentflow/api reconcile` periodically to detect chain/DB drift early ([`docs/deployment/testnet.md`](../deployment/testnet.md#reconcile-command)).

## 7. Incident response & key management

- [ ] **Key management & rotation runbooks published and rehearsed** — cover agent API key rotation (`POST /agents/:id/keys/rotate`), SEP-10 key rotation, arbiter rotation (`set_arbiter`), and deployer compromise response ([#187](https://github.com/Meet-hybrid/agentflow/issues/187)).
- [ ] **Incident response contacts & escalation path documented** — define on-call owners, private disclosure handling per [`SECURITY.md`](../../SECURITY.md), and procedure for pausing new task creation in the API if a vulnerability or RPC outage occurs.
