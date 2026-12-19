#!/usr/bin/env bash
# Create a compressed custom-format Postgres backup and JSON verification manifest.
#
# Usage:
#   DATABASE_URL=... bash scripts/db-backup.sh [--output PATH] [--backup-dir DIR]
#
# Safety:
#   - Refuses to overwrite an existing dump or manifest file.
#   - Takes connection settings from the environment (DATABASE_URL or PG*).
#   - Never prints DATABASE_URL, passwords, or connection credentials.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BACKUP_DIR="${AGENTFLOW_BACKUP_DIR:-$ROOT/.agentflow/backups}"
OUTPUT_PATH=""

CORE_TABLES=(
  users
  agents
  tasks
  applications
  submissions
  chain_ops
  task_events
  reviews
  disputes
  chain_events
  artifacts
  task_templates
  arbiter_decisions
)

usage() {
  cat <<'EOF'
Usage: bash scripts/db-backup.sh [options]

Options:
  --output PATH      Exact output path for the dump file (.dump)
  --backup-dir DIR   Directory for timestamped backups (default: AGENTFLOW_BACKUP_DIR or .agentflow/backups)
  -h, --help         Show this help message

Connection settings are read from DATABASE_URL (or standard PG* variables).
EOF
}

sanitize_text() {
  local text="$1"
  if [ -n "${DATABASE_URL:-}" ]; then
    text="${text//${DATABASE_URL}/[REDACTED]}"
  fi
  if [ -n "${PGPASSWORD:-}" ]; then
    text="${text//${PGPASSWORD}/[REDACTED]}"
  fi
  printf '%s' "$text" | sed -E \
    -e 's|([a-zA-Z][a-zA-Z0-9+.-]*://)[^/@[:space:]]+@|\1[REDACTED]@|g' \
    -e 's/(password|passwd|pwd)=[^[:space:],;]+/\1=[REDACTED]/gi'
}

die() {
  printf 'db-backup: error: %s\n' "$(sanitize_text "$1")" >&2
  exit 1
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    node -e '
      const fs = require("node:fs");
      const crypto = require("node:crypto");
      const h = crypto.createHash("sha256");
      h.update(fs.readFileSync(process.argv[1]));
      process.stdout.write(h.digest("hex"));
    ' "$file"
  fi
}

psql_query() {
  local sql="$1"
  local err_file
  err_file="$(mktemp)"
  local out
  if [ -n "${DATABASE_URL:-}" ]; then
    if ! out="$(psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -At -c "$sql" 2>"$err_file")"; then
      local err
      err="$(cat "$err_file")"
      rm -f "$err_file"
      die "database query failed: ${err:-connection error}"
    fi
  else
    if ! out="$(psql -X -v ON_ERROR_STOP=1 -At -c "$sql" 2>"$err_file")"; then
      local err
      err="$(cat "$err_file")"
      rm -f "$err_file"
      die "database query failed: ${err:-connection error}"
    fi
  fi
  rm -f "$err_file"
  printf '%s' "$out"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --output)
      [ "$#" -ge 2 ] || die "--output requires a path"
      OUTPUT_PATH="$2"
      shift 2
      ;;
    --backup-dir)
      [ "$#" -ge 2 ] || die "--backup-dir requires a directory"
      BACKUP_DIR="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown argument: $1"
      ;;
  esac
done

require_cmd pg_dump
require_cmd psql
require_cmd node

if [ -z "${DATABASE_URL:-}" ] && [ -z "${PGDATABASE:-}" ]; then
  die "DATABASE_URL (or PG* connection variables) must be set"
fi

if [ -n "$OUTPUT_PATH" ]; then
  DUMP_PATH="$OUTPUT_PATH"
  mkdir -p "$(dirname "$DUMP_PATH")"
else
  mkdir -p "$BACKUP_DIR"
  STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
  DUMP_PATH="$BACKUP_DIR/agentflow-${STAMP}.dump"
fi

if [[ "$DUMP_PATH" == *.dump ]]; then
  MANIFEST_PATH="${DUMP_PATH%.dump}.manifest.json"
