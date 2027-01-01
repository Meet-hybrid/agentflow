#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FIXTURES="$ROOT/scripts/test-ops-fixtures"
BASH_BIN="$(command -v bash)"
GIT_BIN="$(command -v git)"
NODE_BIN="$(command -v node)"
SHA256SUM_BIN="$(command -v sha256sum)"
for tool in "$BASH_BIN" "$GIT_BIN" "$NODE_BIN" "$SHA256SUM_BIN"; do
  [ -n "$tool" ] || { echo "missing test dependency: $tool" >&2; exit 2; }
done

WORK="$(mktemp -d "${TMPDIR:-/tmp}/agentflow-test-ops.XXXXXX")"
PASS_COUNT=0

cleanup() {
  status=$?
  trap - EXIT HUP INT TERM
  rm -rf -- "$WORK"
  if [ -e "$WORK" ]; then
    echo "test harness left temporary files at $WORK" >&2
    status=1
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

contains() {
  case "$1" in
    *"$2"*) ;;
    *) fail "expected output to contain: $2"$'\n'"actual output: $1" ;;
  esac
}

assert_status() {
  [ "$1" -eq "$2" ] || fail "expected exit $2, got $1"$'\n'"$3"
}

pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  echo "PASS: $1"
}

install_fake_tools() {
  mkdir -p "$1"
  cp "$FIXTURES/stellar" "$1/stellar"
  cp "$FIXTURES/curl" "$1/curl"
  cp "$FIXTURES/rustup" "$1/rustup"
  chmod +x "$1/stellar" "$1/curl" "$1/rustup"
}

make_verify_repo() {
  local repo="$1"
  mkdir -p "$repo/scripts" "$repo/deployments" "$repo/contracts"
  cp "$ROOT/scripts/verify-testnet.sh" "$repo/scripts/"
  cp "$FIXTURES/deployment.json" "$repo/deployments/testnet.json"
  cp "$FIXTURES/evidence.json" "$repo/deployments/evidence.json"
  cp "$FIXTURES/deployed.wasm" "$repo/deployed.wasm"
  local wasm_hash
  wasm_hash="$("$SHA256SUM_BIN" "$FIXTURES/deployed.wasm" | awk '{print $1}')"
  sed "s/FIXTURE_WASM_SHA256/$wasm_hash/" "$FIXTURES/deployment.json" > "$repo/deployments/testnet.json"
  cp "$FIXTURES/evidence.json" "$repo/deployments/evidence.json"
}

snapshot() {
  local root="$1" allow_build="${2:-0}" target="$1/contracts/target"
  if [ "$allow_build" = "1" ]; then
    find "$root" -mindepth 1 ! -path "$target" ! -path "$target/*" -print | sort
    find "$root" -type f ! -path "$target/*" -exec "$SHA256SUM_BIN" {} \; | sort
  else
    find "$root" -mindepth 1 -print | sort
    find "$root" -type f -exec "$SHA256SUM_BIN" {} \; | sort
  fi
}

