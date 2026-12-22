# Mainnet migration and rollback runbook

Status — proposed. AgentFlow remains Testnet-only. A release lead records names,
UTC times, commit, image digests, migration versions, ledger numbers and evidence
links in a private change record. No approval or staging rehearsal is implied.

## Release gates

- [ ] Security lead accepts the [independent review](../contracts/audit-preparation.md),
      including closure or signed acceptance of all findings. Verify the exact WASM hash.
- [ ] Operations owner records a successful staging rollback using the procedure below.
- [ ] Product and release owners approve cutover, maintenance window, recovery objectives,
      funding limits, incident contacts and abort authority.
- [ ] Pin the API, worker and web images. Prepare a compatible fallback image and
      a fresh, isolated PostgreSQL database with tested backups and point-in-time recovery.
- [ ] Verify STELLAR_NETWORK_PASSPHRASE equals `Public Global Stellar Network ; September 2015`.
      Query getNetwork and getLatestLedger on STELLAR_RPC_URL and an independent fallback.
      Confirm both networks, advancing ledgers and retention for the recovery window.
- [ ] Review ESCROW_CONTRACT_ID, ARBITER_ADDRESS and ASSETS against the signed mainnet
      manifest. Verify token issuers, contract IDs and decimals independently.
- [ ] Set WEB_ORIGIN, SEP10_HOME_DOMAIN and the frontend API origin for production.
      Provision [Vault](../security/secrets-management.md) with fresh credentials.
      Separate deployer, admin and arbiter authority. Verify recovery access.

## Ordered cutover

1. Record Testnet's final ledger, reconcile without fixes and inventory outstanding tasks.
   Keep a separate Testnet recovery path for open obligations. Freeze exports, back up
   the database and artifact store, restore to isolation and compare counts and checksums.
2. Use the approved deployment process with the audited WASM and reviewed constructor
   arguments (admin, arbiter, review_window and tokens). Read get_config, token allowlist,
   fee, treasury and dispute timeout back from chain. Capture transaction and code hashes.
   Abort if any read differs. Never reuse Testnet contract or token IDs.
3. Run `pnpm --filter @agentflow/api run migrate` against the new database. Start with
   empty tasks, chain operations, cursor, events, sessions and API keys. Import only
   approved public metadata after validating ownership and unique IDs. Compare counts
   and checksums against the export manifest. Require fresh wallet authentication.
4. Start the API behind restricted ingress with RUN_WORKER=0 and one standalone worker.
   Keep public writes closed. Check GET /health, /config, and both [metrics endpoints](metrics-and-tracing.md).
   Compare network, escrowContractId, arbiter and assets with the signed manifest.
5. Test challenge/token exchange, confirm the worker advances its cursor and run
   `pnpm --filter @agentflow/api reconcile --start-ledger N` from the deployment ledger.
   Investigate every discrepancy before enabling writes. Any funded canary requires
   separate owner approval and an explicit spending cap. Verify receipts and balances.
6. Open traffic gradually. Watch failed submissions, outstanding operations, ledger
   lag and auth failures. Release lead records the final go/no-go decision.

## Abort and staging rehearsal

Rehearse on isolated staging with test funds. Record pre-change balances, operation
hashes and cursor. Exercise both an empty cutover and an in-flight transaction.
Inject a config mismatch and verify the release operator stops promotion.

1. On a wrong network, inconsistent balance, sustained reconciliation failure or
   broken auth, close new writes at ingress. Preserve logs, submitted hashes and
   a database snapshot. Stop signing and submission jobs. Drain workers before replacement.
2. Restore the previous compatible image and configuration on the **same network**.
   Before any live activity a clean snapshot restore is possible. After submissions,
   preserve newer rows and reconcile every ambiguous hash against RPC before any resend.
   Use an isolated restore for comparison. Prefer a forward migration for schema repair.
3. Contract calls cannot be undone by switching images. Keep servicing funded tasks
   at their original contract. Escalate contract faults to the security lead. Require
   a separate reviewed migration for a replacement contract.
4. Restart one worker. Repeat health, config, auth and reconciliation checks. Verify
   unchanged balances, no duplicate settlements, cursor progress and no unexplained
   differences. Record elapsed time, recovery point, logs and reviewer sign-off.
   Keep traffic restricted until the release owner approves reopening.
