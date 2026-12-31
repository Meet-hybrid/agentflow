#!/usr/bin/env bash
# Deploys the AgentFlow escrow contract to Stellar TESTNET.
#
# The deployer and arbiter keys are created with `stellar keys generate
# --secure-store`, so they live in the OS keyring and only the Stellar CLI signs
# with them. The SEP-10 key (signs auth challenges, holds no funds) must be
# readable by the API, so it is written to ~/.config/agentflow/sep10.secret
# with mode 600, outside the repository. Accounts are funded by Friendbot.
# Writes deployments/testnet.json and prints the API configuration to use.
#
# With SECRETS_PROVIDER=aws-secrets-manager, the deployer and arbiter keys come
# from AWS Secrets Manager instead and are imported into the OS keyring, and the
# SEP-10 key stays in AWS.
#
# Usage: bash scripts/deploy-testnet.sh            (REVIEW_WINDOW defaults to 600s)
#        WITH_USDC=1 bash scripts/deploy-testnet.sh  (also allow Circle's testnet USDC)
set -euo pipefail

for tool in stellar node sha256sum git; do
  command -v "$tool" >/dev/null || { echo "missing required tool: $tool" >&2; exit 2; }
done

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
SECRETS_PROVIDER="${SECRETS_PROVIDER:-}"
case "$SECRETS_PROVIDER" in
  "" | environment) ;;
  aws-secrets-manager)
    command -v aws >/dev/null || { echo "missing required tool: aws" >&2; exit 2; }
    ;;
  *)
    echo "deploy-testnet.sh does not support SECRETS_PROVIDER=$SECRETS_PROVIDER" >&2
    exit 2
    ;;
esac
NETWORK=testnet
REVIEW_WINDOW="${REVIEW_WINDOW:-600}"
WITH_USDC="${WITH_USDC:-0}"
if ! [[ "$REVIEW_WINDOW" =~ ^[1-9][0-9]*$ ]]; then
  echo "REVIEW_WINDOW must be a positive integer" >&2
  exit 2
fi
# CI rebuilds the deployed contract from this commit, so the contract being
# deployed must be committed (deploy from main, so the commit stays in history).
SOURCE_COMMIT=$(git rev-parse HEAD)
if [ -n "$(git status --porcelain -- contracts)" ]; then
  echo "contracts/ has uncommitted changes; commit them before deploying" >&2
  exit 2
fi
# Circle's USDC issuer on Stellar testnet.
USDC_ISSUER="${USDC_ISSUER:-GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5}"
# Build with a fixed Rust version so the deployed hash can be reproduced (CI
# rebuilds SOURCE_COMMIT with this version and compares the hash).
export RUSTUP_TOOLCHAIN="${RUSTUP_TOOLCHAIN:-1.96.0}"

ensure_key() {
  if ! stellar keys address "$1" >/dev/null 2>&1; then
    stellar keys generate "$1" --secure-store >/dev/null
  fi
  stellar keys address "$1"
}

load_key() {
  local alias="$1" name="$2" id_var="AWS_SECRET_ID_$2" secret_id secret
  secret_id="${!id_var:-}"
  if [ -z "$secret_id" ]; then
    echo "missing required AWS secret id: $name" >&2
    exit 2
  fi
  if stellar keys address "$alias" >/dev/null 2>&1; then
    echo "Stellar secure-store alias already exists: $alias; unset SECRETS_PROVIDER to deploy with it" >&2
    exit 2
  fi
  if ! secret="$(aws secretsmanager get-secret-value --secret-id "$secret_id" \
    --query SecretString --output text 2>/dev/null)"; then
    echo "could not load required AWS secret: $name" >&2
    exit 2
  fi
  if ! [[ "$secret" =~ ^S[A-Z2-7]{55}$ ]]; then
    unset secret
    echo "AWS secret $name is not a valid Stellar secret key" >&2
    exit 2
  fi
  if ! stellar keys add "$alias" --secret-key "$secret" --secure-store >/dev/null; then
    unset secret
    echo "could not import AWS secret $name into the Stellar secure store" >&2
    exit 2
  fi
  unset secret
  stellar keys address "$alias"
}

