# Secrets Manager Integration & Operator Key Rotation

AgentFlow API loads operator keys (`SEP10_SERVER_SECRET`) and service credentials (`DATABASE_URL`) through `apps/api/src/secrets.ts` (`loadConfigWithSecrets`) instead of relying on plaintext `.env` files in production.

## Supported Providers

Select a provider via `SECRETS_PROVIDER`:

| Provider | Value | Required Environment Variables |
|---|---|---|
| HashiCorp Vault (KV v2) | `vault` | `VAULT_ADDR`, `VAULT_TOKEN` (optional `VAULT_KV_MOUNT`, `VAULT_NAMESPACE`) |
| AWS Secrets Manager | `aws` | `AWS_REGION` (optional `AWS_SECRETS_ENDPOINT` for VPC/proxy) |
| GCP Secret Manager | `gcp` | `GCP_PROJECT_ID`, `GCP_SECRET_ACCESS_TOKEN` |
| Local dev fallback | `env` | `SEP10_SERVER_SECRET` or `SEP10_SERVER_SECRET_FILE` (blocked when `NODE_ENV=production` unless `ALLOW_ENV_SECRETS_IN_PRODUCTION=1`) |

Map secret references using:
- `SEP10_SERVER_SECRET_REF` (e.g. `agentflow/prod/sep10#value` for Vault or `prod/agentflow#sep10` for AWS)
- `DATABASE_URL_SECRET_REF` (optional; falls back to `DATABASE_URL` when unset)

## Least-Privilege Access

`loadConfigWithSecrets` constructs `SecretsManager` with an explicit allowlist containing only the secret references required by the API process. Any attempt to read an unlisted secret raises `SECRET_ACCESS_DENIED` and writes a `secret.access_denied` audit entry.

## Zero-Downtime Rotation Procedure

1. Generate a new Stellar keypair for SEP-10 challenge signing (remember: this key only signs SEP-10 challenges and never holds funds).
2. Write the new secret as the next version in Vault, AWS Secrets Manager, or GCP Secret Manager.
3. Send `SIGHUP` to the running API process (or call `sep10Keyring.rotate()`):
   ```bash
   kill -HUP <agentflow-api-pid>
   ```
4. Immediately upon rotation:
   - `/auth/challenge` signs new challenges with the new active version (`v2`).
   - `/auth/token` accepts challenges signed by either `v2` or `v1` for the configured grace window (`rotationGraceMs`, default 15 minutes).
   - Once the grace window elapses, `v1` is automatically evicted from memory.
5. Disable/destroy `v1` in the secrets manager after the grace window completes and verify `secret.verified_previous_version` count has dropped to zero.

## Audit Logging

Every secret load, cache hit, rotation, grace-window verification, access denial, and fetch failure emits a JSON audit record (`component: "secrets-audit"`) containing `action`, `provider`, `secretName`, `version`, `previousVersion`, `actor`, `outcome`, `timestamp`, and a 12-hex-character SHA-256 `fingerprint`. Raw secret values are never logged.
