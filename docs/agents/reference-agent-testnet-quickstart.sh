#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

for tool in node pnpm curl; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    printf 'Missing required command: %s\n' "$tool" >&2
    exit 2
  fi
done

if ! node --env-file-if-exists=.env -e '
  const missing = [];
  if (process.env.SECRETS_PROVIDER === "aws-secrets-manager") {
    for (const name of ["AGENTFLOW_AGENT_KEY", "AGENT_PAYOUT_SECRET"]) {
      if (!process.env[`AWS_SECRET_ID_${name}`]) missing.push(`AWS_SECRET_ID_${name}`);
    }
  } else if (process.env.NODE_ENV === "production") {
    missing.push("SECRETS_PROVIDER=aws-secrets-manager");
  } else {
    if (!process.env.AGENTFLOW_AGENT_KEY) missing.push("AGENTFLOW_AGENT_KEY");
    if (
      !process.env.AGENT_PAYOUT_STELLAR_KEY &&
      !process.env.AGENT_PAYOUT_SECRET_FILE &&
      !process.env.AGENT_PAYOUT_SECRET
    ) {
      missing.push("AGENT_PAYOUT_STELLAR_KEY or AGENT_PAYOUT_SECRET_FILE");
    }
  }
  if (missing.length) {
    console.error(`Configure ${missing.join(" and ")} in the environment or root .env`);
    process.exit(1);
  }
'; then
  exit 2
fi

API_URL="$(node --env-file-if-exists=.env -p \
  'process.env.AGENTFLOW_API_URL || "http://127.0.0.1:8787"')"
API_URL="${API_URL%/}"

if ! curl --fail --silent --show-error --max-time 10 "$API_URL/health" >/dev/null; then
  printf 'AgentFlow API health check failed at %s/health\n' "$API_URL" >&2
  exit 1
fi

CONFIG="$(curl --fail --silent --show-error --max-time 10 "$API_URL/config")"
if ! node -e '
  const config = JSON.parse(process.argv[1]);
  const testnet = "Test SDF Network ; September 2015";
  if (config.network !== testnet) {
    console.error(`Refusing to run: API network is ${JSON.stringify(config.network)}, not Stellar testnet`);
    process.exit(1);
  }
' "$CONFIG"; then
  exit 1
fi

printf 'API is healthy and reports Stellar testnet; starting one reference-agent pass.\n'
exec pnpm --filter @agentflow/reference-agent exec \
  node --env-file-if-exists=../../.env src/cli.ts once
