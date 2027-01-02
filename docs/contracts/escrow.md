# Escrow contract

Source: [`contracts/escrow/src/lib.rs`](../../contracts/escrow/src/lib.rs) · Tests: [`test.rs`](../../contracts/escrow/src/test.rs) (80 tests) and [`props.rs`](../../contracts/escrow/src/props.rs) (6 randomised properties, plus deterministic P5 harness tests) · SDK: `soroban-sdk 29.0.1`

The contract holds one client bounty per task id and releases it only through the paths below. It never judges whether work is correct: approval is an authorized signature, not a proof of quality. Work verification happens off-chain (see [architecture](../architecture/overview.md)).

> Not independently audited. Testnet only.

## State machine

```mermaid
stateDiagram-v2
  [*] --> Funded: fund (client)
  Funded --> Refunded: refund (client)
  Funded --> Funded: top_up(amount) (client, before deadline)
  Funded --> Assigned: assign(payee) (client, before deadline)
  Assigned --> Funded: abandon (payee)
  Assigned --> Submitted: submit(evidence) (payee, ≤ deadline)
  Funded --> Funded: extend_deadline(new_deadline) (client)
  Assigned --> Assigned: extend_deadline(new_deadline) (client)
  Submitted --> Submitted: extend_deadline(new_deadline) (client)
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
| `top_up(task_id, amount)` | client | Funded tasks only, before the deadline: transfers `amount` more of the task's token into escrow and raises the reward; every later payout uses the new total |
| `assign(task_id, payee)` | client | Names the account to be paid |
| `submit(task_id, evidence)` | payee | Records the 32-byte submission digest; starts the review window |
| `extend_deadline(task_id, new_deadline)` | client | Moves the deadline later while Funded, Assigned or Submitted; must be after the current deadline and within 90 days of now |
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
| `pause()`, `unpause()` | admin | Stop or resume new work: while paused, `fund`, `top_up`, `assign` and `submit` fail with `Paused`; every other call keeps working (see below) |
| `propose_upgrade(wasm_hash)`, `execute_upgrade()`, `cancel_upgrade()` | admin | Replace the contract code, at least 24 hours after proposing it ([upgrades](#upgrading-the-contract)) |
| `get_task`, `pending_upgrade`, `get_config` (includes `paused`), `is_token_allowed`, `get_dispute_timeout`, `get_task_dispute_timeout`, `get_disputed_at`, `get_fee_bps`, `get_treasury`, `get_task_fee`, `get_task_payout`, `get_schema_version`, `get_task_version`, `bump` | anyone | Views; `bump` extends a task's storage TTL (including version, fee snapshot, and payout record) |
| `get_tasks(task_ids)` | anyone | Returns one optional task per ID in input order, without extending TTL |

Limits: deadline within 90 days of funding; extensions must stay within 90 days of now; review window between 60 seconds and 30 days; dispute timeout between 1 and 90 days (in seconds), defaulting to 30 days when the admin has never set it; protocol fee between 0 and 500 basis points (0% to 5%), defaulting to 0 (disabled). A treasury address must be set before enabling a non-zero fee, and the escrow contract's own address cannot be set as the treasury.

`get_tasks` accepts at most `MAX_TASKS_PER_LOOKUP` (25) IDs. Larger batches return
`BatchTooLarge` (27). Missing IDs return `None` in their corresponding positions.
The API also supports `POST /tasks/sync` with an `{"ids": [...]}` body containing
up to 25 task UUIDs. Results preserve input order and report individual failures.

## Authorization model

- Every state change calls `require_auth()` on exactly one address: the party named in the table. The one exception is `settle_dispute_after_timeout`, which needs no signature: after the timeout the 50/50 split is fixed by the contract, so the caller cannot gain or redirect funds, only pay the transaction fee.
- The arbiter, review window, dispute timeout, protocol fee and treasury are **copied into the task at funding time**. The admin can change them for future tasks but not for money already in escrow, and has no function that moves escrowed funds. The exception is a [contract upgrade](#upgrading-the-contract), which can change any rule after 24 hours. The dispute timeout setting, each task's snapshot of it, the time a task entered `Disputed`, the treasury address, the protocol fee bps, each task's fee snapshot, and each task's final payout record live under their own storage keys rather than as `Config`/`Task` fields, so configuration and tasks stored before those settings existed keep loading; a task with no dispute-timeout snapshot uses the 30-day default, a task with no fee snapshot uses 0 bps and no treasury, and a task already disputed before dispute times were recorded has no start time, so it cannot use the timeout path and stays with the arbiter.
- Tokens must be on the allowlist (testnet deployment: native XLM's Stellar Asset Contract). This avoids arbitrary token contracts with surprising transfer behaviour.

## Safety properties (each covered by tests)

- **No double payment:** a payout moves the task to a terminal state and saves its payout record before any token transfer; any second approve/claim/refund/resolve/timeout settlement fails with `InvalidState`.
- **Top-ups are paid out in full:** a top-up only works while the task is Funded (nobody assigned) and before its deadline, needs a positive amount, and rejects a total that would overflow. Refund, approve, claim, resolve and the timeout settlement all pay out the raised total (less any protocol fee), and the property test checks after every random call that the contract holds exactly the sum of open tasks' amounts.
- **No replay:** a task id can only ever be funded once, even after it is refunded.
- **No unauthorized movement:** tests sign with every wrong party for each signature-gated money-moving function and assert failure with balances unchanged. The timeout settlement is the exception by design: it needs no signature, but only ever pays the fixed 50/50 split to the task's own client and payee (and any snapshotted protocol fee to the snapshotted treasury).
- **Exact splits:** `resolve` sends the remainder to the client, so no stroop is lost to rounding (tested with an odd amount and 33.33%). The timeout settlement uses the same rule at 5000 bps, so an odd amount gives the extra stroop to the client and a 1-stroop escrow pays the payee nothing.
- **Protocol fee conservation and rounding:** when a task snapshots a non-zero fee (capped at 500 bps / 5%), the fee is computed on each gross amount leaving escrow with floor division (`floor(gross × fee_bps / 10000)`), using overflow-safe arithmetic. For split payouts (`resolve` and timeout settlement), the fee is computed independently on each side's gross share, with each party receiving its exact remainder and the combined fee sent in a separate transfer to the snapshotted treasury. Tiny amounts round down so the treasury never takes more than its share, and zero-amount transfers are never attempted. Client, payee and treasury transfers always add up to the escrow.
- **Re-entrancy:** Soroban forbids re-entering a contract during its own execution; the contract also updates state and saves payout amounts before transferring.
- **Pause never traps funds:** while the admin has paused the contract, only `fund`, `top_up`, `assign` and `submit` (and `batch_fund`, `fund_milestones` and `submit_milestone`) are blocked, so no new work starts. `refund`, `approve`, `claim`, `reject`, `abandon`, `dispute`, `resolve`, `settle_dispute_after_timeout`, `bump` and the admin setters all keep working, so every escrowed task can still be paid out or returned. The pause flag lives under its own storage key rather than as a stored `Config` field, so configuration stored before the pause existed keeps loading; `get_config` adds it to the configuration it reports.
- **Frozen disputes:** while Disputed, approve, claim, refund, abandon and extend_deadline all fail.
- **Deadline extension control:** only the client can extend a deadline, only to a later time, only within the 90-day horizon, and never once the task is terminal or disputed.
- **Dispute timeout:** the arbiter may resolve at any point until the task is settled, including after the timeout if nobody has settled yet; from exactly `disputed_at + dispute_timeout` anyone may settle 50/50 instead. One second earlier the settlement fails with `DisputeTimeoutNotPassed`.

- **Storage schema versioning:** all task reads and writes go through the internal `storage` module. Fresh contracts initialize `DataKey::SchemaVersion` to `CURRENT_SCHEMA_VERSION` (`2`); unversioned legacy records read as `LEGACY_SCHEMA_VERSION` (`1`); version `0` fails with `InvalidTaskRecord`; versions newer than `CURRENT_SCHEMA_VERSION` fail with `UnsupportedSchemaVersion` on every entrypoint. The admin-only `migrate_tasks(task_ids)` validates the whole batch (max 50 IDs) before writing anything, skips already-current tasks, emits `TaskMigrated` per upgraded task and `TasksMigrated` summary, is idempotent, and never alters balances, task state, snapshots, deadlines, or evidence. See [ADR 0007](../adr/0007-escrow-storage-versioning.md) for the rules every future layout change must follow.

## Errors

`1 TaskExists · 2 TaskNotFound · 3 InvalidAmount · 4 TokenNotAllowed · 5 InvalidDeadline · 6 InvalidState · 7 DeadlinePassed · 8 DeadlineNotPassed · 9 ReviewWindowOpen · 10 InvalidBps · 11 NotParty · 12 InvalidPayee · 13 InvalidConfig · 14 ReviewWindowClosed · 15 DisputeTimeoutNotPassed · 16 TreasuryNotSet · 17 UnsupportedSchemaVersion · 18 InvalidTaskRecord · 19 NoPendingAdmin · 20 InvalidAdmin · 21 InvalidSchedule · 22 InvalidMilestoneState · 23 InvalidMilestoneIndex · 24 Paused · 25 UpgradeNotProposed · 26 UpgradeTooEarly · 27 BatchTooLarge`

## Ledger lifetime and restoration

At 17,280 ledgers per day, task writes and permissionless `bump(id)` extend the task to 120 days when at most 30 days remain. Above the threshold a bump leaves expiry unchanged. It also checks each existing version, fee, dispute timeout, dispute timestamp and payout entry independently. An unknown ID returns `TaskNotFound`.

Config and the token allowlist share the contract instance lifetime. Reading `get_config` (including configuration access during funding) renews it under the same threshold rule. Token checks and task bumps do not renew it. An ordinary task read does not extend the task.

TTL zero is the last live ledger. On the next ledger the SDK test host restores archived persistent and instance entries on access with the minimum persistent lifetime. Restoration preserves data. Network transactions may need restoration resources. For a day-90 submission followed by 30 days of review and 90 days of dispute, bump the task and read config at dispute time to keep snapshots and instance live through resolution.

## Events

All events have the event name as the first topic and the task id as the second (except `tasks_migrated`, which is a batch summary): `funded`, `reward_increased` (the `amount` added and the new `total`), `assigned`, `submitted`, `deadline_extended` (with the new deadline), `rejected`, `abandoned`, `released` (with net `amount`, `fee_amount`, `treasury` when set, `by_timeout`), `refunded` (with net `amount`, `fee_amount`, `treasury` when set), `disputed`, `resolved` (with net `payee_amount` and `client_amount`, `fee_amount`, `treasury` when set, `payee_bps`, and `by_timeout` — `true` with `payee_bps` 5000 for a timeout settlement, `false` for an arbiter ruling), `task_migrated` (`from_version`, `to_version`), and `tasks_migrated` (`batch_size`, `migrated`, `skipped`, `to_version`). In Soroban `#[contractevent]` encoding, `treasury` is omitted from the event data map when `None` (no fee snapshot). The API's worker indexes them. The admin events `contract_paused` and `contract_unpaused` carry only the admin's address, with no task id.