if [ "$SECRETS_PROVIDER" = "aws-secrets-manager" ]; then
  DEPLOYER=$(load_key agentflow-deployer DEPLOYER_SECRET)
  ARBITER=$(load_key agentflow-arbiter ARBITER_SECRET)
  SEP10_ENV="SECRETS_PROVIDER=aws-secrets-manager
AWS_SECRET_ID_SEP10_SERVER_SECRET=<configured secret id>"
else
  DEPLOYER=$(ensure_key agentflow-deployer)
  ARBITER=$(ensure_key agentflow-arbiter)
  SEP10_FILE="${SEP10_FILE:-$HOME/.config/agentflow/sep10.secret}"
  if [ ! -f "$SEP10_FILE" ]; then
    mkdir -p "$(dirname "$SEP10_FILE")" && chmod 700 "$(dirname "$SEP10_FILE")"
    (umask 077 && cd packages/stellar && node -e \
      'import("@stellar/stellar-sdk").then(s => process.stdout.write(s.Keypair.random().secret()))' > "$SEP10_FILE")
  fi
  SEP10_ENV="SEP10_SERVER_SECRET_FILE=$SEP10_FILE"
fi
echo "deployer: $DEPLOYER"
echo "arbiter:  $ARBITER"

stellar keys fund agentflow-deployer --network "$NETWORK" >/dev/null
stellar keys fund agentflow-arbiter --network "$NETWORK" >/dev/null

XLM_SAC=$(stellar contract id asset --asset native --network "$NETWORK")
echo "native XLM asset contract: $XLM_SAC"

TOKENS="[\"$XLM_SAC\"]"
ASSETS_JSON="{\"code\":\"XLM\",\"contractId\":\"$XLM_SAC\",\"decimals\":7}"
if [ "$WITH_USDC" = "1" ]; then
  USDC_SAC=$(stellar contract id asset --asset "USDC:$USDC_ISSUER" --network "$NETWORK")
  echo "USDC asset contract: $USDC_SAC"
  TOKENS="[\"$XLM_SAC\",\"$USDC_SAC\"]"
  ASSETS_JSON="$ASSETS_JSON,{\"code\":\"USDC\",\"contractId\":\"$USDC_SAC\",\"decimals\":7}"
fi

(cd contracts && stellar contract build >/dev/null)
WASM=contracts/target/wasm32v1-none/release/agentflow_escrow.wasm
WASM_HASH=$(sha256sum "$WASM" | cut -d' ' -f1)

CONTRACT=$(stellar contract deploy --wasm "$WASM" --source agentflow-deployer --network "$NETWORK" \
  -- --admin "$DEPLOYER" --arbiter "$ARBITER" --review_window "$REVIEW_WINDOW" --tokens "$TOKENS")
echo "escrow contract: $CONTRACT"

# Read the configuration back from the chain to confirm the deployment.
stellar contract invoke --id "$CONTRACT" --source agentflow-deployer --network "$NETWORK" --send no -- get_config

cat > deployments/testnet.json <<JSON
{
  "network": "testnet",
  "contractId": "$CONTRACT",
  "wasmSha256": "$WASM_HASH",
  "sourceCommit": "$SOURCE_COMMIT",
  "admin": "$DEPLOYER",
  "arbiter": "$ARBITER",
  "reviewWindowSeconds": $REVIEW_WINDOW,
  "assets": [$ASSETS_JSON],
  "deployedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
JSON
# Rewrite it in the layout the repository's formatter expects, so CI lint passes.
node -e 'const fs = require("fs"); const f = process.argv[1];
  fs.writeFileSync(f, JSON.stringify(JSON.parse(fs.readFileSync(f, "utf8")), null, 2) + "\n")' deployments/testnet.json

cat <<ENV

Add to .env:
ESCROW_CONTRACT_ID=$CONTRACT
ARBITER_ADDRESS=$ARBITER
ASSETS=[$ASSETS_JSON]
$SEP10_ENV
ENV
