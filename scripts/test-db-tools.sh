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

database_prefix="agentflow_db_tools_test_${$}_${RANDOM}"
source_database="${database_prefix}_source"
restore_database="${database_prefix}_restore"
nonempty_database="${database_prefix}_nonempty"
missing_migration_database="${database_prefix}_missing"
source_url="$(database_url "$source_database")"
restore_url="$(database_url "$restore_database")"
nonempty_url="$(database_url "$nonempty_database")"
missing_migration_url="$(database_url "$missing_migration_database")"
dump="$work_dir/seed.dump"

create_database "$source_database"
create_database "$restore_database"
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
SQL

DATABASE_URL="$source_url" "$BASH" "$SCRIPT_DIR/db-backup.sh" "$dump"
DATABASE_URL="$source_url" "$BASH" "$SCRIPT_DIR/db-verify.sh" "$dump"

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

latest_migration="$("$PSQL_BIN" -XAt --dbname="$source_url" \
  -c 'select name from schema_migrations order by name desc limit 1')"
[[ -n "$latest_migration" ]] || fail "source database has no applied migration"
"$PSQL_BIN" -X --set=ON_ERROR_STOP=1 --set=migration="$latest_migration" \
  --dbname="$source_url" -c "delete from schema_migrations where name = :'migration'" >/dev/null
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