The checked-in [event schema snapshot](../../contracts/escrow/event-schema.json) records each
event's topics and payload fields; contract tests compare emitted events against exact expected
topics and payload maps.

## Trust assumptions and known limitations

- **Arbiter:** a single address chosen by the deployment. It can split disputed funds arbitrarily within a dispute; it cannot touch undisputed tasks. If it never rules, anyone can settle the dispute 50/50 once the task's dispute timeout (default 30 days from the dispute) has passed, so funds no longer stay locked forever. The fallback is deliberately blunt: it ignores who was right, so a party who expects to lose arbitration gains by disputing and stalling until the timeout, and a short configured timeout may not give the arbiter time to rule. A multisig arbiter is on the roadmap.
- **Upgrades:** the admin can replace the code 24 hours after proposing it. New code could move money already in escrow, and some tasks cannot be closed within 24 hours, so users trust the admin with every deposit.
- **Protocol fee and treasury:** the admin controls the fee rate (hard-capped at 500 bps / 5%) and the treasury address for **future** tasks only. Because both are snapshotted at funding, the admin cannot retroactively increase the fee or redirect fees for tasks already in escrow. However, users still trust the admin not to set a 5% fee or change the treasury to an undesired address for new tasks (clients should inspect `get_fee_bps` and `get_treasury` before funding). The contract applies fees on every payout path, including refunds, so cancelling a funded task while fees are enabled still incurs the snapshotted fee.
- **Client discretion:** a client can reject repeatedly within each review window until the deadline. The agent's remedy is a dispute; the reference agent disputes automatically when its output matches the platform's recomputation.
- **Ledger time:** deadlines use ledger close time, which validators set within protocol bounds.
- **Storage TTL:** writes check the renewal threshold. Anyone can call `bump` on long-idle tasks.

