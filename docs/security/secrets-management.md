# Operator credential runbook

Production requires NODE_ENV=production, SECRETS_PROVIDER=vault, VAULT_ADDR (HTTPS)
and VAULT_TOKEN_FILE. Set VAULT_MOUNT to the KV v2 mount (default secret).
A Vault Agent maintains a renewable token in a private, read-only volume.
Keep the token and secret values out of the image, command line, logs and environment.
Local development without a provider retains the existing environment and file loader.

## Provision and migrate

1. Use a separate Vault namespace or mount per environment. Write these JSON fields through the
   operator's protected Vault UI. Use [KV v2](https://developer.hashicorp.com/vault/api-docs/secret/kv/kv-v2).
   The API reads both paths. Worker, migration and reconcile jobs read only the database path.

   | Policy path under the default mount | Required fields |
   | --- | --- |
   | `secret/data/agentflow/database` | DATABASE_URL |
   | `secret/data/agentflow/auth` | SEP10_SERVER_SECRET and optionally ADMIN_API_KEY |

2. Grant each workload only the `read` capability on its exact paths. Reserve version writes
   for a separate operator role. Enable Vault audit devices and restrict log access.
   Keep treasury, arbiter and user signing keys outside this service.
3. Start one replica and confirm structured load events for the expected versions,
   a successful health check and challenge exchange. Roll the remaining replicas, remove
   legacy variables and files, then rotate the old credentials. Missing required data
   blocks startup. A missing admin field disables admin access.

## Rotate without draining user traffic

- Publish a complete auth version. API replicas poll every 30 seconds and swap validated
  keys together. Check each replica for a rotate event before updating admin clients.
  Previous keys remain valid for five minutes on each replica for outstanding challenges
  and admin requests. Allow all replicas to converge and wait five minutes before the
  next rotation. Removing the admin field disables access immediately on refresh.
- Refresh failure emits an error and keeps the last good keys. Check agent renewal,
  policy and schema. Re-publish the last good version as a new version and verify recovery.
  For compromise, isolate affected replicas and replace them with freshly booted instances
  to bypass the grace period. Revoke compromised tokens separately.
- Database connections use a startup snapshot. Create a second login with equivalent
  minimum grants, publish its URL, roll replicas one at a time behind readiness checks,
  drain old pools and revoke the old login. Keep both logins usable until verification.
  Revert by publishing the old URL before revocation and rolling back the replicas.
