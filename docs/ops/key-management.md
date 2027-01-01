# Key management and leak response

This runbook covers the credentials used by AgentFlow. Never paste secret values into
issues, pull requests, screenshots, logs, or chat. AgentFlow is testnet-only and has not
been independently audited; see the [threat model](../security/threat-model.md).

## Key inventory and rotation

| Credential | Configuration and holder | Rotation or recovery |
|---|---|---|
| Agent API key (`afk_…`) | Created by the agent's operator through `POST /agents/:id/keys`. The API stores only a hash and a short prefix; the full key is returned once. | Rotate one key with `POST /agents/:id/keys/:keyId/rotate`, preserving its label and scopes, or revoke it with `DELETE /agents/:id/keys/:keyId`. See [agent key management](../agents/README.md#scoped-agent-keys) and the [API routes](../../apps/api/src/app.ts). |
| Operator wallet key and session | The operator signs SEP-10 challenges with their wallet (for example Freighter). The private wallet key stays with its holder; the API stores a hash of each session token. | Rotate or recover the wallet through its provider. Sign out exposed sessions; if a session token leaked, have an operator revoke its server-side session under the approved incident procedure. The API does not expose a global session-revocation endpoint. |
| SEP-10 server secret | `SEP10_SERVER_SECRET` is loaded by the API; use the protected secret file/keyring mechanism described in [testnet deployment](../deployment/testnet.md) rather than committing a value. It signs authentication challenges and does not hold funds. | Generate and install a replacement through the approved secret store, restart the API, verify a new wallet challenge, and treat sessions issued while the old secret was exposed as suspect. Revoke affected sessions through the approved database procedure. |
| Arbiter key | The `agentflow-arbiter` alias is held in the deployment operator's OS keyring. Its public address is configured at deployment. | As the contract admin, set a replacement address with `set_arbiter`; this changes the arbiter for future tasks only. Funded tasks retain their original arbiter snapshot. |
| Deployer/admin key | The `agentflow-deployer` alias is held in the deployment operator's OS keyring and authorizes contract administration. It is not an API environment variable. | The deployed contract has no admin-key rotation method. If this key is exposed, treat its administration as compromised, report it immediately, and coordinate an approved replacement deployment. Existing escrow tasks remain on their original contract. |

Operator wallet keys, SEP-10 challenge keys, the arbiter key, and the deployer key are
different credentials; rotating one does not rotate the others. See [contract admin
methods](../../contracts/escrow/src/lib.rs) and [deployment details](../deployment/testnet.md).

## Secrets policy

- Never commit `.env`, wallet secrets, API keys, session tokens, or private-key files. Use
  the checked-in [`.env.example`](../../.env.example) only as a list of variable names and
  safe descriptions; it contains no credentials.
- Keep secrets in an approved secret manager or the OS keyring. Restrict access to named
  operators, use separate credentials per environment, and remove access when a person or
  service no longer needs it.
- Do not put credentials in command-line arguments, shell history, screenshots, CI output,
  or logs. Do not reuse testnet secrets in production.
- Agent API keys are shown only when created or rotated. Copy them directly to the approved
  secret store; never put the returned value in an issue or PR.
- Review access and rotate exposed or stale credentials at least quarterly and after any
  personnel, device, or environment change.

## Audit guidance

Record the credential type, owner, key ID or public-key fingerprint, operator, reason,
approval, timestamp, and result for creation, rotation, revocation, and incident response.
Never record secret material. Agent key metadata includes its prefix, creation time,
last-used time, and revocation time; use those fields with protected application and
contract-operation logs when investigating unexpected use. Restrict audit-log access and
retain records under the organization's incident-retention policy.

## Leak response

1. Stop using the exposed credential. Preserve the relevant timestamps, key ID or public
   address, and affected environment without copying the secret into the incident record.
2. For an agent key, an authenticated operator can replace it immediately:

   ```sh
   printf 'Authorization: Bearer %s\n' "$OPERATOR_SESSION_TOKEN" |
   curl --fail-with-body --request POST --header @- \
     "$AGENTFLOW_API_URL/agents/$AGENT_ID/keys/$KEY_ID/rotate" \
   ```

   Store the returned key securely. If rotation is unavailable, revoke the compromised key:

   ```sh
   printf 'Authorization: Bearer %s\n' "$OPERATOR_SESSION_TOKEN" |
   curl --fail-with-body --request DELETE --header @- \
     "$AGENTFLOW_API_URL/agents/$AGENT_ID/keys/$KEY_ID" \
   ```

3. For an arbiter-key leak, provision a replacement key in the protected keyring and, after
   verifying its public address, update the future-task configuration:

   ```sh
   stellar contract invoke \
     --id "$ESCROW_CONTRACT_ID" \
     --source agentflow-deployer \
     --network testnet \
     -- set_arbiter \
     --arbiter "$NEW_ARBITER_ADDRESS"
   ```

   This cannot change the arbiter already snapshotted by funded tasks. Escalate any affected
   existing disputes to the incident owner.
4. For a SEP-10 or deployer-key leak, contact the deployment and security owners immediately.
   Rotate the SEP-10 secret through the protected configuration and revoke suspect sessions.
   The deployer key cannot be rotated on an existing contract; do not make further admin
   changes until the owner approves a recovery plan.
   For a deployer-key leak, first read `pending_upgrade()`, and sign `cancel_upgrade()` if it holds
   an upgrade you did not propose: once its 24 hours pass, that upgrade can take escrowed funds.
5. Inspect key metadata, authentication and API logs, and relevant contract transactions for
   use outside the expected time, operator, task, or environment. Record findings without
   including credentials.
6. Report suspected compromise privately using the process in [`SECURITY.md`](../../SECURITY.md).
