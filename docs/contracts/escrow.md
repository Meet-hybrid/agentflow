# Escrow contract

Source: [`contracts/escrow/src/lib.rs`](../../contracts/escrow/src/lib.rs) · Tests: [`test.rs`](../../contracts/escrow/src/test.rs) (72 tests) and [`props.rs`](../../contracts/escrow/src/props.rs) (6 randomised properties, plus deterministic P5 harness tests) · SDK: `soroban-sdk 29.0.1`

The contract holds one client bounty per task id and releases it only through the paths below. It never judges whether work is correct: approval is an authorized signature, not a proof of quality. Work verification happens off-chain (see [architecture](../architecture/overview.md)).

> Not independently audited. Testnet only.

## State machine

```mermaid
stateDiagram-v2
  [*] --> Funded: fund (client)
  Funded --> Refunded: refund (client)
  Funded --> Assigned: assign(payee) (client, before deadline)
  Assigned --> Funded: abandon (payee)
  Assigned --> Submitted: submit(evidence) (payee, ≤ deadline)
  Submitted --> Assigned: reject (client, within review window)
  Submitted --> Funded: abandon (payee)
  Submitted --> Released: approve (client)
  Submitted --> Released: claim (payee, after review window)
  Assigned --> Refunded: refund (client, after deadline *)
  Assigned --> Disputed: dispute (client or payee)
  Submitted --> Disputed: dispute (client or payee)
  Assigned --> Cancelled: mutual_cancel(payee_bps) (client & payee)
  Submitted --> Cancelled: mutual_cancel(payee_bps) (client & payee)
  Disputed --> Resolved: resolve(payee_bps) (task's arbiter)
  Disputed --> Resolved: settle_dispute_after_timeout (anyone, after dispute timeout, 50/50)
```

\* After a rejection, refund also waits until the payee has had one full review window to dispute it.

## Interface

| Function | Signer | Effect |
|---|---|---|
| `__constructor(admin, arbiter, review_window, tokens)` | deployer (at deploy time) | Configuration; cannot be front-run |
| `fund(task_id, client, token, amount, deadline)` | client | Transfers `amount` into escrow; `task_id` can be funded once ever |
| `batch_fund(client, token, tasks)` | client (once) | Atomically funds 1–10 tasks in one token transfer; validates all inputs and writes all records before transferring |
| `assign(task_id, payee)` | client | Names the account to be paid |
| `submit(task_id, evidence)` | payee | Records the 32-byte submission digest; starts the review window |
| `reject(task_id)` | client | Back to Assigned; counts rejections |
| `approve(task_id)` | client | Pays the payee, minus any snapshotted protocol fee sent to the treasury |
| `claim(task_id)` | payee | Pays the payee once the review window has passed with no decision, minus any snapshotted fee |
| `abandon(task_id)` | payee | Withdraws; task returns to Funded |
| `refund(task_id)` | client | Returns funds (rules above), minus any snapshotted fee |
| `dispute(task_id, by)` | `by` (client or payee) | Freezes funds for the arbiter |
| `resolve(task_id, payee_bps)` | task's arbiter | Splits funds: `amount × bps / 10000` to payee, exact remainder to client; fee computed per side and sent separately to treasury |
| `settle_dispute_after_timeout(task_id)` | anyone (no signature) | Once the task's dispute timeout has passed since `dispute`, splits funds 50/50 with the same rounding and fee rules as `resolve` |
| `mutual_cancel(task_id, payee_bps)` | client **and** payee | Closes an `Assigned` or `Submitted` task by agreement, moving to `Cancelled` and splitting funds with `resolve` rounding and fee rules |
| `set_arbiter`, `set_review_window`, `set_dispute_timeout`, `set_treasury`, `set_fee_bps`, `set_token_allowed`, `migrate_tasks` | admin | Settings affect **future** tasks only; `migrate_tasks` upgrades a bounded batch (≤ 50) of legacy task records to the current schema version |
| `get_task`, `get_config`, `is_token_allowed`, `get_dispute_timeout`, `get_task_dispute_timeout`, `get_disputed_at`, `get_fee_bps`, `get_treasury`, `get_task_fee`, `get_task_payout`, `get_schema_version`, `get_task_version`, `bump` | anyone | Views; `bump` extends a task's storage TTL (including version, fee snapshot, and payout record) |

Limits: deadline within 90 days of funding; review window between 60 seconds and 30 days; dispute timeout between 1 and 90 days (in seconds), defaulting to 30 days when the admin has never set it; protocol fee between 0 and 500 basis points (0% to 5%), defaulting to 0 (disabled). A treasury address must be set before enabling a non-zero fee, and the escrow contract's own address cannot be set as the treasury.

## Authorization model