## Build, test, deploy

```bash
cd contracts
cargo test --locked
cargo clippy --all-targets -- -D warnings
stellar contract build            # → target/wasm32v1-none/release/agentflow_escrow.wasm
bash ../scripts/deploy-testnet.sh # deploys with the native XLM SAC allowlisted
```

## Property-based invariants (`contracts/escrow/src/props.rs`)

- **P2–P6**: Differential model equivalence across random sequences, config isolation for funded tasks, exact time-limit boundaries, seeded deterministic runs, and storage migration equivalence.
- **P7 (`p7_fee_and_payout_conservation_under_arbitrary_bps`)**: Across arbitrary positive rewards, protocol `fee_bps`, dispute `split_bps`, and terminal resolution paths (`approve`, `resolve`, `settle_dispute_after_timeout`), `held() == 0` and total token balances (`client + payee + treasury`) are strictly conserved.
- **P8 (`p8_unauthorized_and_duplicate_ops_never_mutate_state`)**: Duplicate funding and unauthorized `refund`/`approve` calls fail cleanly without mutating balances, `held()`, or task state.

## Required signatures

The constructor runs once during deployment. Views require no signature.

| Entrypoint | Required signer |
| --- | --- |
| `set_arbiter`, `set_review_window`, `set_dispute_timeout`, `set_token_allowed`, `set_treasury`, `set_fee_bps`, `pause`, `unpause`, `propose_admin`, `cancel_admin_transfer`, `migrate_tasks` | Current admin |
| `accept_admin` | Pending admin |
| `mutual_cancel` | Stored client and assigned payee, both |
| `fund`, `batch_fund`, `fund_milestones` | Named client, including the nested token transfer |
| `top_up`, `extend_deadline`, `assign`, `refund`, `approve`, `reject`, `approve_milestone`, `reject_milestone` | Stored client |
| `submit`, `claim`, `abandon`, `submit_milestone`, `claim_milestone` | Assigned payee |
| `dispute` | The named caller, who must be the client or assigned payee |
| `resolve` | Arbiter recorded at funding |
| `bump`, `settle_dispute_after_timeout` | Anyone. Settlement requires an expired dispute timeout. |