run_verify_case() {
  local name="$1" expected_status="$2" expected_message="$3" option="${4:-}"
  local repo="$WORK/verify-$name" bin="$WORK/bin-$name"
  make_verify_repo "$repo"
  install_fake_tools "$bin"
  if [ "$name" = "wrong-hash" ]; then
    "$NODE_BIN" -e '
      const fs = require("node:fs");
      const file = process.argv[1];
      const deployment = JSON.parse(fs.readFileSync(file, "utf8"));
      deployment.wasmSha256 = "0000000000000000000000000000000000000000000000000000000000000000";
      fs.writeFileSync(file, JSON.stringify(deployment, null, 2) + "\n");
    ' "$repo/deployments/testnet.json"
  fi

  local before after output status config
  local allow_build=0
  [ "$name" = "rebuild-mismatch" ] && allow_build=1
  before="$(snapshot "$repo" "$allow_build")"
  config='{"admin":"GFAKEADMINADDRESSFORTESTS123456789012345678901234567890123456789","arbiter":"GFAKEARBITERADDRESSFORTESTS123456789012345678901234567890123456","review_window":600}'
  if [ "$name" = "wrong-config" ]; then
    config='{"admin":"GWRONG","arbiter":"GFAKEARBITERADDRESSFORTESTS123456789012345678901234567890123456","review_window":600}'
  fi
  if output="$(
    cd "$repo"
    OPS_CASE="$name" \
    OPS_CONFIG="$config" \
    OPS_FIXTURE_WASM="$FIXTURES/deployed.wasm" \
    OPS_STELLAR_LOG="$WORK/stellar-$name.log" \
    OPS_HTTP_LOG="$WORK/http-$name.log" \
    EVIDENCE=deployments/evidence.json \
    PATH="$bin:$PATH" \
      "$BASH_BIN" scripts/verify-testnet.sh $option 2>&1
  )"; then
    status=0
  else
    status=$?
  fi
  assert_status "$status" "$expected_status" "$output"
  contains "$output" "$expected_message"
  after="$(snapshot "$repo" "$allow_build")"
  [ "$before" = "$after" ] || fail "$name verification modified fixture files"
  if [ "$allow_build" = "1" ]; then
    local built="$repo/contracts/target/wasm32v1-none/release/agentflow_escrow.wasm"
    [ -f "$built" ] || fail "rebuild case did not produce its expected build artifact"
    [ "$("$SHA256SUM_BIN" "$built" | awk '{print $1}')" != "$("$SHA256SUM_BIN" "$FIXTURES/deployed.wasm" | awk '{print $1}')" ] ||
      fail "rebuild mismatch fixture unexpectedly matched the deployed WASM"
  fi
  [ ! -e "$repo/receipt.json" ] || fail "$name verification wrote a receipt unexpectedly"
  pass "verify-testnet.sh: $name"
}

echo "Operational script regression tests"
run_verify_case healthy 0 "All checks passed."
run_verify_case wrong-hash 1 "does not match deployments/testnet.json"
run_verify_case missing-tx 1 "not found on testnet"
run_verify_case wrong-config 1 "does not match deployments/testnet.json"
run_verify_case rpc-error 1 "get_config simulation failed: fixture RPC unavailable"
run_verify_case rebuild-mismatch 1 "local build gives" "--rebuild"

make_deploy_repo() {
  local repo="$1" bin="$2"
  mkdir -p "$repo/scripts" "$repo/deployments" "$repo/contracts" "$repo/packages/stellar" "$repo/home"
  cp "$ROOT/scripts/deploy-testnet.sh" "$repo/scripts/"
  install_fake_tools "$bin"
  printf 'fixture secret\n' > "$WORK/sep10.secret"
  # The deploy script records the commit it deploys.
  "$GIT_BIN" -C "$repo" init -q
  printf '// fixture contract\n' > "$repo/contracts/lib.rs"
  "$GIT_BIN" -C "$repo" add -A
  "$GIT_BIN" -C "$repo" -c user.name=fixture -c user.email=fixture@example.com \
    -c commit.gpgsign=false commit -q -m fixture
}

run_deploy() {
  local repo="$1" bin="$2" log="$3" fail_deploy="${4:-0}" review_window="${5:-600}" scenario="${6:-}"
  (
    cd "$repo"
    HOME="$repo/home" \
    SEP10_FILE="$WORK/sep10.secret" \
    REVIEW_WINDOW="$review_window" \
    OPS_DEPLOY_FAIL="$fail_deploy" \
    OPS_CASE="$scenario" \
    OPS_FIXTURE_WASM="$FIXTURES/deployed.wasm" \
    OPS_STELLAR_LOG="$log" \
    PATH="$bin:$PATH" \
      "$BASH_BIN" scripts/deploy-testnet.sh
  )
}

deploy_repo="$WORK/deploy-success"
deploy_bin="$WORK/deploy-bin"
make_deploy_repo "$deploy_repo" "$deploy_bin"
if output="$(run_deploy "$deploy_repo" "$deploy_bin" "$WORK/deploy-success.log" 0 321 2>&1)"; then
  status=0
else
  status=$?
