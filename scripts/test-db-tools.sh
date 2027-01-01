#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PSQL_BIN="${PSQL_BIN:-psql}"
PG_DUMP_BIN="${PG_DUMP_BIN:-pg_dump}"
PG_RESTORE_BIN="${PG_RESTORE_BIN:-pg_restore}"
SHA256SUM_BIN="${SHA256SUM_BIN:-sha256sum}"
PNPM_BIN="${PNPM_BIN:-pnpm}"
ADMIN_DATABASE_URL="${AGENTFLOW_DB_TOOLS_TEST_ADMIN_URL:-}"
created_databases=()
work_dir=""

fail() {
  printf 'db-tools test failed: %s\n' "$*" >&2
  exit 1
}

if [[ -z "$ADMIN_DATABASE_URL" ]]; then
  fail "set AGENTFLOW_DB_TOOLS_TEST_ADMIN_URL to a dedicated test PostgreSQL database URL"
fi

case "$ADMIN_DATABASE_URL" in
  postgres://*|postgresql://*) ;;
  *) fail "AGENTFLOW_DB_TOOLS_TEST_ADMIN_URL must be a PostgreSQL URI" ;;
esac

for binary in "$PSQL_BIN" "$PG_DUMP_BIN" "$PG_RESTORE_BIN" "$SHA256SUM_BIN" "$PNPM_BIN"; do
  command -v "$binary" >/dev/null 2>&1 || fail "required command is unavailable: $binary"
done

