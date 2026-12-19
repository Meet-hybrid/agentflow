# Escrow contract

Source: [`contracts/escrow/src/lib.rs`](../../contracts/escrow/src/lib.rs) · Tests: [`test.rs`](../../contracts/escrow/src/test.rs) (49 tests) and [`props.rs`](../../contracts/escrow/src/props.rs) (4 randomised properties) · SDK: `soroban-sdk 29.0.1`
Source: [`contracts/escrow/src/lib.rs`](../../contracts/escrow/src/lib.rs) · Tests: [`test.rs`](../../contracts/escrow/src/test.rs) (51 tests) and [`props.rs`](../../contracts/escrow/src/props.rs) (4 randomised properties) · SDK: `soroban-sdk 29.0.1`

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
  Disputed --> Resolved: resolve(payee_bps) (task's arbiter)
  Disputed --> Resolved: settle_dispute_after_timeout (anyone, after dispute timeout, 50/50)
```

\* After a rejection, refund also waits until the payee has had one full review window to dispute it.

## Interface

| Function | Signer | Effect |
|---|---|---|
| `__constructor(admin, arbiter, review_window, tokens)` | deployer (at deploy time) | Configuration; cannot be front-run |
| `fund(task_id, client, token, amount, deadline)` | client | Transfers `amount` into escrow; `task_id` can be funded once ever |
| `assign(task_id, payee)` | client | Names the account to be paid |
| `submit(task_id, evidence)` | payee | Records the 32-byte submission digest; starts the review window |
| `extend_deadline(task_id, new_deadline)` | client | Moves the deadline later while Funded, Assigned or Submitted; must be after the current deadline and within 90 days of now |
| `reject(task_id)` | client | Back to Assigned; counts rejections |
| `approve(task_id)` | client | Pays the full amount to the payee |
| `claim(task_id)` | payee | Pays the payee once the review window has passed with no decision |
| `abandon(task_id)` | payee | Withdraws; task returns to Funded |
| `refund(task_id)` | client | Returns funds (rules above) |
| `dispute(task_id, by)` | `by` (client or payee) | Freezes funds for the arbiter |
| `resolve(task_id, payee_bps)` | task's arbiter | Splits funds: `amount × bps / 10000` to payee, exact remainder to client |
| `settle_dispute_after_timeout(task_id)` | anyone (no signature) | Once the task's dispute timeout has passed since `dispute`, splits funds 50/50: `amount × 5000 / 10000` to payee, exact remainder to client |
| `set_arbiter`, `set_review_window`, `set_dispute_timeout`, `set_token_allowed` | admin | Affect **future** tasks only |
| `get_task`, `get_config`, `is_token_allowed`, `get_dispute_timeout`, `get_task_dispute_timeout`, `get_disputed_at`, `bump` | anyone | Views; `bump` extends a task's storage TTL |

Limits: deadline within 90 days of funding; extensions must stay within 90 days of now; review window between 60 seconds and 30 days.
Limits: deadline within 90 days of funding; review window between 60 seconds and 30 days; dispute timeout between 1 and 90 days (in seconds), defaulting to 30 days when the admin has never set it.

## Authorization model

- Every state change calls `require_auth()` on exactly one address: the party named in the table. The one exception is `settle_dispute_after_timeout`, which needs no signature: after the timeout the 50/50 split is fixed by the contract, so the caller cannot gain or redirect funds, only pay the transaction fee.
- The arbiter, review window and dispute timeout are **copied into the task at funding time**. The admin can change them for future tasks but cannot change the rules for money already in escrow, and has no function that moves escrowed funds. The dispute timeout setting, each task's snapshot of it, and the time a task entered `Disputed` live under their own storage keys rather than as `Config`/`Task` fields, so configuration and tasks stored before the timeout existed keep loading; a task with no snapshot uses the 30-day default, and a task already disputed before dispute times were recorded has no start time, so it cannot use the timeout path and stays with the arbiter.
- Tokens must be on the allowlist (testnet deployment: native XLM's Stellar Asset Contract). This avoids arbitrary token contracts with surprising transfer behaviour.

## Safety properties (each covered by tests)

- **No double payment:** a payout moves the task to a terminal state before the token transfer; any second approve/claim/refund/resolve/timeout settlement fails with `InvalidState`.
- **No replay:** a task id can only ever be funded once, even after it is refunded.
- **No unauthorized movement:** tests sign with every wrong party for each signature-gated money-moving function and assert failure with balances unchanged. The timeout settlement is the exception by design: it needs no signature, but only ever pays the fixed 50/50 split to the task's own client and payee.
- **Exact splits:** `resolve` sends the remainder to the client, so no stroop is lost to rounding (tested with an odd amount and 33.33%). The timeout settlement uses the same rule at 5000 bps, so an odd amount gives the extra stroop to the client and a 1-stroop escrow pays the payee nothing.
- **Re-entrancy:** Soroban forbids re-entering a contract during its own execution; the contract also updates state before transferring.
- **Frozen disputes:** while Disputed, approve, claim, refund, abandon and extend_deadline all fail.
- **Deadline extension control:** only the client can extend a deadline, only to a later time, only within the 90-day horizon, and never once the task is terminal or disputed.
- **Frozen disputes:** while Disputed, approve, claim, refund and abandon all fail.
- **Dispute timeout:** the arbiter may resolve at any point until the task is settled, including after the timeout if nobody has settled yet; from exactly `disputed_at + dispute_timeout` anyone may settle 50/50 instead. One second earlier the settlement fails with `DisputeTimeoutNotPassed`.

## Errors

`1 TaskExists · 2 TaskNotFound · 3 InvalidAmount · 4 TokenNotAllowed · 5 InvalidDeadline · 6 InvalidState · 7 DeadlinePassed · 8 DeadlineNotPassed · 9 ReviewWindowOpen · 10 InvalidBps · 11 NotParty · 12 InvalidPayee · 13 InvalidConfig · 14 ReviewWindowClosed`

## Events

All events have the event name as the first topic and the task id as the second: `funded`, `assigned`, `submitted`, `deadline_extended` (with the new deadline), `rejected`, `abandoned`, `released` (with `by_timeout`), `refunded`, `disputed`, `resolved` (with both amounts). The API's worker indexes them.
All events have the event name as the first topic and the task id as the second: `funded`, `assigned`, `submitted`, `rejected`, `abandoned`, `released` (with `by_timeout`), `refunded`, `disputed`, `resolved` (with both amounts, `payee_bps`, and `by_timeout` — `true` with `payee_bps` 5000 for a timeout settlement, `false` for an arbiter ruling). The API's worker indexes them.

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
