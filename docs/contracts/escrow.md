# Escrow contract

Source: [`contracts/escrow/src/lib.rs`](../../contracts/escrow/src/lib.rs) · Tests: [`test.rs`](../../contracts/escrow/src/test.rs), [`props.rs`](../../contracts/escrow/src/props.rs), and [`budget_test.rs`](../../contracts/escrow/src/budget_test.rs) · SDK: `soroban-sdk 29.0.1`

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
| `fund_batch(client, token, tasks)` | client (once) | Atomically escrows 1–10 tasks sharing `client` and `token` in one token transfer; validates all inputs and writes all tasks before transferring |
| `assign(task_id, payee)` | client | Names the account to be paid |
| `submit(task_id, evidence)` | payee | Records the 32-byte submission digest; starts the review window |
| `reject(task_id)` | client | Back to Assigned; counts rejections |
| `approve(task_id)` | client | Pays the full amount to the payee |
| `claim(task_id)` | payee | Pays the payee once the review window has passed with no decision |
| `abandon(task_id)` | payee | Withdraws; task returns to Funded |
| `refund(task_id)` | client | Returns funds (rules above) |
| `dispute(task_id, by)` | `by` (client or payee) | Freezes funds for the arbiter |
| `mutual_cancel(task_id, payee_bps)` | client **and** payee | Closes an `Assigned` or `Submitted` task by agreement, moving to `Cancelled` before splitting `amount × bps / 10000` to payee and exact remainder to client |
| `resolve(task_id, payee_bps)` | task's arbiter | Splits funds: `amount × bps / 10000` to payee, exact remainder to client |
| `settle_dispute_after_timeout(task_id)` | anyone (no signature) | Once the task's dispute timeout has passed since `dispute`, splits funds 50/50: `amount × 5000 / 10000` to payee, exact remainder to client |
| `set_arbiter`, `set_review_window`, `set_dispute_timeout`, `set_token_allowed` | admin | Affect **future** tasks only |
| `get_task`, `get_config`, `is_token_allowed`, `get_dispute_timeout`, `get_task_dispute_timeout`, `get_disputed_at`, `bump` | anyone | Views; `bump` extends a task's storage TTL |

Limits: deadline within 90 days of funding; review window between 60 seconds and 30 days; dispute timeout between 1 and 90 days (in seconds), defaulting to 30 days when the admin has never set it; `fund_batch` accepts 1 to 10 tasks (`MAX_BATCH_FUND`).

## Authorization model