fi
assert_status "$status" 0 "$output"
contains "$output" "escrow contract: CFAKEDEPLOYEDCONTRACT"
deploy_log="$(cat "$WORK/deploy-success.log")"
contains "$deploy_log" "contract deploy --wasm contracts/target/wasm32v1-none/release/agentflow_escrow.wasm"
contains "$deploy_log" "--admin GFAKEDEPLOYERADDRESS"
contains "$deploy_log" "--arbiter GFAKEARBITERADDRESS"
contains "$deploy_log" "--review_window 321"
contains "$deploy_log" "--tokens [\"CFAKEXLMASSETCONTRACTID"
"$NODE_BIN" -e '
  const d = require(process.argv[1]);
  if (d.network !== "testnet" ||
      d.contractId !== "CFAKEDEPLOYEDCONTRACT1234567890123456789012345678901234567890" ||
      d.admin !== "GFAKEDEPLOYERADDRESS123456789012345678901234567890123456789012" ||
      d.arbiter !== "GFAKEARBITERADDRESS1234567890123456789012345678901234567890123" ||
      d.reviewWindowSeconds !== 321 ||
      d.assets.length !== 1 || d.assets[0].code !== "XLM" || d.assets[0].decimals !== 7 ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(d.deployedAt) ||
      !/^[0-9a-f]{64}$/.test(d.wasmSha256) ||
      d.sourceCommit !== process.argv[2]) {
    throw new Error("deployment file has an invalid shape");
  }
' "$deploy_repo/deployments/testnet.json" "$("$GIT_BIN" -C "$deploy_repo" rev-parse HEAD)" || fail "successful deploy produced an invalid deployment file"
pass "deploy-testnet.sh: successful fixture deploy and recorded contract upload/instantiate arguments"

# The keys come from AWS here. They may reach stellar only through its environment.
deploy_aws="$WORK/deploy-aws"
aws_bin="$WORK/deploy-aws-bin"
make_deploy_repo "$deploy_aws" "$aws_bin"
aws_deployer="S$(printf 'A%.0s' {1..55})"
aws_arbiter="S$(printf 'B%.0s' {1..55})"
cat > "$aws_bin/aws" <<SH
#!/usr/bin/env bash
case "\$*" in
  *"--secret-id test/deployer "*) echo "$aws_deployer" ;;
  *"--secret-id test/arbiter "*) echo "$aws_arbiter" ;;
  *) echo "no such secret" >&2; exit 254 ;;
esac
SH
# Stands in for the SDK, which is not installed here.
cat > "$aws_bin/node" <<SH
#!/usr/bin/env bash
case "\${STELLAR_SECRET:-}" in
  "$aws_deployer") echo GAWSDEPLOYER ;;
  "$aws_arbiter") echo GAWSARBITER ;;
  *) exec "$NODE_BIN" "\$@" ;;
esac
SH
chmod +x "$aws_bin/aws" "$aws_bin/node"
run_aws_deploy() {
  SECRETS_PROVIDER=aws-secrets-manager AWS_SECRET_ID_DEPLOYER_SECRET=test/deployer \
    AWS_SECRET_ID_ARBITER_SECRET="$1" OPS_EXPECT_ACCOUNT="$aws_deployer" \
    run_deploy "$deploy_aws" "$aws_bin" "$WORK/deploy-aws.log"
}
if output="$(run_aws_deploy test/missing 2>&1)"; then status=0; else status=$?; fi
assert_status "$status" 2 "$output"
contains "$output" "could not load required AWS secret: ARBITER_SECRET"
[ ! -s "$WORK/deploy-aws.log" ] || fail "a missing AWS secret still called stellar"
[ ! -e "$deploy_aws/deployments/testnet.json" ] || fail "a missing AWS secret left a deployment file"
if output="$(run_aws_deploy test/arbiter 2>&1)"; then status=0; else status=$?; fi
assert_status "$status" 0 "$output"
contains "$(cat "$WORK/deploy-aws.log")" "--admin GAWSDEPLOYER --arbiter GAWSARBITER"
contains "$output" "AWS_SECRET_ID_SEP10_SERVER_SECRET="
for secret in "$aws_deployer" "$aws_arbiter"; do
  case "$output$(cat "$WORK/deploy-aws.log")" in
    *"$secret"*) fail "an AWS key was printed or passed on a command line" ;;
  esac
  ! grep -rqF "$secret" "$deploy_aws" || fail "an AWS key was written to disk"
