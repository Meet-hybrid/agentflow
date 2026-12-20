#!/usr/bin/env bash
set -u -o pipefail

failures=0
warnings=0
ci_mode="${AGENTFLOW_DIAGNOSTICS_CI:-${CI:-false}}"
env_file=".env"

ok() {
  printf 'OK   %s\n' "$1"
}

problem() {
  local message="$1"
  local optional="${2:-false}"
  if [ "$optional" = "true" ] && [ "$ci_mode" != "false" ]; then
    printf 'WARN %s\n' "$message"
    warnings=$((warnings + 1))
  else
    printf 'FAIL %s\n' "$message"
    failures=$((failures + 1))
  fi
}

version_at_least() {
  local actual="$1"
  local minimum="$2"
  local actual_major actual_minor minimum_major minimum_minor
  IFS=. read -r actual_major actual_minor _ <<< "$actual"
  IFS=. read -r minimum_major minimum_minor _ <<< "$minimum"
  actual_minor="${actual_minor:-0}"
  minimum_minor="${minimum_minor:-0}"
  [[ "$actual_major" =~ ^[0-9]+$ && "$actual_minor" =~ ^[0-9]+$ ]] || return 1
  (( actual_major > minimum_major || (actual_major == minimum_major && actual_minor >= minimum_minor) ))
}

first_version() {
  grep -oE '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -n 1
}

check_version() {
  local tool="$1"
  local command_name="$2"
  local minimum="$3"
  local optional="${4:-false}"
  if ! command -v "$command_name" >/dev/null 2>&1; then
    problem "$tool is not installed (requires $minimum or newer)" "$optional"
    return
  fi
  local output version
  output="$("$command_name" --version 2>/dev/null || true)"
  version="$(printf '%s\n' "$output" | first_version)"
  if [ -z "$version" ] || ! version_at_least "$version" "$minimum"; then
    problem "$tool version is '$version' (requires $minimum or newer)" "$optional"
    return
  fi
  ok "$tool $version"
}

check_version "Node.js" node 22.12
check_version "pnpm" pnpm 9

if command -v rustc >/dev/null 2>&1; then
  rust_version="$(rustc --version 2>/dev/null | first_version)"
  if [ -n "$rust_version" ]; then
    ok "Rust $rust_version"
  else
    problem "could not read rustc version" true
  fi
else
  problem "Rust stable toolchain is not installed" true
fi

check_version "Stellar CLI" stellar 28 true

env_value() {
  local key="$1"
  local value
  value="$(printenv "$key" 2>/dev/null || true)"
  if [ -n "$value" ]; then
    printf '%s' "$value"
  elif [ -f "$env_file" ]; then
    awk -v key="$key" '
      /^[[:space:]]*#/ { next }
      {
        line = $0
        sub(/^[[:space:]]*/, "", line)
        if (index(line, key "=") == 1) {
          sub(/^[^=]*=/, "", line)
          print line
          exit
        }
      }
    ' "$env_file"
  fi
}

if [ "$ci_mode" != "false" ] && [ ! -f "$env_file" ]; then
  if [ -f ".env.example" ]; then
    for key in DATABASE_URL STELLAR_RPC_URL ESCROW_CONTRACT_ID ARBITER_ADDRESS ASSETS; do
      if grep -Eq "^[[:space:]]*${key}=" .env.example; then
        :
      else
        problem ".env.example is missing $key"
      fi
    done
    ok "CI configuration keys are documented in .env.example"
  else
    problem ".env.example is missing"
  fi
elif [ -f "$env_file" ]; then
  ok ".env exists"
  for key in ESCROW_CONTRACT_ID ARBITER_ADDRESS ASSETS; do
    value="$(env_value "$key")"
    if [ -z "$value" ] || [[ "$value" == *'<'* ]]; then
      problem "$key is empty or still contains a placeholder in .env"
    else
      ok "$key is configured"
    fi
  done
  secret_file="$(env_value SEP10_SERVER_SECRET_FILE)"
  secret_value="$(env_value SEP10_SERVER_SECRET)"
  if [ -n "$secret_value" ]; then
    ok "SEP-10 secret is configured"
  elif [ -n "$secret_file" ]; then
    secret_file="${secret_file/#\~/$HOME}"
    if [ -r "$secret_file" ]; then
      ok "SEP-10 secret file is readable"
    else
      problem "SEP-10 secret file is not readable"
    fi
  else
    problem "configure SEP10_SERVER_SECRET or SEP10_SERVER_SECRET_FILE"
  fi
else
  problem "copy .env.example to .env and configure testnet values"
fi

database_url="${DATABASE_URL:-${AGENTFLOW_TEST_DATABASE_URL:-$(env_value DATABASE_URL)}}"
if [ -z "$database_url" ]; then
  problem "DATABASE_URL is not configured"
elif ! command -v node >/dev/null 2>&1; then
  problem "cannot check the database without Node.js"
elif (
  cd apps/api &&
    DATABASE_URL="$database_url" node --input-type=module -e '
      import pg from "pg";
      const client = new pg.Client({
        connectionString: process.env.DATABASE_URL,
        connectionTimeoutMillis: 3000,
      });
      try {
        await client.connect();
        await client.query("select 1");
        await client.end();
      } catch {
        process.exitCode = 1;
        try { await client.end(); } catch {}
      }
    '
) >/dev/null 2>&1; then
  ok "PostgreSQL connection succeeds"
else
  problem "PostgreSQL is unavailable or the API dependencies are not installed"
fi

rpc_url="${STELLAR_RPC_URL:-$(env_value STELLAR_RPC_URL)}"
rpc_url="${rpc_url:-https://soroban-testnet.stellar.org}"
if ! command -v curl >/dev/null 2>&1; then
  problem "curl is required to check Stellar testnet connectivity" true
elif curl --silent --show-error --fail --max-time 10 \
  -H "content-type: application/json" \
  --data '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' \
  "$rpc_url" 2>/dev/null | grep -q '"status"'; then
  ok "Stellar RPC responds"
else
  problem "Stellar RPC did not answer getHealth at the configured endpoint" true
fi

printf 'Diagnostics finished: %s failure(s), %s warning(s).\n' "$failures" "$warnings"
if [ "$failures" -gt 0 ]; then
  exit 1
fi
