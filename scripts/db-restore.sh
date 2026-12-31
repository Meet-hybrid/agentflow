#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "usage: DATABASE_URL=... bash scripts/db-restore.sh <dump> [--force] [--yes]" >&2
  exit 2
}

[[ $# -ge 1 ]] || usage
dump="$1"
shift
force=0
yes=0
for arg in "$@"; do
  case "$arg" in
    --force) force=1 ;;
    --yes) yes=1 ;;
    *) usage ;;
  esac
done

: "${DATABASE_URL:?set DATABASE_URL without printing it}"
PSQL_BIN="${PSQL_BIN:-psql}"
PG_RESTORE_BIN="${PG_RESTORE_BIN:-pg_restore}"
SHA256SUM_BIN="${SHA256SUM_BIN:-sha256sum}"
PNPM_BIN="${PNPM_BIN:-pnpm}"
manifest="${dump}.manifest"

[[ -r "$dump" && -r "$manifest" ]] || {
  echo "dump or manifest is not readable" >&2
  exit 1
}
manifest_value() {
  awk -F= -v key="$1" '$1 == key { sub(/^[^=]*=/, ""); print; exit }' "$manifest"
}
expected_hash="$(manifest_value sha256)"
actual_hash="$("$SHA256SUM_BIN" "$dump" | awk '{print $1}')"
[[ -n "$expected_hash" && "$actual_hash" == "$expected_hash" ]] || {
  echo "dump hash does not match manifest" >&2
  exit 1
}
"$PG_RESTORE_BIN" --list "$dump" >/dev/null

# A newer pg_restore writes settings that an older server rejects on restore.
server_major="$("$PSQL_BIN" -XAt --dbname="$DATABASE_URL" \
  -c "select current_setting('server_version_num')::int / 10000")"
client_major="$("$$PG_RESTORE_BIN" --version | sed -E 's/^[^0-9]*([0-9]+).*/\1/')"
if ((client_major > server_major)); then
  echo "pg_restore $client_major is newer than the Postgres $server_major server; use pg_restore $server_major" >&2
  exit 1
fi
tables="$("$PSQL_BIN" -XAt --dbname="$DATABASE_URL" \
  -c "select count(*) from pg_tables where schemaname = 'public'")"
if [[ "$tables" != "0" && "$force" != 1 ]]; then
  echo "target database is not empty; pass --force to replace existing objects" >&2
  exit 1
fi
if [[ "$yes" != 1 ]]; then
  read -r -p "Restore $dump into the selected database? [y/N] " answer
  [[ "$answer" == "y" || "$answer" == "Y" ]] || {
    echo "restore cancelled" >&2
    exit 1
  }
fi

restore_args=(--single-transaction --no-owner)
if [[ "$force" == 1 ]]; then
  restore_args+=(--clean --if-exists)
fi
"$PG_RESTORE_BIN" "${restore_args[@]}" --dbname="$DATABASE_URL" "$dump"
"$PNPM_BIN" --filter @agentflow/api migrate
expected_migration=""
for migration_file in apps/api/src/db/migrations/*.sql; do
  [[ -f "$migration_file" ]] || continue
  migration_name="${migration_file##*/}"
  [[ "$migration_name" > "$expected_migration" ]] && expected_migration="$migration_name"
done
actual_migration="$("$PSQL_BIN" -XAt --dbname="$DATABASE_URL" \
  -c "select name from schema_migrations order by name desc limit 1")"
if [[ -z "$expected_migration" || "$actual_migration" != "$expected_migration" ]]; then
  echo "restored database did not reach the current migration version" >&2
  exit 1
fi
echo "restore and migrations completed"