done
pass "deploy-testnet.sh: AWS keys are used without being printed, stored or passed as arguments"

deploy_dirty="$WORK/deploy-dirty"
dirty_bin="$WORK/deploy-dirty-bin"
make_deploy_repo "$deploy_dirty" "$dirty_bin"
printf '// not committed\n' >> "$deploy_dirty/contracts/lib.rs"
if output="$(run_deploy "$deploy_dirty" "$dirty_bin" "$WORK/deploy-dirty.log" 0 600 2>&1)"; then
  status=0
else
  status=$?
fi
assert_status "$status" 2 "$output"
contains "$output" "contracts/ has uncommitted changes"
[ ! -e "$deploy_dirty/deployments/testnet.json" ] || fail "uncommitted contract left a deployment file"
[ ! -s "$WORK/deploy-dirty.log" ] || fail "uncommitted contract called stellar"
pass "deploy-testnet.sh: uncommitted contract changes rejected before side effects"

deploy_invalid="$WORK/deploy-invalid-config"
invalid_bin="$WORK/deploy-invalid-bin"
make_deploy_repo "$deploy_invalid" "$invalid_bin"
if output="$(run_deploy "$deploy_invalid" "$invalid_bin" "$WORK/deploy-invalid.log" 0 0 2>&1)"; then
  status=0
else
  status=$?
fi
assert_status "$status" 2 "$output"
contains "$output" "REVIEW_WINDOW must be a positive integer"
[ ! -e "$deploy_invalid/deployments/testnet.json" ] || fail "invalid config left a deployment file"
[ ! -s "$WORK/deploy-invalid.log" ] || fail "invalid config called stellar before validation"
pass "deploy-testnet.sh: invalid deployment configuration rejected before side effects"

deploy_failure="$WORK/deploy-failure"
failure_bin="$WORK/deploy-failure-bin"
make_deploy_repo "$deploy_failure" "$failure_bin"
if output="$(run_deploy "$deploy_failure" "$failure_bin" "$WORK/deploy-failure.log" 1 600 2>&1)"; then
  status=0
else
  status=$?
fi
assert_status "$status" 19 "$output"
contains "$output" "fixture deploy failed"
[ ! -e "$deploy_failure/deployments/testnet.json" ] || fail "failed deploy left a partial deployment file"
pass "deploy-testnet.sh: failed Stellar deployment leaves no deployment file"

deploy_missing_config="$WORK/deploy-missing-config"
missing_config_bin="$WORK/deploy-missing-config-bin"
make_deploy_repo "$deploy_missing_config" "$missing_config_bin"
if output="$(run_deploy "$deploy_missing_config" "$missing_config_bin" "$WORK/deploy-missing-config.log" 0 600 missing-config 2>&1)"; then
  status=0
else
  status=$?
fi
assert_status "$status" 1 "$output"
contains "$output" "testnet network configuration missing"
[ ! -e "$deploy_missing_config/deployments/testnet.json" ] || fail "missing network config left a deployment file"
pass "deploy-testnet.sh: missing Stellar network configuration leaves no deployment file"

missing_cli="$WORK/deploy-missing-cli"
missing_bin="$WORK/deploy-missing-bin"
make_deploy_repo "$missing_cli" "$missing_bin"
mkdir -p "$WORK/empty-path"
if output="$(
  cd "$missing_cli"
  HOME="$missing_cli/home" PATH="$WORK/empty-path" \
    "$BASH_BIN" scripts/deploy-testnet.sh 2>&1
)"; then
  status=0
else
  status=$?
fi
assert_status "$status" 2 "$output"
contains "$output" "missing required tool: stellar"
[ ! -e "$missing_cli/deployments/testnet.json" ] || fail "missing CLI left a deployment file"
pass "deploy-testnet.sh: missing Stellar CLI reported before side effects"

