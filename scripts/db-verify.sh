#!/usr/bin/env bash
# Checks a backup against its manifest and a restored database, or, with --live,
# checks the current database on its own. Read-only in both modes.
set -euo pipefail

usage() {
  echo "usage: DATABASE_URL=... bash scripts/db-verify.sh <dump>" >&2
  echo "       DATABASE_URL=... bash scripts/db-verify.sh --live" >&2
  exit 2
}

[[ $# -eq 1 ]] || usage
: "${DATABASE_URL:?set DATABASE_URL without printing it}"
PSQL_BIN="${PSQL_BIN:-psql}"
PG_RESTORE_BIN="${PG_RESTORE_BIN:-pg_restore}"
SHA256SUM_BIN="${SHA256SUM_BIN:-sha256sum}"
export PGOPTIONS="${PGOPTIONS:-} -c default_transaction_read_only=on"

# Runs the SQL on stdin. psql fills in :'name' variables there, but not in -c.
query() {
  "$PSQL_BIN" -XAtq -v ON_ERROR_STOP=1 --dbname="$DATABASE_URL" "$@"
}

verify_live() {
  local migrations_dir problems=0 found applied migration_file migration_name
  migrations_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/apps/api/src/db/migrations"
  report() {
    echo "$1" >&2
    problems=1
  }

  found="$(query <<< "select to_regclass('public.schema_migrations') is not null")"
  if [[ "$found" != "t" ]]; then
    echo "no migrations have been applied to this database" >&2
    exit 1
  fi
  applied="$(query <<< "select name from schema_migrations")"
  for migration_file in "$migrations_dir"/*.sql; do
    migration_name="${migration_file##*/}"
    [[ "$migration_name" == *.down.sql ]] && continue
    grep -Fxq -- "$migration_name" <<< "$applied" || report "missing migration: $migration_name"
  done
  # The checks below need the current schema.
  [[ "$problems" == 0 ]] || exit 1

  # An operation is orphaned when its task is gone, or when it is still marked
  # submitted an hour after the network could last have accepted it.
  found="$(query <<'SQL'
select 'orphaned chain operation: ' || o.id || ' (' ||
       case when t.id is null then 'its task does not exist'
            else 'still submitted after it expired' end || ')'
from chain_ops o
left join tasks t on t.id = o.task_id
where t.id is null
   or (o.status = 'submitted' and o.max_time < now() - interval '1 hour')
order by o.id
SQL
)"
  [[ -z "$found" ]] || report "$found"

  found="$(query <<'SQL'
select 'task state disagrees with its history: ' || t.id || ' (task ' || t.status ||
       ', history ' || coalesce(e.to_status, 'none') || ')'
from tasks t
left join lateral (
  select to_status from task_events
  where task_id = t.id and to_status is not null
  order by id desc limit 1
) e on true
where e.to_status is distinct from t.status
order by t.id
SQL
)"
  [[ -z "$found" ]] || report "$found"

  [[ "$problems" == 0 ]] || exit 1
  echo "live database verified: migrations, chain operations, and task history agree"
}

case "$1" in
  --live)
    verify_live
    exit 0
    ;;
  -*) usage ;;
esac

dump="$1"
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

expected_migration="$(manifest_value migration)"
actual_migration="$(query <<< "select name from schema_migrations order by name desc limit 1")"
[[ "${actual_migration:-none}" == "${expected_migration:-none}" ]] || {
  echo "applied migration version does not match manifest" >&2
  exit 1
}

expected_tables="$(manifest_value table_count)"
seen=0
while IFS= read -r entry; do
  table="${entry#table.}"
  table="${table%%=*}"
  expected_count="${entry#*=}"
  [[ -n "$table" && "$expected_count" =~ ^[0-9]+$ ]] || {
    echo "invalid table entry in manifest" >&2
    exit 1
  }
  exists="$(query -v table="$table" \
    <<< "select count(*) from pg_tables where schemaname = 'public' and tablename = :'table'")"
  [[ "$exists" == "1" ]] || {
    echo "expected table is missing: $table" >&2
    exit 1
  }
  actual_count="$(query -v table="$table" <<< 'select count(*) from public.:"table"')"
  [[ "$actual_count" == "$expected_count" ]] || {
    echo "row count mismatch for table: $table" >&2
    exit 1
  }
  seen=$((seen + 1))
done < <(grep '^table\.' "$manifest" || true)

[[ "$seen" == "$expected_tables" ]] || {
  echo "manifest table count is incomplete" >&2
  exit 1
}
echo "dump, manifest, migration version, and table counts verified"
