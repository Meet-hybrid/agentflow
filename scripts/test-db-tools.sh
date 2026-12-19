#!/usr/bin/env bash
# End-to-end automated test suite for db-backup.sh, db-restore.sh, and db-verify.sh.
#
# Creates isolated temporary databases, seeds realistic rows, tests backup,
# restore, verification, corrupted dump/manifest detection, refused non-empty
# restores, wrong credentials, missing migrations, state/history drift, and
# cleans up all temporary databases and files on exit.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agentflow-db-tools-test-XXXXXX")"
STARTED_LOCAL_PG=0
PG_DATA=""
PG_PORT=""
PG_USER=""
PG_BASE_URL=""
SRC_DB=""
DST_DB=""
EMPTY_DB=""

cleanup() {
  set +e
  if [ -n "$PG_BASE_URL" ]; then
    for dbname in "$SRC_DB" "$DST_DB" "$EMPTY_DB"; do
      if [ -n "$dbname" ]; then
        psql "${PG_BASE_URL}/postgres" -X -c "select pg_terminate_backend(pid) from pg_stat_activity where datname = '${dbname}' and pid <> pg_backend_pid();" >/dev/null 2>&1
        psql "${PG_BASE_URL}/postgres" -X -c "drop database if exists \"${dbname}\";" >/dev/null 2>&1
      fi
    done
  fi
  if [ "$STARTED_LOCAL_PG" -eq 1 ] && [ -n "$PG_DATA" ]; then
    pg_ctl -D "$PG_DATA" -m immediate stop >/dev/null 2>&1
  fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

assert_eq() {
  local expected="$1"
  local actual="$2"
  local label="$3"
  if [ "$expected" != "$actual" ]; then
    fail "${label}: expected '${expected}', got '${actual}'"
  fi
}

assert_contains() {
  local haystack="$1"
  local needle="$2"
  local label="$3"
  if [[ "$haystack" != *"$needle"* ]]; then
    fail "${label}: expected output to contain '${needle}', got: ${haystack}"
  fi
}

assert_not_contains() {
  local haystack="$1"
  local needle="$2"
  local label="$3"
  if [[ "$haystack" == *"$needle"* ]]; then
    fail "${label}: output must NOT contain '${needle}'"
  fi
}

# 1. Connect to an existing test Postgres if available, otherwise spin up a
#    private temporary Postgres instance in $TMP_DIR.
if psql "postgres://agentflow:agentflow-dev@127.0.0.1:55432/postgres" -X -c "select 1" >/dev/null 2>&1; then
  PG_BASE_URL="postgres://agentflow:agentflow-dev@127.0.0.1:55432"
  PG_USER="agentflow"
  PG_PORT="55432"
else
  command -v initdb >/dev/null 2>&1 || fail "neither running Postgres on 55432 nor local initdb is available"
  PG_DATA="$TMP_DIR/pgdata"
  PG_PORT="55991"
  PG_USER="agentflow"
  initdb -D "$PG_DATA" -U "$PG_USER" --auth=trust >/dev/null 2>&1
  pg_ctl -D "$PG_DATA" -l "$TMP_DIR/pg.log" -o "-k $TMP_DIR -p $PG_PORT -h 127.0.0.1" start >/dev/null 2>&1
  STARTED_LOCAL_PG=1
  PG_BASE_URL="postgres://${PG_USER}:agentflow-dev@127.0.0.1:${PG_PORT}"
fi

SUFFIX="$$"
SRC_DB="af_backup_src_${SUFFIX}"
DST_DB="af_backup_dst_${SUFFIX}"
EMPTY_DB="af_backup_empty_${SUFFIX}"

psql "${PG_BASE_URL}/postgres" -X -v ON_ERROR_STOP=1 -c "create database \"${SRC_DB}\";" >/dev/null
psql "${PG_BASE_URL}/postgres" -X -v ON_ERROR_STOP=1 -c "create database \"${DST_DB}\";" >/dev/null
psql "${PG_BASE_URL}/postgres" -X -v ON_ERROR_STOP=1 -c "create database \"${EMPTY_DB}\";" >/dev/null

SRC_URL="${PG_BASE_URL}/${SRC_DB}"
DST_URL="${PG_BASE_URL}/${DST_DB}"
EMPTY_URL="${PG_BASE_URL}/${EMPTY_DB}"

# Apply all project migrations to the source database.
DATABASE_URL="$SRC_URL" node "$ROOT/apps/api/src/db/migrate-cli.ts" >/dev/null

# Seed realistic rows across users, agents, tasks, applications, submissions, chain_ops, task_events.
psql "$SRC_URL" -X -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
INSERT INTO users (id, stellar_address) VALUES
  ('11111111-1111-4111-8111-111111111111', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'),
  ('22222222-2222-4222-8222-222222222222', 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB222');

INSERT INTO agents (id, operator_id, name, description, payout_address, capabilities) VALUES
  ('33333333-3333-4333-8333-333333333333', '22222222-2222-4222-8222-222222222222', 'ops-agent', 'test agent', 'GCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC333', '[{"taskType":"csv-aggregate"}]'::jsonb);

INSERT INTO tasks (
  id, onchain_id, client_id, title, description, acceptance_criteria,
  task_type, spec, spec_sha256, asset_code, asset_contract, amount,
  deadline, max_duration_seconds, status, assigned_agent_id, payee_address
) VALUES (
  '44444444-4444-4444-8444-444444444444',
  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  '11111111-1111-4111-8111-111111111111',
  'Seeded Ops Task',
  'Backup test task',
  'Must restore cleanly',
  'csv-aggregate',
  '{"type":"csv-aggregate","version":1}'::jsonb,
  'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  'XLM',
  'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
  100000000,
  now() + interval '2 days',
  300,
  'open',
  NULL,
  NULL
);

INSERT INTO applications (id, task_id, agent_id, message, status) VALUES
  ('55555555-5555-4555-8555-555555555555', '44444444-4444-4444-8444-444444444444', '33333333-3333-4333-8333-333333333333', 'ready', 'pending');

INSERT INTO task_events (task_id, actor_type, actor_id, action, from_status, to_status) VALUES
  ('44444444-4444-4444-8444-444444444444', 'user', '11111111-1111-4111-8111-111111111111', 'create', NULL, 'draft'),
  ('44444444-4444-4444-8444-444444444444', 'chain', NULL, 'fund_confirmed', 'draft', 'open');

INSERT INTO chain_ops (
  id, task_id, action, contract_fn, params, signer, requested_by_type, requested_by_id,
  status, tx_hash, unsigned_xdr, max_time, from_status
) VALUES (
  '66666666-6666-4666-8666-666666666666',
  '44444444-4444-4444-8444-444444444444',
  'fund', 'fund', '{}'::jsonb,
  'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
  'user', '11111111-1111-4111-8111-111111111111',
  'confirmed',
  'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
  'AAAA',
  now() + interval '5 minutes',
  'draft'
);
SQL

# Test 1: Backup creates dump + manifest and never prints DATABASE_URL or password.
DUMP_FILE="$TMP_DIR/seed.dump"
MANIFEST_FILE="$TMP_DIR/seed.manifest.json"
OUT="$(DATABASE_URL="$SRC_URL" bash "$ROOT/scripts/db-backup.sh" --output "$DUMP_FILE" 2>&1)"
[ -f "$DUMP_FILE" ] || fail "dump file was not created"
[ -f "$MANIFEST_FILE" ] || fail "manifest file was not created"
assert_not_contains "$OUT" "$SRC_URL" "backup output must not leak DATABASE_URL"
assert_not_contains "$OUT" "agentflow-dev" "backup output must not leak password"
assert_not_contains "$(cat "$MANIFEST_FILE")" "agentflow-dev" "manifest must not contain password"

# Test 2: Backup refuses to overwrite existing files.
if OVERWRITE_OUT="$(DATABASE_URL="$SRC_URL" bash "$ROOT/scripts/db-backup.sh" --output "$DUMP_FILE" 2>&1)"; then
  fail "backup should refuse to overwrite an existing dump file"
fi
assert_contains "$OVERWRITE_OUT" "refusing to overwrite" "overwrite refusal"

# Test 3: Verify dump + manifest succeeds.
DATABASE_URL="$SRC_URL" bash "$ROOT/scripts/db-verify.sh" --dump "$DUMP_FILE" --check-db >/dev/null
DATABASE_URL="$SRC_URL" bash "$ROOT/scripts/db-verify.sh" --live >/dev/null

# Test 4: Restore into a fresh database succeeds and rows match exactly.
RESTORE_OUT="$(DATABASE_URL="$DST_URL" bash "$ROOT/scripts/db-restore.sh" --dump "$DUMP_FILE" 2>&1)"
assert_not_contains "$RESTORE_OUT" "$DST_URL" "restore output must not leak DATABASE_URL"
assert_not_contains "$RESTORE_OUT" "agentflow-dev" "restore output must not leak password"

DATABASE_URL="$DST_URL" bash "$ROOT/scripts/db-verify.sh" --dump "$DUMP_FILE" --check-db --live >/dev/null
SRC_TITLE="$(psql "$SRC_URL" -X -At -c "select title from tasks where id = '44444444-4444-4444-8444-444444444444'")"
DST_TITLE="$(psql "$DST_URL" -X -At -c "select title from tasks where id = '44444444-4444-4444-8444-444444444444'")"
assert_eq "$SRC_TITLE" "$DST_TITLE" "restored task title"

# Test 5: Restore refuses to overwrite a non-empty database without --force,
#         and refuses --force in non-interactive mode without --yes,
#         and succeeds with --force --yes.
if REFUSED_OUT="$(DATABASE_URL="$DST_URL" bash "$ROOT/scripts/db-restore.sh" --dump "$DUMP_FILE" 2>&1)"; then
  fail "restore should refuse non-empty DB without --force"
fi
assert_contains "$REFUSED_OUT" "already contains" "non-empty DB refusal"

if NO_YES_OUT="$(DATABASE_URL="$DST_URL" bash "$ROOT/scripts/db-restore.sh" --dump "$DUMP_FILE" --force </dev/null 2>&1)"; then
  fail "restore --force without --yes should fail in non-interactive mode"
fi
assert_contains "$NO_YES_OUT" "confirmation" "non-interactive confirmation refusal"

DATABASE_URL="$DST_URL" bash "$ROOT/scripts/db-restore.sh" --dump "$DUMP_FILE" --force --yes >/dev/null
DATABASE_URL="$DST_URL" bash "$ROOT/scripts/db-verify.sh" --dump "$DUMP_FILE" --check-db --live >/dev/null

# Test 6: Corrupted dump fails checksum in both verify and restore, leaving
#         fresh EMPTY_DB completely untouched (0 tables).
CORRUPT_DUMP="$TMP_DIR/corrupt.dump"
cp "$DUMP_FILE" "$CORRUPT_DUMP"
printf 'corrupted-bytes' >> "$CORRUPT_DUMP"
cp "$MANIFEST_FILE" "$TMP_DIR/corrupt.manifest.json"

if VERIFY_BAD_DUMP="$(bash "$ROOT/scripts/db-verify.sh" --dump "$CORRUPT_DUMP" 2>&1)"; then
  fail "verify should fail on corrupted dump"
fi
assert_contains "$VERIFY_BAD_DUMP" "sha256 mismatch" "corrupted dump verify error"

if RESTORE_BAD_DUMP="$(DATABASE_URL="$EMPTY_URL" bash "$ROOT/scripts/db-restore.sh" --dump "$CORRUPT_DUMP" 2>&1)"; then
  fail "restore should fail on corrupted dump"
fi
assert_contains "$RESTORE_BAD_DUMP" "checksum mismatch" "corrupted dump restore error"
EMPTY_TABLES="$(psql "$EMPTY_URL" -X -At -c "select count(*) from information_schema.tables where table_schema = 'public'")"
assert_eq "0" "$EMPTY_TABLES" "failed restore left no partial tables"

# Test 7: Corrupted manifest JSON and tampered row count fail verify.
BAD_MANIFEST="$TMP_DIR/bad.manifest.json"
printf '{not-json' > "$BAD_MANIFEST"
if bash "$ROOT/scripts/db-verify.sh" --dump "$DUMP_FILE" --manifest "$BAD_MANIFEST" >/dev/null 2>&1; then
  fail "verify should fail on invalid manifest JSON"
fi

TAMPERED_MANIFEST="$TMP_DIR/tampered.manifest.json"
node -e '
  const fs = require("node:fs");
  const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  m.tableCounts.tasks = 999;
  fs.writeFileSync(process.argv[2], JSON.stringify(m));
' "$MANIFEST_FILE" "$TAMPERED_MANIFEST"
if TAMPER_OUT="$(DATABASE_URL="$DST_URL" bash "$ROOT/scripts/db-verify.sh" --dump "$DUMP_FILE" --manifest "$TAMPERED_MANIFEST" --check-db 2>&1)"; then
  fail "verify --check-db should fail on row count mismatch"
fi
assert_contains "$TAMPER_OUT" "row count mismatch for tasks" "tampered row count detection"

# Test 8: Wrong credentials / unreachable port fails cleanly without printing password.
BAD_URL="postgres://wronguser:supersecretpass99@127.0.0.1:1/nonexistent"
if BAD_CONN_OUT="$(DATABASE_URL="$BAD_URL" bash "$ROOT/scripts/db-backup.sh" --output "$TMP_DIR/never.dump" 2>&1)"; then
  fail "backup with unreachable DB should fail"
fi
assert_not_contains "$BAD_CONN_OUT" "supersecretpass99" "connection error must not leak password"
[ ! -e "$TMP_DIR/never.dump" ] || fail "failed backup should not leave dump file"

# Test 9: Live verify detects a missing migration and task/history status drift.
psql "$DST_URL" -X -v ON_ERROR_STOP=1 -c "delete from schema_migrations where name = '004_task_templates.sql';" >/dev/null
if MISSING_MIG_OUT="$(DATABASE_URL="$DST_URL" bash "$ROOT/scripts/db-verify.sh" --live 2>&1)"; then
  fail "live verify should fail when a migration is missing"
fi
assert_contains "$MISSING_MIG_OUT" "missing migration '004_task_templates.sql'" "missing migration detection"

# Restore the missing migration row, then introduce task status vs history drift.
psql "$DST_URL" -X -v ON_ERROR_STOP=1 -c "insert into schema_migrations (name) values ('004_task_templates.sql');" >/dev/null
psql "$DST_URL" -X -v ON_ERROR_STOP=1 -c "update tasks set status = 'paid' where id = '44444444-4444-4444-8444-444444444444';" >/dev/null
if DRIFT_OUT="$(DATABASE_URL="$DST_URL" bash "$ROOT/scripts/db-verify.sh" --live 2>&1)"; then
  fail "live verify should fail when task status disagrees with latest task_events"
fi
assert_contains "$DRIFT_OUT" "disagrees with latest task_events.to_status" "status/history drift detection"

printf 'ALL DB BACKUP / RESTORE / VERIFY TESTS PASSED\n'