- Every state change calls `require_auth()` on the party named in the table. Two entrypoints differ by design: `mutual_cancel` requires **both** the client and the payee to sign (`require_auth()` on both) because it closes an active task and splits funds without arbiter involvement; `settle_dispute_after_timeout` needs no signature because after the timeout the 50/50 split is fixed by the contract, so the caller cannot gain or redirect funds, only pay the transaction fee.
- `fund_batch` requires the client's authorization once for the whole batch. All inputs (batch size 1–10, unique and unused task ids, positive amounts, valid deadlines, allowed token) are validated before any storage write or token transfer; all task records are written before the single total token transfer, so a failed transfer rolls back the entire batch.
- The arbiter, review window and dispute timeout are **copied into the task at funding time**. The admin can change them for future tasks but cannot change the rules for money already in escrow, and has no function that moves escrowed funds. The dispute timeout setting, each task's snapshot of it, and the time a task entered `Disputed` live under their own storage keys rather than as `Config`/`Task` fields, so configuration and tasks stored before the timeout existed keep loading; a task with no snapshot uses the 30-day default, and a task already disputed before dispute times were recorded has no start time, so it cannot use the timeout path and stays with the arbiter.
- Tokens must be on the allowlist (testnet deployment: native XLM's Stellar Asset Contract). This avoids arbitrary token contracts with surprising transfer behaviour.

## Safety properties (each covered by tests)

- **No double payment:** a payout moves the task to a terminal state before the token transfer; any second approve/claim/refund/resolve/timeout settlement fails with `InvalidState`.
- **No replay:** a task id can only ever be funded once, even after it is refunded.
- **No unauthorized movement:** tests sign with every wrong party for each signature-gated money-moving function and assert failure with balances unchanged. The timeout settlement is the exception by design: it needs no signature, but only ever pays the fixed 50/50 split to the task's own client and payee.
- **Exact splits:** `resolve` sends the remainder to the client, so no stroop is lost to rounding (tested with an odd amount and 33.33%). The timeout settlement uses the same rule at 5000 bps, so an odd amount gives the extra stroop to the client and a 1-stroop escrow pays the payee nothing.
- **Re-entrancy:** Soroban forbids re-entering a contract during its own execution; the contract also updates state before transferring.
- **Frozen disputes:** while Disputed, approve, claim, refund and abandon all fail.
- **Dispute timeout:** the arbiter may resolve at any point until the task is settled, including after the timeout if nobody has settled yet; from exactly `disputed_at + dispute_timeout` anyone may settle 50/50 instead. One second earlier the settlement fails with `DisputeTimeoutNotPassed`.

## Errors

`1 TaskExists · 2 TaskNotFound · 3 InvalidAmount · 4 TokenNotAllowed · 5 InvalidDeadline · 6 InvalidState · 7 DeadlinePassed · 8 DeadlineNotPassed · 9 ReviewWindowOpen · 10 InvalidBps · 11 NotParty · 12 InvalidPayee · 13 InvalidConfig · 14 ReviewWindowClosed · 15 DisputeTimeoutNotPassed · 16 InvalidBatchSize`

## Events

All events have the event name as the first topic and the task id as the second: `funded`, `batch_funded` (with `batch_index` and `batch_size`), `assigned`, `submitted`, `rejected`, `abandoned`, `released` (with `by_timeout`), `refunded`, `disputed`, `resolved` (with both amounts, `payee_bps`, and `by_timeout` — `true` with `payee_bps` 5000 for a timeout settlement, `false` for an arbiter ruling), `mutual_cancelled` (with both amounts, `payee_bps`, and terminal `state`). The API's worker indexes them.

## Resource and footprint budgets

[`budget_test.rs`](../../contracts/escrow/src/budget_test.rs) measures CPU instructions, memory bytes, read/write ledger entries, and read/write bytes for every public entrypoint and asserts each stays below Soroban's per-transaction network limits (`100M` CPU, `40 MiB` memory, `40` read entries, `25` write entries, `200 KB` read bytes, `65 KB` write bytes) with O(1) per-task storage access:

| Entrypoint | CPU | Memory (B) | Read entries | Write entries | Write bytes | Margin under network limits |
|---|---:|---:|---:|---:|---:|---|
| `fund` | 403,545 | 175,225 | 10 | 5 | 1,224 | >99% CPU/mem, 75% read, 80% write |
| `fund_batch` (10 tasks, max) | 1,859,669 | 696,130 | 28 | 23 | 7,560 | >98% CPU/mem, 30% read, 8% write |
| `assign` / `submit` / `reject` / `abandon` | 138k–154k | 74k–79k | 4 | 2 | 628–700 | >99% CPU/mem, 90% read, 92% write |
| `approve` / `claim` / `refund` | 358k–367k | 154k–159k | 7–8 | 4 | 1,076–1,148 | >99% CPU/mem, 80% read, 84% write |
| `dispute` | 209,669 | 101,525 | 5 | 3 | 808 | >99% CPU/mem, 87% read, 88% write |
| `resolve` / `settle_dispute_after_timeout` | 574k–593k | 206k–214k | 8 | 4–5 | 1,264–1,336 | >99% CPU/mem, 80% read, 80% write |
| `mutual_cancel` | 633,839 | 227,242 | 10 | 6 | 1,408 | >99% CPU/mem, 75% read, 76% write |
| Views & `bump` | 46k–122k | 30k–78k | 1–4 | 0 | 0 | >99% CPU/mem, ≥90% read, 100% write |

## Trust assumptions and known limitations

- **Arbiter:** a single address chosen by the deployment. It can split disputed funds arbitrarily within a dispute; it cannot touch undisputed tasks. If it never rules, anyone can settle the dispute 50/50 once the task's dispute timeout (default 30 days from the dispute) has passed, so funds no longer stay locked forever. The fallback is deliberately blunt: it ignores who was right, so a party who expects to lose arbitration gains by disputing and stalling until the timeout, and a short configured timeout may not give the arbiter time to rule. A multisig arbiter is on the roadmap.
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