new_hygiene_repo() {
  local repo="$1"
  rm -rf -- "$repo"
  mkdir -p "$repo/scripts"
  cp "$ROOT/scripts/check-repo-hygiene.sh" "$repo/scripts/"
  printf '{"name":"hygiene-fixture"}\n' > "$repo/package.json"
  "$GIT_BIN" -C "$repo" init -q
  "$GIT_BIN" -C "$repo" config user.email test@example.invalid
  "$GIT_BIN" -C "$repo" config user.name "Ops Harness"
  "$GIT_BIN" -C "$repo" config core.autocrlf false
  "$GIT_BIN" -C "$repo" add .
  "$GIT_BIN" -C "$repo" commit -qm "clean fixture"
}

assert_hygiene_failure() {
  local repo="$1" phrase="$2" ref="${3:-}"
  local output status
  if output="$("$BASH_BIN" "$repo/scripts/check-repo-hygiene.sh" $ref 2>&1)"; then
    status=0
  else
    status=$?
  fi
  assert_status "$status" 1 "$output"
  contains "$output" "$phrase"
}

hygiene_repo="$WORK/hygiene"
new_hygiene_repo "$hygiene_repo"
output="$("$BASH_BIN" "$hygiene_repo/scripts/check-repo-hygiene.sh" HEAD 2>&1)" || fail "clean REF failed: $output"
contains "$output" "Repository hygiene check passed."
pass "check-repo-hygiene.sh: clean commit ref"

for blocked_path in .vscode .cursor .idea .devcontainer; do
  mkdir -p "$hygiene_repo/$blocked_path"
  printf '{}\n' > "$hygiene_repo/$blocked_path/settings.json"
  "$GIT_BIN" -C "$hygiene_repo" add "$blocked_path/settings.json"
  assert_hygiene_failure "$hygiene_repo" "editor or devcontainer config must not be committed"
  "$GIT_BIN" -C "$hygiene_repo" rm -q -f "$blocked_path/settings.json"
  rmdir "$hygiene_repo/$blocked_path" 2>/dev/null || true
  pass "check-repo-hygiene.sh: blocked path $blocked_path"
done

for extension in woff woff2 eot ttf otf llf exe dll so dylib bat cmd ps1 scr jar; do
  file="$hygiene_repo/blocked.$extension"
  printf 'blocked fixture\n' > "$file"
  "$GIT_BIN" -C "$hygiene_repo" add "$file"
  assert_hygiene_failure "$hygiene_repo" "font or binary files must not be committed"
  "$GIT_BIN" -C "$hygiene_repo" rm -q -f "$file"
  pass "check-repo-hygiene.sh: blocked file type .$extension"
done

for hook in preinstall install postinstall prepare prepublish prepack postpack; do
  printf '{"name":"hygiene-fixture","scripts":{"%s":"echo blocked"}}\n' "$hook" > "$hygiene_repo/package.json"
  assert_hygiene_failure "$hygiene_repo" "npm lifecycle script in package.json"
  pass "check-repo-hygiene.sh: npm lifecycle hook $hook"
done
printf '{"name":"hygiene-fixture"}\n' > "$hygiene_repo/package.json"

for setting in allowAutomaticTasks runOn; do
  config="$hygiene_repo/editor.json"
  if [ "$setting" = "allowAutomaticTasks" ]; then
    printf '{"tasks":{"allowAutomaticTasks":true}}\n' > "$config"
  else
    printf '{"tasks":{"runOn":"folderOpen"}}\n' > "$config"
  fi
  "$GIT_BIN" -C "$hygiene_repo" add editor.json
  assert_hygiene_failure "$hygiene_repo" "auto-run task settings found"
  "$GIT_BIN" -C "$hygiene_repo" rm -q -f editor.json
  pass "check-repo-hygiene.sh: auto-run setting $setting"
done

mkdir -p "$hygiene_repo/.cursor"
printf '{}\n' > "$hygiene_repo/.cursor/settings.json"
"$GIT_BIN" -C "$hygiene_repo" add .cursor/settings.json
"$GIT_BIN" -C "$hygiene_repo" commit -qm "bad fixture"
bad_ref="$("$GIT_BIN" -C "$hygiene_repo" rev-parse HEAD)"
assert_hygiene_failure "$hygiene_repo" "editor or devcontainer config must not be committed" "$bad_ref"
pass "check-repo-hygiene.sh: bad commit ref"

echo "All $PASS_COUNT operational script regression checks passed."