else
  MANIFEST_PATH="${DUMP_PATH}.manifest.json"
fi

# Never overwrite an existing backup or manifest.
if [ -e "$DUMP_PATH" ]; then
  die "refusing to overwrite existing dump file: $DUMP_PATH"
fi
if [ -e "$MANIFEST_PATH" ]; then
  die "refusing to overwrite existing manifest file: $MANIFEST_PATH"
fi

TMP_DUMP="${DUMP_PATH}.tmp.$$"
TMP_MANIFEST="${MANIFEST_PATH}.tmp.$$"
ERR_FILE="$(mktemp)"
cleanup() {
  rm -f "$TMP_DUMP" "$TMP_MANIFEST" "$ERR_FILE"
}
trap cleanup EXIT

# Verify connectivity and gather metadata before dumping.
DB_NAME="$(psql_query "select current_database()")"
[ -n "$DB_NAME" ] || die "could not determine database name"

HAS_MIGRATIONS="$(psql_query "select to_regclass('public.schema_migrations') is not null")"
if [ "$HAS_MIGRATIONS" = "t" ]; then
  APPLIED_MIGRATIONS="$(psql_query "select coalesce(json_agg(name order by name), '[]'::json) from schema_migrations")"
  MIGRATION_VERSION="$(psql_query "select coalesce(max(name), '') from schema_migrations")"
else
  APPLIED_MIGRATIONS="[]"
  MIGRATION_VERSION=""
fi

# Collect exact row counts for every existing core table.
COUNTS_LINES=""
for tbl in "${CORE_TABLES[@]}"; do
  exists="$(psql_query "select to_regclass('public.${tbl}') is not null")"
  if [ "$exists" = "t" ]; then
    cnt="$(psql_query "select count(*) from \"public\".\"${tbl}\"")"
    COUNTS_LINES+="${tbl}=${cnt}"$'\n'
  fi
done

# Create compressed custom-format dump.
if [ -n "${DATABASE_URL:-}" ]; then
  if ! pg_dump --format=custom --compress=6 --no-owner --no-privileges --file="$TMP_DUMP" "$DATABASE_URL" 2>"$ERR_FILE"; then
    die "pg_dump failed: $(cat "$ERR_FILE")"
  fi
else
  if ! pg_dump --format=custom --compress=6 --no-owner --no-privileges --file="$TMP_DUMP" 2>"$ERR_FILE"; then
    die "pg_dump failed: $(cat "$ERR_FILE")"
  fi
fi

DUMP_SHA256="$(compute_sha256 "$TMP_DUMP")"
DUMP_BYTES="$(wc -c < "$TMP_DUMP" | tr -d '[:space:]')"
CREATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

node -e '
  const fs = require("node:fs");
  const [outPath, createdAt, database, dumpFile, dumpBytes, sha256, migrationVersion, appliedJson, countsRaw] = process.argv.slice(1);
  const tableCounts = {};
  for (const line of countsRaw.split("\n")) {
    if (!line.includes("=")) continue;
    const [k, v] = line.split("=");
    tableCounts[k] = Number(v);
  }
  const manifest = {
    schemaVersion: 1,
    createdAt,
    database,
    dumpFile,
    dumpBytes: Number(dumpBytes),
    sha256,
    migrationVersion: migrationVersion || null,
    appliedMigrations: JSON.parse(appliedJson),
    tableCounts,
  };
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
' "$TMP_MANIFEST" "$CREATED_AT" "$DB_NAME" "$(basename "$DUMP_PATH")" "$DUMP_BYTES" "$DUMP_SHA256" "$MIGRATION_VERSION" "$APPLIED_MIGRATIONS" "$COUNTS_LINES"

chmod 600 "$TMP_DUMP" "$TMP_MANIFEST"
mv -n "$TMP_DUMP" "$DUMP_PATH"
mv -n "$TMP_MANIFEST" "$MANIFEST_PATH"

printf 'backup created: dump=%s manifest=%s sha256=%s migration=%s\n' \
  "$DUMP_PATH" "$MANIFEST_PATH" "$DUMP_SHA256" "${MIGRATION_VERSION:-none}"