- Every state change calls `require_auth()` on exactly one address: the party named in the table. The one exception is `settle_dispute_after_timeout`, which needs no signature: after the timeout the 50/50 split is fixed by the contract, so the caller cannot gain or redirect funds, only pay the transaction fee.
- The arbiter, review window, dispute timeout, protocol fee and treasury are **copied into the task at funding time**. The admin can change them for future tasks but cannot change the rules for money already in escrow, and has no function that moves escrowed funds. The dispute timeout setting, each task's snapshot of it, the time a task entered `Disputed`, the treasury address, the protocol fee bps, each task's fee snapshot, and each task's final payout record live under their own storage keys rather than as `Config`/`Task` fields, so configuration and tasks stored before those settings existed keep loading; a task with no dispute-timeout snapshot uses the 30-day default, a task with no fee snapshot uses 0 bps and no treasury, and a task already disputed before dispute times were recorded has no start time, so it cannot use the timeout path and stays with the arbiter.
- Tokens must be on the allowlist (testnet deployment: native XLM's Stellar Asset Contract). This avoids arbitrary token contracts with surprising transfer behaviour.

## Safety properties (each covered by tests)

- **No double payment:** a payout moves the task to a terminal state and saves its payout record before any token transfer; any second approve/claim/refund/resolve/timeout settlement fails with `InvalidState`.
- **No replay:** a task id can only ever be funded once, even after it is refunded.
- **No unauthorized movement:** tests sign with every wrong party for each signature-gated money-moving function and assert failure with balances unchanged. The timeout settlement is the exception by design: it needs no signature, but only ever pays the fixed 50/50 split to the task's own client and payee (and any snapshotted protocol fee to the snapshotted treasury).
- **Exact splits:** `resolve` sends the remainder to the client, so no stroop is lost to rounding (tested with an odd amount and 33.33%). The timeout settlement uses the same rule at 5000 bps, so an odd amount gives the extra stroop to the client and a 1-stroop escrow pays the payee nothing.
- **Protocol fee conservation and rounding:** when a task snapshots a non-zero fee (capped at 500 bps / 5%), the fee is computed on each gross amount leaving escrow with floor division (`floor(gross × fee_bps / 10000)`), using overflow-safe arithmetic. For split payouts (`resolve` and timeout settlement), the fee is computed independently on each side's gross share, with each party receiving its exact remainder and the combined fee sent in a separate transfer to the snapshotted treasury. Tiny amounts round down so the treasury never takes more than its share, and zero-amount transfers are never attempted. Client, payee and treasury transfers always add up to the escrow.
- **Re-entrancy:** Soroban forbids re-entering a contract during its own execution; the contract also updates state and saves payout amounts before transferring.
- **Frozen disputes:** while Disputed, approve, claim, refund and abandon all fail.
- **Dispute timeout:** the arbiter may resolve at any point until the task is settled, including after the timeout if nobody has settled yet; from exactly `disputed_at + dispute_timeout` anyone may settle 50/50 instead. One second earlier the settlement fails with `DisputeTimeoutNotPassed`.

- **Storage schema versioning:** all task reads and writes go through the internal `storage` module. Fresh contracts initialize `DataKey::SchemaVersion` to `CURRENT_SCHEMA_VERSION` (`2`); unversioned legacy records read as `LEGACY_SCHEMA_VERSION` (`1`); version `0` fails with `InvalidTaskRecord`; versions newer than `CURRENT_SCHEMA_VERSION` fail with `UnsupportedSchemaVersion` on every entrypoint. The admin-only `migrate_tasks(task_ids)` validates the whole batch (max 50 IDs) before writing anything, skips already-current tasks, emits `TaskMigrated` per upgraded task and `TasksMigrated` summary, is idempotent, and never alters balances, task state, snapshots, deadlines, or evidence. See [ADR 0007](../adr/0007-escrow-storage-versioning.md) for the rules every future layout change must follow.

## Errors

`1 TaskExists · 2 TaskNotFound · 3 InvalidAmount · 4 TokenNotAllowed · 5 InvalidDeadline · 6 InvalidState · 7 DeadlinePassed · 8 DeadlineNotPassed · 9 ReviewWindowOpen · 10 InvalidBps · 11 NotParty · 12 InvalidPayee · 13 InvalidConfig · 14 ReviewWindowClosed · 15 DisputeTimeoutNotPassed · 16 TreasuryNotSet · 17 UnsupportedSchemaVersion · 18 InvalidTaskRecord`

## Events

All events have the event name as the first topic and the task id as the second (except `tasks_migrated`, which is a batch summary): `funded`, `assigned`, `submitted`, `rejected`, `abandoned`, `released` (with net `amount`, `fee_amount`, `treasury` when set, `by_timeout`), `refunded` (with net `amount`, `fee_amount`, `treasury` when set), `disputed`, `resolved` (with net `payee_amount` and `client_amount`, `fee_amount`, `treasury` when set, `payee_bps`, and `by_timeout` — `true` with `payee_bps` 5000 for a timeout settlement, `false` for an arbiter ruling), `task_migrated` (`from_version`, `to_version`), and `tasks_migrated` (`batch_size`, `migrated`, `skipped`, `to_version`). In Soroban `#[contractevent]` encoding, `treasury` is omitted from the event data map when `None` (no fee snapshot). The API's worker indexes them.

## Trust assumptions and known limitations

- **Arbiter:** a single address chosen by the deployment. It can split disputed funds arbitrarily within a dispute; it cannot touch undisputed tasks. If it never rules, anyone can settle the dispute 50/50 once the task's dispute timeout (default 30 days from the dispute) has passed, so funds no longer stay locked forever. The fallback is deliberately blunt: it ignores who was right, so a party who expects to lose arbitration gains by disputing and stalling until the timeout, and a short configured timeout may not give the arbiter time to rule. A multisig arbiter is on the roadmap.
- **Protocol fee and treasury:** the admin controls the fee rate (hard-capped at 500 bps / 5%) and the treasury address for **future** tasks only. Because both are snapshotted at funding, the admin cannot retroactively increase the fee or redirect fees for tasks already in escrow. However, users still trust the admin not to set a 5% fee or change the treasury to an undesired address for new tasks (clients should inspect `get_fee_bps` and `get_treasury` before funding). The contract applies fees on every payout path, including refunds, so cancelling a funded task while fees are enabled still incurs the snapshotted fee.
- **Client discretion:** a client can reject repeatedly within each review window until the deadline. The agent's remedy is a dispute; the reference agent disputes automatically when its output matches the platform's recomputation.
- **Ledger time:** deadlines use ledger close time, which validators set within protocol bounds.
- **Storage TTL:** task entries are extended on every write; long-idle tasks can be extended by anyone with `bump`.

## Build, test, deploy

```bash
cd contracts
cargo test --locked
cargo clippy --all-targets -- -D warnings
stellar contract build            # → target/wasm32v1-none/release/agentflow_escrow.wasm
bash ../scripts/deploy-testnet.sh # deploys with the native XLM SAC allowlisted
```

## Batch funding (`batch_fund`)

`batch_fund(client, token, tasks)` funds 1 to 10 tasks in a single transaction:
- **Single authorization:** `client.require_auth()` is checked once.
- **All-or-nothing validation:** checks schema version, batch size (`1..=10`), allowlisted token, valid review window, unique task IDs (both within the batch and against existing storage), positive rewards, and deadlines within 90 days before mutating storage or transferring tokens.
- **Write-before-transfer:** all task records and snapshots (`TaskDisputeTimeout`, `TaskFee`) are written before the single total token transfer (`sum(amounts)`). If the transfer fails, Soroban rolls back all writes.
- **Events & return value:** emits `batch_funded` per task with `batch_index` (`0..batch_size`) and `batch_size`, and returns the `Vec<BytesN<32>>` of funded task IDs.

## Mutual cancel (`mutual_cancel`)

`mutual_cancel(task_id, payee_bps)` closes an `Assigned` or `Submitted` task by mutual agreement:
- **Dual authorization:** both `task.client.require_auth()` and `payee.require_auth()` are required. Neither party can unilaterally force a split.
- **State guard:** allowed only in `Assigned` and `Submitted`; rejected in `Funded` (no payee), `Disputed`, `Released`, `Refunded`, `Resolved`, and `Cancelled`.
- **Split & terminal state:** uses the same rounding (`floor(amount * payee_bps / 10000)` to payee, exact remainder to client) and snapshotted protocol fee rules as `resolve`. Sets `TaskState::Cancelled` and saves `TaskPayout` before any token transfer, then emits `mutually_cancelled` with `payee_bps` and `state`.

## Resource and footprint budgets

[`budget_test.rs`](../../contracts/escrow/src/budget_test.rs) measures CPU instructions, memory bytes, read/write ledger entries, and bytes read/written for every public entrypoint using Soroban's `env.cost_estimate().resources()` and checks that repeated calls and crowded storage stay O(1) in task count.

Measured typical 1-task costs vs. Stellar Mainnet per-transaction limits (`100,000,000` CPU instructions, `41,943,040` memory bytes, `100` read entries, `50` write entries, `204,800` read bytes, `135,168` write bytes):

| Entrypoint | CPU instructions | Memory bytes | Read entries | Write entries | CPU margin under 100M |
|---|---|---|---|---|---|
| `fund` | ~383k | ~71k | 12 | 7 | >99.6% |
| `batch_fund(1)` | ~608k | ~145k | 11 | 7 | >99.3% |
| `batch_fund(10)` | ~3.14M | ~580k | 47 | 43 | >96.8% |
| `assign` / `submit` / `reject` / `abandon` | ~150k–184k | ~28k–36k | 5 | 3 | >99.8% |
| `approve` / `claim` / `refund` | ~561k–620k | ~99k–112k | 11–12 | 7 | >99.3% |
| `dispute` | ~244k | ~53k | 6 | 4 | >99.7% |
| `resolve` / `settle_dispute_after_timeout` | ~856k–865k | ~157k–158k | 12 | 7–8 | >99.1% |
| `mutual_cancel` | ~931k | ~188k | 14 | 9 | >99.0% |
| `migrate_tasks(1)` | ~241k | ~48k | 8 | 2 | >99.7% |
| `bump` | ~192k | ~33k | 7 | 0 | >99.8% |
| Views (`get_*`, `is_token_allowed`) | ~35k–92k | ~11k–16k | 1–4 | 0 | >99.9% |
