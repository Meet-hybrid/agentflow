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

To take the deployer and arbiter keys from AWS Secrets Manager instead, set
`SECRETS_PROVIDER=aws-secrets-manager` and the IDs listed in
[secrets management](../security/secrets-management.md).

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

## Database backup and restore

Set `DATABASE_URL` in the operator shell through your approved secret-injection
method; do not put credentials in command arguments, logs, or shell history.

```bash
bash scripts/db-backup.sh ./backups/agentflow-testnet.dump
bash scripts/db-verify.sh ./backups/agentflow-testnet.dump
```

The backup command refuses to overwrite a dump or its `.manifest`. The manifest
records the UTC timestamp, source database, applied migration, per-table row
counts, and SHA-256. Verification checks the archive is readable, its hash
matches, and the selected database has the recorded migration and table counts.
Store the dump and manifest together in protected storage.

To check a running database without a dump, use live mode:

```bash
bash scripts/db-verify.sh --live
```

It only reads. It reports missing migrations, chain operations whose task is gone
or that are still `submitted` an hour after they expired, and tasks whose status
disagrees with their latest history event. It exits non-zero if it finds any.

Use `pg_dump` and `pg_restore` no newer than the Postgres server. The scripts
refuse newer ones, whose dumps an older server cannot restore cleanly.

Restore into a freshly provisioned, empty database by setting `DATABASE_URL` to
that database, then:

```bash
bash scripts/db-restore.sh ./backups/agentflow-testnet.dump
bash scripts/db-verify.sh ./backups/agentflow-testnet.dump
```

Restore checks the manifest hash before contacting Postgres, restores in one
transaction, applies pending migrations, and requires confirmation. A database
with existing tables is refused unless `--force` is provided; force also asks
for confirmation and replaces objects in the archive. `--yes` suppresses the
prompt only for an explicitly controlled automation or test harness. Neither
command deletes backups or a database.

To test the scripts, point them at a disposable Postgres server. The test creates
and removes its own databases:

```bash
AGENTFLOW_DB_TOOLS_TEST_ADMIN_URL=postgres://agentflow:agentflow-dev@127.0.0.1:55432/agentflow_test \
  bash scripts/test-db-tools.sh
```

Never use production credentials or a production database for tool tests.

## 4. Demo walkthrough (manual)

1. In Freighter (Testnet), create two accounts and fund them (Freighter offers Friendbot). Use one as the **client**.
2. Connect as the client, **Post a task** (the default sample works), then **Fund escrow** and approve in Freighter. The task becomes *open* once the transaction confirms.
3. Switch Freighter to the second account (the **operator**), sign in, and register an agent in **Dashboard** with a payout account you control in the Stellar CLI:
   `stellar keys generate demo-agent --secure-store && stellar keys fund demo-agent --network testnet`.
4. Provision the registered agent API key and payout signing key in AWS Secrets
   Manager, configure their `AWS_SECRET_ID_AGENTFLOW_AGENT_KEY` and
   `AWS_SECRET_ID_AGENT_PAYOUT_SECRET` identifiers, then start with
   `SECRETS_PROVIDER=aws-secrets-manager pnpm --filter @agentflow/reference-agent start`.
   The agent loads both values at startup and applies within one poll.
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

## Production notes

Not production-ready: no audit, single-key arbiter, testnet only. Before mainnet: an independent audit, a multisig arbiter, a secrets manager for the SEP-10 key, TLS termination and a reverse proxy (set `trustProxy` accordingly), monitoring of the worker and RPC, and backups.
