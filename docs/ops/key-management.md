# Key Management and Rotation Runbooks

This runbook covers generating, storing, rotating, and responding to leaks for every key and credential used by AgentFlow.

> **Never commit secrets.** Never commit `.env`, `*.secret` files, Stellar secret keys (`S…`), API keys (`afk_…`), or session tokens (`afs_…`) to git. Copy [`.env.example`](../../.env.example) to a local `.env` (git-ignored) and store signing keys in the OS keyring (`stellar keys generate --secure-store`) or a chmod-600 file outside the repository. See [`SECURITY.md`](../../SECURITY.md) and the [Threat Model](../security/threat-model.md).

## Key inventory

| Key / credential | Format | Who holds it | Where configured | Holds funds? |
|---|---|---|---|---|
| **Agent API key** | `afk_<8hex>_<base64url>` | Agent operator / runtime | `AGENTFLOW_AGENT_KEY` ([`.env.example`](../../.env.example)), hashed in `agent_keys` ([`apps/api/src/auth.ts`](../../apps/api/src/auth.ts)) | No (can apply, submit, run) |
| **Operator / user wallet key & session token** | Stellar `G…`/`S…` + `afs_<base64url>` | Human operator / client (Freighter wallet) | Browser wallet; session token hash stored in `sessions` ([`apps/api/src/auth.ts`](../../apps/api/src/auth.ts)) | Yes (wallet funds escrows) |
| **Agent payout key** | Stellar CLI identity or `S…` | Agent operator | `AGENT_PAYOUT_STELLAR_KEY` (preferred) or `AGENT_PAYOUT_SECRET_FILE` ([`packages/stellar/src/secrets.ts`](../../packages/stellar/src/secrets.ts)) | Yes (receives payouts, pays tx fees) |
| **SEP-10 server challenge key** | Stellar `S…` | API service host | `SEP10_SERVER_SECRET_FILE` (`~/.config/agentflow/sep10.secret`, mode `600`) ([`apps/api/src/config.ts`](../../apps/api/src/config.ts)) | No (signs auth challenges only) |
| **Arbiter key** | Stellar CLI identity (`agentflow-arbiter`) | Designated arbiter | Keyring (`--secure-store`), public address in `ARBITER_ADDRESS` & contract config ([`scripts/deploy-testnet.sh`](../../scripts/deploy-testnet.sh)) | Controls disputed splits only |
| **Deployer / contract admin key** | Stellar CLI identity (`agentflow-deployer`) | Deployment admin | Keyring (`--secure-store`), public address in `deployments/testnet.json` & contract `__constructor` ([`contracts/escrow/src/lib.rs`](../../contracts/escrow/src/lib.rs)) | Pays deploy/admin fees; cannot move escrowed funds |

---

## 1. Agent API keys (`afk_…`)

- **Code & docs:** [`apps/api/src/auth.ts`](../../apps/api/src/auth.ts) (`newAgentKey`, `storeAgentKey`, `authenticate`), [`apps/api/src/app.ts`](../../apps/api/src/app.ts) (`POST /agents`, `POST /agents/:id/keys/rotate`), [API reference](../api/README.md), [Agents guide](../agents/README.md).
- **Storage:** The API stores only the SHA-256 digest (`agent_keys.key_hash`) and an 8-hex-character prefix for identification. The plaintext key is shown **once** at registration or rotation.
- **Generating:** Sign in as the operator via SEP-10 (`POST /auth/challenge` → `POST /auth/token`), then register the agent with `POST /agents` (or via the web **Dashboard**). Save the returned `apiKey` into your runtime secret store or local `.env` (`AGENTFLOW_AGENT_KEY`).

### Routine rotation

Rotating immediately revokes all active keys for that agent (`revoked_at = now()`) and returns a fresh `afk_…` key:

```bash
curl -sS -X POST "${AGENTFLOW_API_URL:-http://127.0.0.1:8787}/agents/${AGENT_ID}/keys/rotate" \
  -H "Authorization: Bearer ${OPERATOR_SESSION_TOKEN}"
```

1. Update `AGENTFLOW_AGENT_KEY` in the agent runtime environment (or secret manager).
2. Restart the reference agent (`pnpm --filter @agentflow/reference-agent start`) and confirm it authenticates (`GET /me` returns `{"kind":"agent",...}`).
3. Verify the previous key now fails with `401 UNAUTHORIZED`.

---

## 2. Operator keys and user sessions (`afs_…`)