## Transferring administration

The current admin signs `propose_admin(address)`. The address must differ from the admin and escrow contract. A new proposal replaces the sole candidate shown by `pending_admin()`. Only the current admin can change configuration, replace the proposal or call `cancel_admin_transfer()`. Only the candidate can sign `accept_admin()`. Acceptance immediately transfers all rights. Both acceptance and cancellation clear the proposal. Without a proposal either operation returns `NoPendingAdmin`. Invalid targets return `InvalidAdmin`.

The events are `admin_proposed`, `admin_cancelled` and `admin_accepted`. Existing tasks keep all funding snapshots. Arrange a handoff while the current key is available. Losing it without a usable pending candidate locks administration.

## Upgrading the contract

1. Upload the new WASM to the network, then sign `propose_upgrade(wasm_hash)`. Proposing again replaces the hash and restarts the 24 hours.
2. Anyone can read the waiting hash and its `executable_at` time with `pending_upgrade()`.
3. Once that time has passed, sign `execute_upgrade()`. Before it, the call returns `UpgradeTooEarly`. The contract ID, balances and tasks stay the same.

`cancel_upgrade()` drops the proposal. Without one, cancelling or executing returns `UpgradeNotProposed`. The events are `upgrade_proposed`, `upgrade_executed` and `upgrade_cancelled`. A waiting proposal survives an admin handoff, so the new admin should check `pending_upgrade()`.

## Staged payments

Call `fund_milestones(task_id, client, token, amount, terms)` with one to ten
(amount, Unix deadline) pairs. Each amount must be positive and their sum must
equal the deposit. Every deadline must be in the future and at most 90 days
away. The client signs the deposit and token transfer. The allowlist, task ID
namespace, fee, treasury, review window, arbiter and timeout follow `fund`.

The client calls `assign` once before the earliest deadline. One payee handles
all stages in any order. The schedule is fixed. Single-payment submission,
top-ups, abandonment and deadline extension are unavailable for staged tasks.

| Call | Signer and effect |
| --- | --- |
| `submit_milestone(id, index, evidence)` | The payee submits a hash up to and including that stage's deadline. |
| `reject_milestone(id, index)` | The client clears evidence before the review window closes. The payee can resubmit by the original deadline. |
| `approve_milestone(id, index)` | The client releases a pending submission. |
| `claim_milestone(id, index)` | The payee releases a pending submission at or after the review boundary. |

`get_schedule(id)` returns zero-based stages with evidence, state, rejection
history and timestamps. Its `paid_total` counts gross releases, including fees.
Each release deducts the snapshotted fee and records state before transferring
tokens. The parent stays assigned until the last stage pays. Each affected
stage emits `milestone_changed` with task ID, index and updated stage.
Invalid terms, indices and transitions return `InvalidSchedule`,
`InvalidMilestoneIndex` and `InvalidMilestoneState` respectively.

Either party may call `dispute` to freeze every unpaid stage. The original
arbiter calls `resolve` to split only the remaining balance in basis points.
The usual permissionless timeout settlement applies. The client may call
`refund` before assignment or after every unpaid deadline passes, provided
no submission is pending and each latest rejection has had a full review
window. Released stages never change. The terminal payout record covers the
remaining balance, separately from the stage releases.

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
- **Milestone tasks:** splits only the unpaid balance; paid stages stay paid.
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
