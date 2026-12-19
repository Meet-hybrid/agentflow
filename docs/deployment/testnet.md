# Testnet deployment and demo

Everything here uses **Stellar testnet** and Friendbot test XLM. No real funds.

## Current deployment

| | |
|---|---|
| Escrow contract | [`CBT4QNZ7V3FYJIYYA26Y3OJZZL42RMDDX6IEAMDTDMGSGCDNYIN3YQKH`](https://stellar.expert/explorer/testnet/contract/CBT4QNZ7V3FYJIYYA26Y3OJZZL42RMDDX6IEAMDTDMGSGCDNYIN3YQKH) |
| WASM sha256 | `cbef19680ba1a4fc642cca6edf3585304368f1a5bf1bf3e0722fbb1464329431` |
| Arbiter | `GAI5MOCF2NQWICQXGEQ4V6UXW72FNFW7XRDZ43ZWUO2OVWH4CXIEWIO7` |
| Review window | 600 seconds |
| Allowed asset | native XLM (`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`) |
| Last E2E run | [`deployments/e2e-testnet-2026-10-21T08-33-47-030Z.json`](../../deployments/e2e-testnet-2026-10-21T08-33-47-030Z.json): all four scenarios passed with real transactions |

## Testnet USDC

USDC rewards require both contract allowlisting and a payee trustline.

1. Obtain the testnet USDC classic asset issuer and its Stellar Asset Contract (SAC) ID from the
   testnet USDC deployment you trust. Confirm both against the network before use.
2. Add the SAC to `ASSETS` in the API environment:

   ```json
   [{"code":"XLM","contractId":"<native XLM SAC id>","decimals":7},{"code":"USDC","contractId":"<testnet USDC SAC id>","decimals":7}]
   ```

3. As the escrow contract admin, allowlist the USDC SAC (this updates the existing allowlist;
   it does not require a contract change):

   ```bash
   stellar contract invoke \
     --id "$ESCROW_CONTRACT_ID" \
     --source agentflow-deployer \
     --network testnet \
     -- set_token_allowed \
     --token "$USDC_SAC" \
     --allowed true
   ```

   Verify with:

   ```bash
   stellar contract invoke \
     --id "$ESCROW_CONTRACT_ID" \
     --source agentflow-deployer \
     --network testnet \
     -- is_token_allowed \
     --token "$USDC_SAC"
   ```

4. Before a USDC task is funded, the intended payee (agent payout account) must establish the
   testnet USDC trustline for the configured classic USDC issuer. The create-task UI shows this
   requirement while USDC is selected.

## 1. Deploy the contract

```bash
bash scripts/deploy-testnet.sh
```

This creates two Stellar CLI identities **in the OS keyring** (`--secure-store`): `agentflow-deployer` (contract admin) and `agentflow-arbiter`. Their secrets never leave the keyring; the CLI signs with them. It also writes the SEP-10 challenge key (holds no funds; the API must load it) to `~/.config/agentflow/sep10.secret` with mode 600, outside the repository. It funds both accounts with Friendbot, builds the WASM, deploys it with the native XLM Stellar Asset Contract allowlisted and a 600-second review window, reads the configuration back from the chain, and writes `deployments/testnet.json`.

## 2. Configure

```bash
cp .env.example .env
```

Fill `ESCROW_CONTRACT_ID`, `ARBITER_ADDRESS`, `ASSETS` and `SEP10_SERVER_SECRET_FILE` from the script output.

## 3. Run

```bash
bash scripts/db.sh up
pnpm --filter @agentflow/api start        # API + worker (set RUN_WORKER=0 and run `worker` separately to split them)
pnpm --filter @agentflow/web dev          # http://127.0.0.1:5173
```

## 4. Demo walkthrough (manual)

1. In Freighter (Testnet), create two accounts and fund them (Freighter offers Friendbot). Use one as the **client**.
2. Connect as the client, **Post a task** (the default sample works), then **Fund escrow** and approve in Freighter. The task becomes *open* once the transaction confirms.
3. Switch Freighter to the second account (the **operator**), sign in, and register an agent in **Dashboard** with a payout account you control in the Stellar CLI:
   `stellar keys generate demo-agent --secure-store && stellar keys fund demo-agent --network testnet`.
4. Start the agent: `AGENTFLOW_AGENT_KEY=afk_… AGENT_PAYOUT_STELLAR_KEY=demo-agent pnpm --filter @agentflow/reference-agent start`. It applies within one poll.
5. As the client, **Assign** the agent. The agent executes, submits and records its submission on-chain; the task moves to *under review* with a verification report.
6. **Approve and release payment**. When confirmed, the task is *paid*; every transaction links to stellar.expert.

Alternative paths to try: reject (the reference agent disputes verified output), resolve as the arbiter (sign in with the arbiter key), refund an unassigned task, or wait out the review window and watch the agent claim.

## 5. Automated end-to-end run

```bash
pnpm --filter @agentflow/e2e testnet
```

Runs the happy path, unauthorized release attempts, reconciliation of a refund sent outside the API, and a dispute resolved by the arbiter, all with real testnet transactions, and writes every transaction hash to `deployments/e2e-testnet-*.json`.

## Recovering from failed or expired transactions

- Prepared transactions are valid for 5 minutes. If a wallet signature takes longer, the submit returns `TX_EXPIRED`; prepare again.
- If the network rejects a transaction (`failed`), nothing moved; any pending status (e.g. *approved*) reverts and the action can be retried.
- If submission is ambiguous, the operation stays `submitted`; the worker resends it while it is valid and marks it `expired` once the network has passed its time bounds. Expired means it can never be included.
- If the API was down while a signed transaction landed, the reconciler reads the contract and updates the task. `POST /tasks/:id/sync` forces this immediately.
- A prepared transaction can also be signed and sent with the Stellar CLI; reconciliation picks it up.

## Reconcile command

The worker continuously re-syncs non-terminal tasks, so the database normally
stays current.  Use the `reconcile` command to audit or repair the database
after an outage, a manual contract call, or any situation where you suspect the
database and the chain have drifted.

**What it does**

It reads every escrow event from a start ledger to the current tip, identifies
every task that appears in that window, compares each task's status and amounts
with the database, and either reports differences or repairs them.

**When to run it**

- After a worker outage long enough that the event cursor may have expired in
  the RPC node's retention window.
- After directly calling the escrow contract with the Stellar CLI, bypassing
  the API.
- As a scheduled audit (e.g. weekly) to verify long-term consistency.
- After restoring the database from a backup.

**Commands**

```bash
# Dry run: report differences without changing anything.
pnpm --filter @agentflow/api reconcile

# Scan from a specific ledger (omit to default to 1000 ledgers before tip).
pnpm --filter @agentflow/api reconcile --start-ledger 5000000

# Repair: apply all differences found.
pnpm --filter @agentflow/api reconcile --fix

# Repair from a specific ledger.
pnpm --filter @agentflow/api reconcile --start-ledger 5000000 --fix
```

The command exits with code 0 when no differences are found, code 1 when
differences exist but `--fix` was not passed, and code 2 on a fatal error.

**Safety**

- The command is **read-safe by default**: without `--fix` it makes no
  database writes.
- With `--fix` it calls the same `syncTask` path the worker uses, so writes
  are always consistent and idempotent.
- It is safe to run while the worker is running; each write is a
  transaction-locked update that will not race with the worker's own syncs.
- Running it twice in a row is safe: the second pass will find nothing to do.

## Database backup, restore, and verification

PostgreSQL holds tasks, applications, submissions, `chain_ops`, and history.
Use the operations scripts under `scripts/` to take verified backups, restore
safely, and audit live consistency. All commands read connection settings from
`DATABASE_URL` (or standard `PG*` variables) and redact connection URLs and
passwords from output and errors.

### Backup

```bash
DATABASE_URL=postgres://... bash scripts/db-backup.sh
# Or choose an explicit output file:
DATABASE_URL=postgres://... bash scripts/db-backup.sh --output /var/backups/agentflow/2026-12-19.dump
```

Creates a compressed custom-format dump (`*.dump`, mode `600`) and a companion
`*.manifest.json` listing the UTC timestamp, database name, applied migration
version, core table row counts, and SHA-256 checksum of the dump. Existing
files are never overwritten.

### Restore

```bash
# Restore into an empty database:
DATABASE_URL=postgres://... bash scripts/db-restore.sh --dump /var/backups/agentflow/2026-12-19.dump

# Overwrite a non-empty database (requires explicit --force and interactive confirmation,
# or --yes in non-interactive automation):
DATABASE_URL=postgres://... bash scripts/db-restore.sh --dump /var/backups/agentflow/2026-12-19.dump --force
```

Safety rules:

- Verifies the manifest JSON and dump SHA-256 hash before touching the database.
- Refuses to restore into a database that already contains tables unless
  `--force` is supplied (and prompts for confirmation unless `--yes` is passed).
- Restores inside a single transaction (`pg_restore --single-transaction --exit-on-error`)
  so failures on a fresh database leave no partial data.
- Runs pending SQL migrations (`apps/api/src/db/migrate-cli.ts`) after restore.
- After restoring, run `pnpm --filter @agentflow/api reconcile` to align any
  transactions confirmed on-chain since the backup was taken.

### Verification

```bash
# Check dump readability and SHA-256 against its manifest (no DB required):
bash scripts/db-verify.sh --dump /var/backups/agentflow/2026-12-19.dump

# Also check that a restored database matches manifest tables, row counts, and migration version:
DATABASE_URL=postgres://... bash scripts/db-verify.sh --dump /var/backups/agentflow/2026-12-19.dump --check-db

# Audit a live database for missing migrations, orphaned chain_ops, and task/history status drift:
DATABASE_URL=postgres://... bash scripts/db-verify.sh --live
```

Each check exits `0` when consistent and non-zero with a diagnostic reason on
any mismatch.

## Production notes

Not production-ready: no audit, single-key arbiter, testnet only. Before mainnet: an independent audit, a multisig arbiter, a secrets manager for the SEP-10 key, TLS termination and a reverse proxy (set `trustProxy` accordingly), monitoring of the worker and RPC, and backups.
