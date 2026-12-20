#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "usage: DATABASE_URL=... bash scripts/db-verify.sh <dump>" >&2
  exit 2
fi
: "${DATABASE_URL:?set DATABASE_URL without printing it}"
PSQL_BIN="${PSQL_BIN:-psql}"
PG_RESTORE_BIN="${PG_RESTORE_BIN:-pg_restore}"
SHA256SUM_BIN="${SHA256SUM_BIN:-sha256sum}"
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
actual_migration="$("$PSQL_BIN" -XAt --dbname="$DATABASE_URL" \
  -c "select name from schema_migrations order by name desc limit 1")"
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
  exists="$("$PSQL_BIN" -XAt --dbname="$DATABASE_URL" -v table="$table" \
    -c "select count(*) from pg_tables where schemaname = 'public' and tablename = :'table'")"
  [[ "$exists" == "1" ]] || {
    echo "expected table is missing: $table" >&2
    exit 1
  }
  actual_count="$("$PSQL_BIN" -XAt --dbname="$DATABASE_URL" -v table="$table" \
    -c 'select count(*) from public.:"table"')"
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
