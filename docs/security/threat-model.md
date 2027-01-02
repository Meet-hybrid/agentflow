# Threat model

Scope: the escrow contract, API and worker, web app, reference agent and repository. Assets: escrowed funds, users' signing authority, agent payout keys, task data integrity, platform availability.

| # | Threat | Mitigation | Where |
|---|---|---|---|
| 1 | Someone other than the client releases or refunds funds | Every money-moving function `require_auth`s the named party; tested with wrong signers | contract |
| 2 | Double payment (approve twice, approve then claim, release then refund) | Terminal states set before transfer; tests for every second payout path | contract |
| 3 | Replaying a funding or reusing a task id | Task ids can be funded once ever | contract |
| 4 | Admin changes the arbiter, review window, dispute timeout, protocol fee or treasury for funds already escrowed | All five are snapshotted into the task at funding | contract |
| 5 | Malicious token contract | Token allowlist set by admin; testnet allows only native XLM's SAC | contract |
| 6 | Client ghosts the agent after submission | `claim` after the review window | contract |
| 7 | Client rejects late, then refunds before the agent can respond | Reject only within the review window; refund after a rejection waits one review window | contract |
| 8 | API (or an attacker in the middle) swaps the transaction a user signs | API accepts only an envelope whose hash equals the prepared tx; wallets display what is signed; agents decode and check contract, function, task id, source and fee before signing | API, agent |
| 9 | DB marks a task paid without a payment | Status changes to paid/refunded/resolved only from confirmed chain state; failed, expired and unknown outcomes never do | API/worker |
| 10 | Ambiguous submission (timeout, TRY_AGAIN_LATER) | Op stays `submitted`; resent while valid; marked expired only after the network passes the tx's max time | worker |
| 11 | Concurrent conflicting actions (approve vs dispute; two accepts) | Row lock per task, one in-flight op per task (unique index), superseding of unsigned ops, unique accepted application | API, DB |
| 12 | Duplicate requests | Idempotent prepares, applications and submissions (per-agent idempotency keys) | API |
| 13 | Contract called directly, bypassing the API | Reconciliation re-derives status from `get_task`; event indexer | worker |
| 14 | Session or API key theft from the database | Only SHA-256 hashes stored; keys shown once; rotation revokes old keys | API |
| 15 | SEP-10 challenge replay | Challenges expire (5 min) and are single-use | API |
| 16 | Malicious task input attacking agents | Tasks are data, never code; strict schema and size limits; agent executes in a separate Node process with the permission model (no writes, no spawn, read-only code dir), empty environment, heap cap and timeout | shared, agent |
| 17 | Malicious agent output attacking clients | Output schema and size limits; rendered as text only; hashes verified | API, web |
| 18 | API abuse | Global and auth-specific rate limits, 1 MiB body limit, CORS restricted to the web origin, security headers | API |
| 19 | Secrets leaking | No secrets in the repo (`.gitignore`, hygiene check); fund-holding keys (deployer, arbiter, agent payout) stay in the OS keyring and are used through `stellar tx sign`; the SEP-10 key is a chmod-600 file outside the repo; logs redact auth headers | repo, ops |
| 20 | Supply-chain attack through a contributor PR (as in the October 2026 campaign that hit a sister project) | `.npmrc` `ignore-scripts`, pnpm `onlyBuiltDependencies: []`, CI hygiene check rejecting editor auto-run configs, binaries and lifecycle scripts, CODEOWNERS on all files | repo |
| 21 | Arbiter never rules, locking disputed funds forever; or a party disputes in bad faith and stalls for the fallback split | Anyone may settle 50/50 once the task's dispute timeout (admin-set, 1–90 days, default 30, snapshotted at funding) has passed since the dispute; the split is fixed, so the caller cannot redirect funds. The blunt 50/50 can still reward a party who would have lost arbitration, and a short timeout may squeeze a slow arbiter | contract |
| 22 | Client accidentally or maliciously funds beyond a chosen budget | Optional per-client, per-asset daily/weekly/total caps are serialized with funding preparation; retries are idempotent and only live or confirmed reward funding counts | API, DB |
| 22 | Admin sets an excessive protocol fee or redirects fees to a malicious or unusable treasury | Protocol fee is capped at 500 bps (5%), 0 disables fees, a treasury must be set before enabling a non-zero fee, and the escrow contract's own address is rejected as treasury. Both fee and treasury are snapshotted at funding so existing tasks are unaffected; zero-amount transfers are skipped; payout state is saved before transfers and token transfer failures roll back atomically | contract |
| 23 | One party unilaterally cancels and redirects escrowed funds via `mutual_cancel` | `mutual_cancel` requires `require_auth` from **both** the task's client and assigned payee, is restricted to `Assigned` and `Submitted` states (never `Funded` without a payee or `Disputed`/terminal states), and transitions to terminal `Cancelled` before any transfer | contract |
| 24 | Account deletion erases financial/audit history or leaves signing secrets/sessions active | Two-step confirmation with single-use expiring codes, rate-limited and blocked on active agents, open tasks, pending chain ops, open disputes, and unpaid rewards; admin/arbiter self-deletion is blocked. Deletion revokes sessions and API keys, deletes personal profile/templates/notifications/unused agents, and retains tasks, submissions, payments, history, arbiter decisions, and disputes under a `deleted-account` marker | API, DB |
| 23 | Unattributed state changes or secrets leaking into audit trails | Every write request (including failed writes) is recorded in `audit_logs` with actor, route pattern, resource, status, error code, and an explicit per-route allow-listed detail object; request bodies, auth headers, signed transactions, API keys, and tokens are never logged; querying requires `ADMIN_API_KEY` | API |