url_scheme="${ADMIN_DATABASE_URL%%://*}"
url_remainder="${ADMIN_DATABASE_URL#*://}"
[[ "$url_remainder" == */* ]] || fail "the admin URL must include a database path"
url_authority="${url_remainder%%/*}"
url_database_query="${url_remainder#*/}"
url_database="${url_database_query%%\?*}"
[[ -n "$url_authority" && -n "$url_database" ]] || fail "the admin URL must include a host and database"
url_query=""
if [[ "$url_database_query" == *\?* ]]; then
  url_query="?${url_database_query#*\?}"
fi

database_url() {
  printf '%s://%s/%s%s' "$url_scheme" "$url_authority" "$1" "$url_query"
}

if ! "$PSQL_BIN" -XAt --dbname="$ADMIN_DATABASE_URL" -c 'select 1' >/dev/null; then
  fail "could not connect to the configured test PostgreSQL instance"
fi

cd "$REPO_ROOT"
work_dir="$REPO_ROOT/.db-tools-test.$$.$RANDOM.$RANDOM"
[[ ! -e "$work_dir" ]] || fail "test workspace already exists"
mkdir "$work_dir"

cleanup() {
  local status=$?
  local database
  trap - EXIT
  for database in "${created_databases[@]}"; do
    if ! "$PSQL_BIN" -X --set=ON_ERROR_STOP=1 --dbname="$ADMIN_DATABASE_URL" \
      -c "DROP DATABASE IF EXISTS \"$database\"" >/dev/null 2>&1; then
      printf 'could not remove test database %s\n' "$database" >&2
      status=1
    fi
  done
  if [[ -n "$work_dir" && -d "$work_dir" ]]; then
    rm -rf "$work_dir"
  fi
  exit "$status"
}
trap cleanup EXIT

create_database() {
  local database="$1"
  local exists
  exists="$("$PSQL_BIN" -XAt --dbname="$ADMIN_DATABASE_URL" \
    -c "select 1 from pg_database where datname = '$database'")"
  [[ -z "$exists" ]] || fail "refusing to use an existing database: $database"
  "$PSQL_BIN" -X --set=ON_ERROR_STOP=1 --dbname="$ADMIN_DATABASE_URL" \
    -c "CREATE DATABASE \"$database\"" >/dev/null
  created_databases+=("$database")
}

expect_failure() {
  local description="$1"
  shift
  if "$@" >/dev/null 2>&1; then
    fail "$description unexpectedly succeeded"
  fi
  printf 'ok: %s\n' "$description"
}

# Also checks that the command failed for the expected reason.
expect_failure_with() {
  local description="$1" reason="$2" output
  shift 2
  if output="$("$@" 2>&1)"; then
    fail "$description unexpectedly succeeded"
  fi
  [[ "$output" == *"$reason"* ]] || fail "$description failed for another reason: $output"
  printf 'ok: %s\n' "$description"
}

source_sql() {
  "$PSQL_BIN" -Xq --set=ON_ERROR_STOP=1 --dbname="$source_url" "$@" >/dev/null
}

database_prefix="agentflow_db_tools_test_${$}_${RANDOM}"
source_database="${database_prefix}_source"
restore_database="${database_prefix}_restore"
busy_database="${database_prefix}_busy"
nonempty_database="${database_prefix}_nonempty"
missing_migration_database="${database_prefix}_missing"
source_url="$(database_url "$source_database")"
restore_url="$(database_url "$restore_database")"
busy_url="$(database_url "$busy_database")"
nonempty_url="$(database_url "$nonempty_database")"
missing_migration_url="$(database_url "$missing_migration_database")"
dump="$work_dir/seed.dump"

create_database "$source_database"
create_database "$restore_database"
create_database "$busy_database"
create_database "$nonempty_database"
create_database "$missing_migration_database"

DATABASE_URL="$source_url" "$PNPM_BIN" --filter @agentflow/api migrate
"$PSQL_BIN" -X --set=ON_ERROR_STOP=1 --dbname="$source_url" <<'SQL'
create table public.db_tools_test_rows (
  id text primary key,
  payload text not null
);
insert into public.db_tools_test_rows (id, payload) values
  ('alpha', 'first seeded row'),
  ('beta', 'second seeded row');
insert into users (id, stellar_address)
values ('00000000-0000-4000-8000-000000000001', 'G' || repeat('A', 55));
insert into tasks (id, onchain_id, client_id, title, description, acceptance_criteria, task_type,
  spec, spec_sha256, asset_code, asset_contract, amount, deadline, max_duration_seconds, status)
values ('00000000-0000-4000-8000-000000000002', repeat('a', 64),
  '00000000-0000-4000-8000-000000000001', 'Seeded task', 'Seeded', 'Seeded', 'csv-aggregate',
  '{}', repeat('b', 64), 'XLM', 'C' || repeat('A', 55), 1, now() + interval '1 day', 60, 'open');
insert into task_events (task_id, actor_type, action, from_status, to_status)
values ('00000000-0000-4000-8000-000000000002', 'system', 'create', null, 'draft'),
  ('00000000-0000-4000-8000-000000000002', 'chain', 'sync', 'draft', 'open'),
  ('00000000-0000-4000-8000-000000000002', 'agent', 'apply', null, null);
insert into chain_ops (id, task_id, action, contract_fn, signer, requested_by_type,
  requested_by_id, status, tx_hash, unsigned_xdr, max_time, from_status)
values ('00000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000002', 'refund',
  'refund', 'G' || repeat('A', 55), 'user', '00000000-0000-4000-8000-000000000001', 'submitted',
  'seeded-tx', 'seeded-xdr', now() + interval '5 minutes', 'open');
SQL

DATABASE_URL="$source_url" "$BASH" "$SCRIPT_DIR/db-backup.sh" "$dump"
DATABASE_URL="$source_url" "$BASH" "$SCRIPT_DIR/db-verify.sh" "$dump"

for tool in pg_dump pg_restore; do
  printf '#!/usr/bin/env bash\necho "%s (PostgreSQL) 99.1"\n' "$tool" > "$work_dir/$tool-99"
  chmod +x "$work_dir/$tool-99"
done
expect_failure_with "refusing to back up with a newer pg_dump" "pg_dump 99 is newer" \
  env DATABASE_URL="$source_url" PG_DUMP_BIN="$work_dir/pg_dump-99" \
  "$BASH" "$SCRIPT_DIR/db-backup.sh" "$work_dir/newer.dump"
expect_failure_with "refusing to restore with a newer pg_restore" "pg_restore 99 is newer" \
  env DATABASE_URL="$restore_url" PG_RESTORE_BIN="$work_dir/pg_restore-99" \
  "$BASH" "$SCRIPT_DIR/db-restore.sh" "$dump" --yes

corrupt_dump="$work_dir/corrupt.dump"
cp "$dump" "$corrupt_dump"
printf 'corrupt' >> "$corrupt_dump"
cp "$dump.manifest" "$corrupt_dump.manifest"
expect_failure "rejecting a corrupt dump during verification" \
  env DATABASE_URL="$source_url" "$BASH" "$SCRIPT_DIR/db-verify.sh" "$corrupt_dump"
expect_failure "rejecting a corrupt dump during restore" \
  env DATABASE_URL="$restore_url" "$BASH" "$SCRIPT_DIR/db-restore.sh" "$corrupt_dump" --yes

corrupt_manifest_dump="$work_dir/corrupt-manifest.dump"
cp "$dump" "$corrupt_manifest_dump"
awk -F= -v bad_hash=0000000000000000000000000000000000000000000000000000000000000000 \
  'BEGIN { OFS = "=" } $1 == "sha256" { $2 = bad_hash; replaced = 1 } { print } END { if (!replaced) exit 1 }' \
  "$dump.manifest" > "$corrupt_manifest_dump.manifest"
expect_failure "rejecting a corrupt manifest during verification" \
  env DATABASE_URL="$source_url" "$BASH" "$SCRIPT_DIR/db-verify.sh" "$corrupt_manifest_dump"
expect_failure "rejecting a corrupt manifest during restore" \
  env DATABASE_URL="$restore_url" "$BASH" "$SCRIPT_DIR/db-restore.sh" "$corrupt_manifest_dump" --yes

invalid_user="agentflow_db_tools_invalid_${$}_${RANDOM}"
invalid_password="not-a-real-password-${RANDOM}"
source_remainder="${source_url#*://}"
source_authority="${source_remainder%%/*}"
source_tail="${source_remainder#"$source_authority"}"
source_host="${source_authority##*@}"
invalid_credentials_url="$url_scheme://$invalid_user:$invalid_password@$source_host$source_tail"
expect_failure "rejecting wrong database credentials" \
  env DATABASE_URL="$invalid_credentials_url" "$BASH" "$SCRIPT_DIR/db-verify.sh" "$dump"

"$PSQL_BIN" -X --set=ON_ERROR_STOP=1 --dbname="$nonempty_url" \
  -c 'create table public.preexisting_test_table (id integer primary key)' >/dev/null
expect_failure "refusing to restore into a nonempty database" \
  env DATABASE_URL="$nonempty_url" "$BASH" "$SCRIPT_DIR/db-restore.sh" "$dump" --yes

DATABASE_URL="$restore_url" "$BASH" "$SCRIPT_DIR/db-restore.sh" "$dump" --yes
DATABASE_URL="$restore_url" "$BASH" "$SCRIPT_DIR/db-verify.sh" "$dump"
source_rows="$("$PSQL_BIN" -XAt --dbname="$source_url" \
  -c 'select id || chr(124) || payload from public.db_tools_test_rows order by id')"
restored_rows="$("$PSQL_BIN" -XAt --dbname="$restore_url" \
  -c 'select id || chr(124) || payload from public.db_tools_test_rows order by id')"
[[ "$source_rows" == "$restored_rows" ]] || fail "restored rows do not match the seeded source rows"
printf 'ok: restored rows match the source\n'

# The app keeps writing during a backup: this row arrives just before the dump runs.
cat > "$work_dir/pg_dump-busy" <<SH
#!/usr/bin/env bash
if [[ "\$1" != --version ]]; then
  "$PSQL_BIN" -Xq --dbname="$source_url" \
    -c "insert into public.db_tools_test_rows values ('late', 'written during the backup')"
fi
exec "$PG_DUMP_BIN" "\$@"
SH
chmod +x "$work_dir/pg_dump-busy"
DATABASE_URL="$source_url" PG_DUMP_BIN="$work_dir/pg_dump-busy" \
  "$BASH" "$SCRIPT_DIR/db-backup.sh" "$work_dir/busy.dump"
DATABASE_URL="$busy_url" "$BASH" "$SCRIPT_DIR/db-restore.sh" "$work_dir/busy.dump" --yes
DATABASE_URL="$busy_url" "$BASH" "$SCRIPT_DIR/db-verify.sh" "$work_dir/busy.dump"
printf 'ok: a backup taken during writes matches its manifest\n'

printf '#!/usr/bin/env bash\n[[ "$1" == --version ]] && exec "%s" --version\nexit 1\n' "$PG_DUMP_BIN" \
  > "$work_dir/pg_dump-broken"
chmod +x "$work_dir/pg_dump-broken"
expect_failure_with "reporting a failed pg_dump" "pg_dump failed" \
  env DATABASE_URL="$source_url" PG_DUMP_BIN="$work_dir/pg_dump-broken" \
  "$BASH" "$SCRIPT_DIR/db-backup.sh" "$work_dir/broken.dump"
[[ -z "$(find "$work_dir" -name 'broken.dump*')" ]] || fail "a failed backup left files behind"

# Live mode checks the current database without a dump.
live_check=(env DATABASE_URL="$source_url" "$BASH" "$SCRIPT_DIR/db-verify.sh" --live)
"${live_check[@]}"
source_sql -c "update chain_ops set max_time = now() - interval '2 hours'"
expect_failure_with "finding an operation still submitted after it expired" \
  "orphaned chain operation" "${live_check[@]}"
source_sql -c "update chain_ops set status = 'confirmed'"
source_sql -c "update tasks set status = 'paid'"
expect_failure_with "finding a task that disagrees with its history" \
  "task state disagrees with its history" "${live_check[@]}"
source_sql -c "update tasks set status = 'open'"
"${live_check[@]}"
expect_failure "rejecting a live check when Postgres is unreachable" \
  env DATABASE_URL="postgres://127.0.0.1:1/unreachable" "$BASH" "$SCRIPT_DIR/db-verify.sh" --live

latest_migration="$("$PSQL_BIN" -XAt --dbname="$source_url" \
  -c 'select name from schema_migrations order by name desc limit 1')"
[[ -n "$latest_migration" ]] || fail "source database has no applied migration"
source_sql --set=migration="$latest_migration" \
  <<< "delete from schema_migrations where name = :'migration'"
expect_failure_with "finding a missing migration in a live database" \
  "missing migration: $latest_migration" "${live_check[@]}"
missing_migration_dump="$work_dir/missing-migration.dump"
DATABASE_URL="$source_url" "$BASH" "$SCRIPT_DIR/db-backup.sh" "$missing_migration_dump"

noop_pnpm="$work_dir/noop-pnpm"
cat > "$noop_pnpm" <<'SH'
#!/usr/bin/env bash
exit 0
SH
chmod +x "$noop_pnpm"
expect_failure "rejecting a restore that did not reach the current migration" \
  env DATABASE_URL="$missing_migration_url" PNPM_BIN="$noop_pnpm" \
  "$BASH" "$SCRIPT_DIR/db-restore.sh" "$missing_migration_dump" --yes

printf 'database backup, restore, verification, and safety tests passed\n'