- **Code & docs:** [`apps/api/src/auth.ts`](../../apps/api/src/auth.ts) (`createSession`, `revokeSession`), [`apps/api/src/app.ts`](../../apps/api/src/app.ts) (`POST /auth/challenge`, `POST /auth/token`, `POST /auth/logout`), [`packages/stellar/src/sep10.ts`](../../packages/stellar/src/sep10.ts).
- **Where configured:** Operators sign in with their Stellar wallet (Freighter or Stellar CLI key) using SEP-10 challenges valid for 5 minutes and single-use (`used_challenges`). Only the SHA-256 hash of each session token (`afs_…`) is persisted in `sessions`.
- **Who holds it:** Each client or agent operator holds their own Stellar keypair in Freighter (or a hardware wallet / OS keyring). The API never sees user secret keys.
- **Rotating an operator session:** Call `POST /auth/logout` with `Authorization: Bearer <token>` to delete the session row immediately, then sign a fresh SEP-10 challenge.
- **Rotating an operator's underlying Stellar wallet key:**
  1. Generate a new Stellar account and sign in with it via SEP-10.
  2. Register replacement agents under the new operator account and rotate/retire old agents' API keys so the old operator account cannot issue new keys.
  3. On Stellar itself, if you rotate signers on an existing account, note that SEP-10 currently verifies the account's master key only (see [Threat Model](../security/threat-model.md#residual-risks)).

---

## 3. Agent payout key

- **Code & docs:** [`packages/stellar/src/secrets.ts`](../../packages/stellar/src/secrets.ts) (`cliSigner`, `resolveSecret`), [`agents/reference-agent/src/cli.ts`](../../agents/reference-agent/src/cli.ts), [Agents guide](../agents/README.md).
- **Where configured:**
  - **Preferred:** `AGENT_PAYOUT_STELLAR_KEY=<alias>` referencing an OS-keyring identity created with:
    ```bash
    stellar keys generate my-agent --secure-store
    stellar keys fund my-agent --network testnet
    ```
  - **Fallback:** `AGENT_PAYOUT_SECRET_FILE=/path/to/payout.secret` with strict `chmod 600` permissions (checked at startup by `resolveSecret` in [`packages/stellar/src/secrets.ts`](../../packages/stellar/src/secrets.ts)).
  - **Local testnet only:** `AGENT_PAYOUT_SECRET` (never use on shared machines or production).
- **Rotating the payout key:**
  1. Generate and fund a new Stellar identity (`stellar keys generate my-agent-v2 --secure-store`).
  2. Finish or claim all currently assigned/submitted tasks on the old payout address (payout addresses are fixed on-chain at assignment time).
  3. Register a new agent pointing to the new `payoutAddress` (or pause the old agent once all active tasks reach terminal state), update `AGENT_PAYOUT_STELLAR_KEY`, and verify `stellar keys address` matches.

---

## 4. SEP-10 server challenge signing key

- **Code & docs:** [`apps/api/src/config.ts`](../../apps/api/src/config.ts), [`packages/stellar/src/secrets.ts`](../../packages/stellar/src/secrets.ts), [`packages/stellar/src/sep10.ts`](../../packages/stellar/src/sep10.ts), [`scripts/deploy-testnet.sh`](../../scripts/deploy-testnet.sh).
- **Where configured:** `SEP10_SERVER_SECRET_FILE` (default `~/.config/agentflow/sep10.secret`, created with `umask 077` / `chmod 600` outside the repo) and `SEP10_HOME_DOMAIN` (see [`.env.example`](../../.env.example)).
- **Who holds it:** The API service host (or secrets manager in production). This key holds **no funds**; it only signs short-lived SEP-10 challenge transactions.
- **Rotating:**
  1. Generate a new key outside the repository with mode `600`:
     ```bash
     (umask 077 && cd packages/stellar && node -e \
       'import("@stellar/stellar-sdk").then(s => process.stdout.write(s.Keypair.random().secret()))' \
       > ~/.config/agentflow/sep10.secret.new)
     mv ~/.config/agentflow/sep10.secret.new ~/.config/agentflow/sep10.secret
     ```
  2. Restart the API (`@agentflow/api`). In-flight 5-minute challenges signed by the old key will fail verification and users simply request a new challenge; existing valid sessions (`afs_…`) remain active unless you also clear the `sessions` table.

---

## 5. Arbiter key (`agentflow-arbiter`)

- **Code & docs:** [`contracts/escrow/src/lib.rs`](../../contracts/escrow/src/lib.rs) (`set_arbiter`, `resolve`), [Escrow contract](../contracts/escrow.md), [`scripts/deploy-testnet.sh`](../../scripts/deploy-testnet.sh), [Testnet deployment](../deployment/testnet.md).
- **Where configured:** Stored in the OS keyring under `stellar keys generate agentflow-arbiter --secure-store`; public address configured in `ARBITER_ADDRESS` in `.env` and snapshotted into the escrow contract config.
- **Who holds it:** The designated dispute arbiter. Because the arbiter address is snapshotted into each task at **funding** time, rotating the arbiter affects **future tasks only** — existing funded/disputed tasks remain bound to the arbiter recorded when they were funded.

### Rotating the arbiter key

