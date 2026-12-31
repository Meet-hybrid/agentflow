# Secrets management

Production API startup requires `NODE_ENV=production` and an explicit
`SECRETS_PROVIDER` (`aws-secrets-manager` or `vault`). A missing provider or
required secret stops startup; production never falls back to a key in the
environment or a local file. Local development may use environment variables or
a chmod-600 `SEP10_SERVER_SECRET_FILE` outside the repository, but secret values
must not be committed.

## AWS Secrets Manager

Set `SECRETS_PROVIDER=aws-secrets-manager` and configure the AWS region and
credential chain on the workload outside the repository. AWS `SecretString`
values are the raw value of each named secret. Configure these non-secret IDs:

| Environment variable | Secret value | Consumer |
| --- | --- | --- |
| `AWS_SECRET_ID_SEP10_SERVER_SECRET` | Stellar SEP-10 signing secret | API (required) |
| `AWS_SECRET_ID_ADMIN_API_KEY` | Admin API key | API (optional) |
| `AWS_SECRET_ID_DEPLOYER_SECRET` | Stellar deployer secret key | Testnet deploy script |
| `AWS_SECRET_ID_ARBITER_SECRET` | Stellar arbiter secret key | Testnet deploy script |
| `AWS_SECRET_ID_AGENTFLOW_AGENT_KEY` | Agent API key | Reference agent (required) |
| `AWS_SECRET_ID_AGENT_PAYOUT_SECRET` | Agent payout signing secret | Reference agent (required) |
| `AWS_SECRET_ID_AGENT_TOOL_SPENDING_SECRET` | Separate x402 spending key | Reference agent (only when capped tools are enabled) |

The API still requires `DATABASE_URL` through the deployment platform's
protected configuration. Grant each workload `secretsmanager:GetSecretValue`
only for the secret ARNs it uses. The AWS CLI credential chain supplies
workload identity; do not put AWS credentials, secret values, or key files in
the repository, image, deployment manifest, logs, or command history.

The API, reference agent, and deploy script read AWS values directly and fail
closed when a required ID is missing or AWS cannot return its value. The
reference agent ignores environment and file-based credentials when the AWS
provider is selected. With this provider, the deploy script imports deployer and
arbiter keys into the Stellar CLI OS secure store only for signing; it does not
create private key files. Without it, the script uses the keys already in that
store. Keep that secure store protected and remove imported aliases from
operator machines when no longer needed.

## Vault

The API also supports Vault KV v2. Configure `SECRETS_PROVIDER=vault`,
`VAULT_ADDR` (HTTPS), and `VAULT_TOKEN_FILE`. A Vault Agent maintains a
renewable token in a private, read-only volume. Set `VAULT_MOUNT` to the KV v2
mount (default `secret`).

| Policy path under the default mount | Required fields |
| --- | --- |
| `secret/data/agentflow/database` | `DATABASE_URL` |
| `secret/data/agentflow/auth` | `SEP10_SERVER_SECRET` and optionally `ADMIN_API_KEY` |

Grant each workload only the `read` capability on its exact paths. Reserve
version writes for a separate operator role. Enable Vault audit devices and
restrict log access. The reference agent and testnet deployment script use the
AWS provider for their signing keys.

## Rotation and startup

Publish a complete new auth secret before rotating workloads. API replicas
poll every 30 seconds and retain the previous SEP-10/admin key for five minutes
to cover outstanding requests. Refresh errors are audited without secret
values and retain the last known-good key snapshot. Missing required values
prevent startup; an absent admin secret disables admin-key access.

Validate one replica with a successful health check and challenge exchange
before rolling out the rest. After all replicas converge and the overlap
window expires, revoke the old credential. For compromise, isolate affected
replicas and replace them with freshly booted instances.
