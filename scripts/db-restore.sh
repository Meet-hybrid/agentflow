#!/usr/bin/env bash
# Safely restore an AgentFlow custom-format Postgres backup after verifying
# its manifest SHA-256 hash.
#
# Usage:
#   DATABASE_URL=... bash scripts/db-restore.sh --dump PATH [--manifest PATH] [--force] [--yes]
#
# Safety:
#   - Verifies manifest JSON and dump SHA-256 BEFORE touching the database.
#   - Refuses to restore into a non-empty database unless --force is passed.
#   - Requires interactive confirmation with --force unless --yes is passed.
#   - Restores inside a single transaction (--single-transaction --exit-on-error)
#     so failures on a fresh database leave no partial data.
#   - Runs pending migrations to bring the database to the expected version.
#   - Never prints DATABASE_URL or passwords.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DUMP_PATH=""
MANIFEST_PATH=""
FORCE=0
ASSUME_YES=0
SKIP_MIGRATE=0

usage() {
  cat <<'EOF'
Usage: bash scripts/db-restore.sh --dump PATH [options]

Options:
  --dump PATH        Path to the compressed custom-format .dump file (required)
  --manifest PATH    Path to the manifest JSON (default: <dump>.manifest.json)
  --force            Allow restoring into a database that already contains tables
  --yes              Skip interactive confirmation prompt (for automated tests/CI)
  --skip-migrate     Do not run pending SQL migrations after restore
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
  printf 'db-restore: error: %s\n' "$(sanitize_text "$1")" >&2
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
    --dump)
      [ "$#" -ge 2 ] || die "--dump requires a path"
      DUMP_PATH="$2"
      shift 2
      ;;
    --manifest)
      [ "$#" -ge 2 ] || die "--manifest requires a path"
      MANIFEST_PATH="$2"
      shift 2
      ;;
    --force)
      FORCE=1
      shift
      ;;
    --yes)
      ASSUME_YES=1
      shift
      ;;
    --skip-migrate)
      SKIP_MIGRATE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      if [ -z "$DUMP_PATH" ]; then
        DUMP_PATH="$1"
        shift
      else
        die "unknown argument: $1"
      fi
      ;;
  esac
done

require_cmd pg_restore
require_cmd psql
require_cmd node

[ -n "$DUMP_PATH" ] || die "--dump PATH is required"
[ -f "$DUMP_PATH" ] || die "dump file not found: $DUMP_PATH"

if [ -z "$MANIFEST_PATH" ]; then
  if [[ "$DUMP_PATH" == *.dump ]]; then
    MANIFEST_PATH="${DUMP_PATH%.dump}.manifest.json"
  else
    MANIFEST_PATH="${DUMP_PATH}.manifest.json"
  fi
fi
[ -f "$MANIFEST_PATH" ] || die "manifest file not found: $MANIFEST_PATH"

if [ -z "${DATABASE_URL:-}" ] && [ -z "${PGDATABASE:-}" ]; then
  die "DATABASE_URL (or PG* connection variables) must be set"
fi

# 1. Verify manifest structure and dump SHA-256 BEFORE touching the database.
EXPECTED_SHA256="$(node -e '
  const fs = require("node:fs");
  let data;
  try {
    data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  } catch (e) {
    process.stderr.write("invalid manifest JSON: " + e.message + "\n");
    process.exit(1);
  }
  if (!data || typeof data.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(data.sha256)) {
    process.stderr.write("manifest is missing a valid 64-char hex sha256\n");
    process.exit(1);
  }
  if (typeof data.tableCounts !== "object" || data.tableCounts === null) {
    process.stderr.write("manifest is missing tableCounts\n");
    process.exit(1);
  }
  process.stdout.write(data.sha256.toLowerCase());
' "$MANIFEST_PATH")" || die "manifest validation failed"

ACTUAL_SHA256="$(compute_sha256 "$DUMP_PATH" | tr '[:upper:]' '[:lower:]')"
if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
  die "checksum mismatch: expected ${EXPECTED_SHA256}, got ${ACTUAL_SHA256}"
fi

# Verify archive readability before mutating the target DB.
ERR_FILE="$(mktemp)"
cleanup() {
  rm -f "$ERR_FILE"
}
trap cleanup EXIT

if ! pg_restore --list "$DUMP_PATH" >/dev/null 2>"$ERR_FILE"; then
  die "dump archive is unreadable: $(cat "$ERR_FILE")"
fi

# 2. Check target database connectivity and table presence.
TARGET_DB="$(psql_query "select current_database()")"
TABLE_COUNT="$(psql_query "select count(*) from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'")"

if [ "${TABLE_COUNT:-0}" -gt 0 ]; then
  if [ "$FORCE" -ne 1 ]; then
    die "target database '${TARGET_DB}' already contains ${TABLE_COUNT} table(s); pass --force to overwrite"
  fi
  if [ "$ASSUME_YES" -ne 1 ]; then
    if [ ! -t 0 ]; then
      die "--force requires interactive confirmation or --yes in non-interactive shells"
    fi
    printf 'WARNING: This will replace existing tables in database "%s". Type "restore" to continue: ' "$TARGET_DB"
    read -r reply
    if [ "$reply" != "restore" ]; then
      die "restore cancelled by operator"
    fi
  fi
  psql_query "drop schema public cascade; create schema public;" >/dev/null
fi

# 3. Restore atomically inside a single transaction so a failure leaves no
#    partial data on a fresh database.
if [ -n "${DATABASE_URL:-}" ]; then
  if ! pg_restore --single-transaction --exit-on-error --no-owner --no-privileges --dbname="$DATABASE_URL" "$DUMP_PATH" 2>"$ERR_FILE"; then
    die "pg_restore failed (rolled back): $(cat "$ERR_FILE")"
  fi
else
  if ! pg_restore --single-transaction --exit-on-error --no-owner --no-privileges "$DUMP_PATH" 2>"$ERR_FILE"; then
    die "pg_restore failed (rolled back): $(cat "$ERR_FILE")"
  fi
fi

# 4. Run pending SQL migrations to ensure the restored schema reaches the
#    current application migration version.
if [ "$SKIP_MIGRATE" -ne 1 ]; then
  if [ -n "${DATABASE_URL:-}" ] && [ -f "$ROOT/apps/api/src/db/migrate-cli.ts" ]; then
    if ! node "$ROOT/apps/api/src/db/migrate-cli.ts" >"$ERR_FILE" 2>&1; then
      die "post-restore migration failed: $(cat "$ERR_FILE")"
    fi
  fi
fi

FINAL_MIGRATION="$(psql_query "select coalesce(max(name), '') from schema_migrations" 2>/dev/null || true)"
printf 'restore completed: database=%s migration=%s sha256=%s\n' \
  "$TARGET_DB" "${FINAL_MIGRATION:-none}" "$ACTUAL_SHA256"