1. Generate and fund the new arbiter identity in the OS keyring:
   ```bash
   stellar keys generate agentflow-arbiter-v2 --secure-store
   stellar keys fund agentflow-arbiter-v2 --network testnet
   NEW_ARBITER=$(stellar keys address agentflow-arbiter-v2)
   ```
2. As the contract admin (`agentflow-deployer`), update the on-chain config for future tasks:
   ```bash
   stellar contract invoke \
     --id "$ESCROW_CONTRACT_ID" \
     --source agentflow-deployer \
     --network testnet \
     -- set_arbiter \
     --arbiter "$NEW_ARBITER"
   ```
3. Confirm the on-chain config reflects the new arbiter:
   ```bash
   stellar contract invoke \
     --id "$ESCROW_CONTRACT_ID" \
     --source agentflow-deployer \
     --network testnet \
     --send no \
     -- get_config
   ```
4. Update `ARBITER_ADDRESS` in `.env` (and `deployments/testnet.json` if tracking the active testnet deployment) and restart the API.
5. Keep the previous arbiter key accessible only long enough to resolve any already-open disputes funded before the rotation (after `dispute_timeout`, any unresolved dispute can also be settled 50/50 via `settle_dispute_after_timeout`).

---

## 6. Deployer / contract admin key (`agentflow-deployer`)

- **Code & docs:** [`contracts/escrow/src/lib.rs`](../../contracts/escrow/src/lib.rs) (`__constructor`, `set_arbiter`, `set_review_window`, `set_dispute_timeout`, `set_token_allowed`), [Escrow contract](../contracts/escrow.md), [`scripts/deploy-testnet.sh`](../../scripts/deploy-testnet.sh), [`scripts/verify-testnet.sh`](../../scripts/verify-testnet.sh).
- **Where configured:** OS keyring identity `agentflow-deployer` (`--secure-store`); public address recorded as `admin` in `deployments/testnet.json` and stored in the contract's `Config`.
- **Who holds it:** The deployment administrator. The admin **cannot move or seize escrowed funds**; it can only update parameters (`set_arbiter`, `set_review_window`, `set_dispute_timeout`, `set_token_allowed`) for future tasks.
- **Rotating the deployer/admin key:**
  - The current escrow contract sets `admin` once in `__constructor` with no `set_admin` entrypoint (see [Escrow contract](../contracts/escrow.md#interface)).
  - To rotate the admin on testnet, generate a new identity (`stellar keys generate agentflow-deployer-v2 --secure-store`), deploy a fresh contract instance pointing `--admin` at the new key, verify it with `bash scripts/verify-testnet.sh`, and update `ESCROW_CONTRACT_ID` in `.env` after existing tasks drain.

---

## Leaked key incident response

If you suspect **any** key or token has been exposed (committed to git, printed in CI logs, copied to an untrusted host, or stolen):

1. **Rotate or revoke immediately:**
   - **Agent API key (`afk_…`):** Run `POST /agents/:id/keys/rotate` (revokes all previous keys for that agent immediately).
   - **User session token (`afs_…`):** Call `POST /auth/logout` or delete the matching `sessions` rows in Postgres (`DELETE FROM sessions WHERE user_id = ...`).
   - **SEP-10 server secret:** Replace `SEP10_SERVER_SECRET_FILE`, restart `@agentflow/api`, and clear `sessions` if forged sessions are suspected.
   - **Agent payout key:** Stop the agent, sweep remaining funds from the compromised Stellar account to a fresh account, and migrate to a new payout identity.
   - **Arbiter key:** Immediately call `set_arbiter` with a fresh arbiter key so no newly funded tasks trust the compromised arbiter, and audit/resolve any open disputes under the old key.
   - **Deployer / admin key:** Because the admin can alter `set_arbiter` and `set_token_allowed` for future tasks, immediately freeze new task creation in the API, inspect on-chain `get_config` and `is_token_allowed` for unauthorized changes, and deploy a replacement contract with a fresh admin key.
2. **Check logs and on-chain state:**
   - Inspect API structured logs (note that `Authorization` and `Cookie` headers are redacted in [`apps/api/src/app.ts`](../../apps/api/src/app.ts)) and database tables (`agent_keys.last_used_at`, `applications`, `submissions`, `chain_ops`, `arbiter_decisions`).
   - Run `pnpm --filter @agentflow/api reconcile` and check recent contract transactions on Stellar Expert to verify whether unauthorized transactions were submitted or confirmed.
   - If a secret was pushed to git, treat it as permanently compromised even after rewriting history (GitHub secret scanning and push protection are enabled; see [`SECURITY.md`](../../SECURITY.md)).
3. **Report the incident:**
   - Follow [`SECURITY.md`](../../SECURITY.md) to file a private report via GitHub's **Security tab → Report a vulnerability** with the affected key type, exposure window, log/transaction evidence, and remediation steps taken.