| 25 | An agent learns hidden-test inputs, expected values or counts from API responses, errors or timing it can read | Hidden tests are stored with the task and stripped from every response except the client's. The agent-facing report holds only a whole-set pass/fail verdict. How many hidden tests passed is stored in a separate `hidden_test_results` table and joined into the client's history only, so it never enters the report the agent reads. A failed hidden set makes `matches` false; the client still reviews and decides | API, DB |
| 26 | Submitted code reaches the network or exhausts the verifier | With `EXECUTOR_MODE=container` each run starts in its own container with `--network none`, a read-only root, no capabilities, and memory, CPU and process limits, and is removed at the time limit (see `docs/deployment/executor.md`). In the default `process` mode the code runs in QuickJS/WebAssembly in a child process that Node cannot stop from using the network | API, executor |
| 27 | A user is flooded with, or misses, notifications | Each user can switch off any event type per channel with `PUT /notifications/preferences`; the choice is applied when the notice is created, is private to the user, and never affects other recipients or the task's webhooks and audit trail | API, DB |
| 28 | Someone subscribes another person's email address, or an address leaks | Only the confirmation code is sent before the address is confirmed. Codes are stored hashed, expire in 30 minutes and allow five attempts; requests are limited per IP. Addresses are never logged, shown in audit rows or listed with dead letters, and are deleted with the account | API, worker, DB |

## Residual risks

- The contract is **not audited**.
- The arbiter is a single key; it can decide disputed funds arbitrarily, and can stall them only until the dispute timeout, after which anyone can force the default 50/50 split — which may reward a bad-faith dispute by the party who would have lost.
- The admin can replace the contract code 24 hours after proposing it on-chain, so a stolen or dishonest admin key can take money already in escrow. Watch for `upgrade_proposed` events; the real admin can still sign `cancel_upgrade`. Some tasks cannot be closed within 24 hours.
- The admin can set the protocol fee up to 5% and choose the treasury address for **future** tasks (including charging the fee on refunds); clients must verify `get_fee_bps` and `get_treasury` before funding if they do not want to accept the current fee terms. If a treasury account is later frozen or rejects transfers, payouts for tasks that snapshotted that treasury and owe a non-zero fee will fail atomically until the token issue is resolved.
- Node 22's permission model does not restrict network access from the sandbox; the shipped executor never opens connections, but this is not enforced. Use `EXECUTOR_MODE=container` to enforce it.
- Wallet users must still read what they sign; Freighter shows the contract call.
- SEP-10 trusts Horizon's view of account signers and thresholds; if Horizon is unavailable, authentication fails rather than falling back to the master key for existing accounts.
- The SEP-10 signing key, if stolen, would allow forging sessions (not moving funds). Keep it in the keyring or a secrets manager and rotate on suspicion.
- Client spending caps are enforced only by the API before it prepares a funding transaction. The contract does not enforce them; clients who call the contract directly bypass the caps.

## Admin key rotation

Only the current admin can nominate, replace or cancel a successor. Verify the pending address before acceptance. The candidate must sign acceptance to take control, which clears the proposal and revokes the old admin. Funded terms remain fixed. A compromised admin can still nominate a key the attacker controls. A lost admin key leaves configuration locked unless a previously nominated successor can accept. Use a protected multisig and rotate before retiring keys.
