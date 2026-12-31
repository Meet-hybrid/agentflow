#!/usr/bin/env bash
set -euo pipefail

: "${DATABASE_URL:?set DATABASE_URL without printing it}"
PSQL_BIN="${PSQL_BIN:-psql}"
PG_DUMP_BIN="${PG_DUMP_BIN:-pg_dump}"
SHA256SUM_BIN="${SHA256SUM_BIN:-sha256sum}"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
dump="${1:-agentflow-${stamp}.dump}"
manifest="${dump}.manifest"
lock="${dump}.lock"
partial="${dump}.partial.$$"
partial_manifest="${manifest}.partial.$$"

umask 077
mkdir -p "$(dirname "$dump")"
if [[ -e "$dump" || -L "$dump" || -e "$manifest" || -L "$manifest" ]]; then
  echo "refusing to overwrite an existing dump or manifest" >&2
  exit 1
fi
if ! mkdir "$lock" 2>/dev/null; then
  echo "backup already in progress for this path" >&2
  exit 1
fi
cleanup() {
  rm -f "$partial" "$partial_manifest"
  rmdir "$lock" 2>/dev/null || true
}
trap cleanup EXIT

# A newer pg_dump writes settings that an older server rejects on restore.
server_major="$("$PSQL_BIN" -XAt --dbname="$DATABASE_URL" \
  -c "select current_setting('server_version_num')::int / 10000")"
client_major="$("$$PG_DUMP_BIN" --version | sed -E 's/^[^0-9]*([0-9]+).*/\1/')"
if ((client_major > server_major)); then
  echo "pg_dump $client_major is newer than the Postgres $server_major server; use pg_dump $server_major" >&2
  exit 1
fi
"$PG_DUMP_BIN" --dbname="$DATABASE_URL" --format=custom --no-owner --file="$partial"
dump_hash="$("$SHA256SUM_BIN" "$partial" | awk '{print $1}')"
database="$("$PSQL_BIN" -XAt --dbname="$DATABASE_URL" -c 'select current_database()')"
migration="$("$PSQL_BIN" -XAt --dbname="$DATABASE_URL" -c \
  "select name from schema_migrations order by name desc limit 1")"
counts="$("$PSQL_BIN" -XAt --dbname="$DATABASE_URL" <<'SQL'
select format('select %L, count(*) from %I.%I', tablename, schemaname, tablename)
from pg_tables
where schemaname = 'public'
order by tablename
\gexec
SQL
)"

{
  printf 'created_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'database=%s\n' "$database"
  printf 'migration=%s\n' "${migration:-none}"
  printf 'sha256=%s\n' "$dump_hash"
  printf 'table_count=%s\n' "$(printf '%s\n' "$counts" | awk 'NF { n++ } END { print n+0 }')"
  while IFS='|' read -r table count; do
    [[ -n "$table" ]] && printf 'table.%s=%s\n' "$table" "$count"
  done <<< "$counts"
} > "$partial_manifest"

if [[ -e "$dump" || -L "$dump" || -e "$manifest" || -L "$manifest" ]]; then
  echo "refusing to overwrite an existing dump or manifest" >&2
  exit 1
fi
mv "$partial" "$dump"
mv "$partial_manifest" "$manifest"
echo "backup created: $dump"
