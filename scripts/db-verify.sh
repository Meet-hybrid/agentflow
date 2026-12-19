#!/usr/bin/env bash
# Verify AgentFlow backup archives, restored databases, and live DB consistency.
#
# Usage:
#   bash scripts/db-verify.sh --dump PATH [--manifest PATH] [--check-db]
#   DATABASE_URL=... bash scripts/db-verify.sh --live
#
# Checks:
#   Dump mode (--dump):
#     - Manifest JSON is valid and complete
#     - Dump SHA-256 matches manifest
#     - Dump archive can be read by pg_restore --list
#   With --check-db (requires DATABASE_URL / PG*):
#     - Every expected core table exists
#     - Core table row counts match the manifest
#     - Applied migration version matches the manifest
#   Live mode (--live, requires DATABASE_URL / PG*):
#     - Every SQL migration in apps/api/src/db/migrations/ is applied
#     - Core tables exist
#     - No orphaned chain_ops (missing task, duplicate in-flight submitted ops,
#       or approved task with no submitted/confirmed approve op)
#     - No task row whose status disagrees with its latest task_events to_status
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MIGRATIONS_DIR="$ROOT/apps/api/src/db/migrations"
DUMP_PATH=""
MANIFEST_PATH=""
CHECK_DB=0
LIVE_MODE=0

REQUIRED_TABLES=(
  schema_migrations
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
  indexer_state
)

usage() {
  cat <<'EOF'
Usage:
  bash scripts/db-verify.sh --dump PATH [--manifest PATH] [--check-db]
  DATABASE_URL=... bash scripts/db-verify.sh --live

Options:
  --dump PATH        Verify dump readability, manifest schema, and SHA-256
  --manifest PATH    Manifest JSON path (default: <dump>.manifest.json)
  --check-db         Also compare the live database tables, row counts, and migration version against the manifest
  --live             Run live database consistency checks (migrations, orphaned chain_ops, task/history agreement)
  -h, --help         Show this help message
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
  printf 'db-verify: error: %s\n' "$(sanitize_text "$1")" >&2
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
    --check-db)
      CHECK_DB=1
      shift
      ;;
    --live)
      LIVE_MODE=1
      shift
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

if [ -z "$DUMP_PATH" ] && [ "$LIVE_MODE" -ne 1 ]; then
  usage >&2
  die "specify --dump PATH and/or --live"
fi

require_cmd node

ERR_FILE="$(mktemp)"
cleanup() {
  rm -f "$ERR_FILE"
}
trap cleanup EXIT

ERRORS=0
record_failure() {
  printf 'db-verify: FAIL: %s\n' "$(sanitize_text "$1")" >&2
  ERRORS=$((ERRORS + 1))
}

# ---------------------------------------------------------------------------
# Dump & manifest checks
# ---------------------------------------------------------------------------
if [ -n "$DUMP_PATH" ]; then
  require_cmd pg_restore
  [ -f "$DUMP_PATH" ] || die "dump file not found: $DUMP_PATH"
  if [ -z "$MANIFEST_PATH" ]; then
    if [[ "$DUMP_PATH" == *.dump ]]; then
      MANIFEST_PATH="${DUMP_PATH%.dump}.manifest.json"
    else
      MANIFEST_PATH="${DUMP_PATH}.manifest.json"
    fi
  fi
  [ -f "$MANIFEST_PATH" ] || die "manifest file not found: $MANIFEST_PATH"

  MANIFEST_PARSED="$(node -e '
    const fs = require("node:fs");
    let m;
    try {
      m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    } catch (e) {
      process.stderr.write("invalid manifest JSON: " + e.message + "\n");
      process.exit(1);
    }
    if (!m || typeof m.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(m.sha256)) {
      process.stderr.write("manifest missing valid sha256\n");
      process.exit(1);
    }
    if (typeof m.tableCounts !== "object" || m.tableCounts === null || Array.isArray(m.tableCounts)) {
      process.stderr.write("manifest missing tableCounts object\n");
      process.exit(1);
    }
    if (typeof m.database !== "string" || m.database.length === 0) {
      process.stderr.write("manifest missing database name\n");
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({
      sha256: m.sha256.toLowerCase(),
      migrationVersion: m.migrationVersion || "",
      tableCounts: m.tableCounts,
    }));
  ' "$MANIFEST_PATH")" || die "manifest validation failed"

  EXPECTED_SHA256="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).sha256)' "$MANIFEST_PARSED")"
  ACTUAL_SHA256="$(compute_sha256 "$DUMP_PATH" | tr '[:upper:]' '[:lower:]')"
  if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
    record_failure "dump sha256 mismatch: expected ${EXPECTED_SHA256}, got ${ACTUAL_SHA256}"
  fi

  if ! pg_restore --list "$DUMP_PATH" >/dev/null 2>"$ERR_FILE"; then
    record_failure "dump archive cannot be read by pg_restore: $(cat "$ERR_FILE")"
  fi

  if [ "$CHECK_DB" -eq 1 ]; then
    require_cmd psql
    if [ -z "${DATABASE_URL:-}" ] && [ -z "${PGDATABASE:-}" ]; then
      die "DATABASE_URL (or PG* connection variables) must be set for --check-db"
    fi

    # Verify required tables exist.
    for tbl in "${REQUIRED_TABLES[@]}"; do
      exists="$(psql_query "select to_regclass('public.${tbl}') is not null")"
      if [ "$exists" != "t" ]; then
        record_failure "expected table missing from database: ${tbl}"
      fi
    done

    # Verify migration version matches manifest.
    EXPECTED_MIGRATION="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).migrationVersion)' "$MANIFEST_PARSED")"
    ACTUAL_MIGRATION="$(psql_query "select coalesce(max(name), '') from schema_migrations")"
    if [ -n "$EXPECTED_MIGRATION" ] && [ "$ACTUAL_MIGRATION" != "$EXPECTED_MIGRATION" ]; then
      record_failure "migration version mismatch: manifest=${EXPECTED_MIGRATION}, db=${ACTUAL_MIGRATION:-none}"
    fi

    # Verify row counts match manifest for every listed core table.
    while IFS='=' read -r tbl expected_count; do
      [ -n "$tbl" ] || continue
      if ! [[ "$tbl" =~ ^[a-z_][a-z0-9_]*$ ]]; then
        record_failure "invalid table name in manifest: ${tbl}"
        continue
      fi
      exists="$(psql_query "select to_regclass('public.${tbl}') is not null")"
      if [ "$exists" != "t" ]; then
        record_failure "manifest table missing from database: ${tbl}"
        continue
      fi
      actual_count="$(psql_query "select count(*) from \"public\".\"${tbl}\"")"
      if [ "$actual_count" != "$expected_count" ]; then
        record_failure "row count mismatch for ${tbl}: manifest=${expected_count}, db=${actual_count}"
      fi
    done < <(node -e '
      const tc = JSON.parse(process.argv[1]).tableCounts;
      for (const [k, v] of Object.entries(tc)) {
        process.stdout.write(`${k}=${v}\n`);
      }
    ' "$MANIFEST_PARSED")
  fi
fi

# ---------------------------------------------------------------------------
# Live database consistency checks
# ---------------------------------------------------------------------------
if [ "$LIVE_MODE" -eq 1 ]; then
  require_cmd psql
  if [ -z "${DATABASE_URL:-}" ] && [ -z "${PGDATABASE:-}" ]; then
    die "DATABASE_URL (or PG* connection variables) must be set for --live"
  fi

  # 1. Verify expected core tables exist.
  for tbl in "${REQUIRED_TABLES[@]}"; do
    exists="$(psql_query "select to_regclass('public.${tbl}') is not null")"
    if [ "$exists" != "t" ]; then
      record_failure "live check: missing table '${tbl}'"
    fi
  done

  if [ "$ERRORS" -eq 0 ]; then
    # 2. Check for missing migrations compared to apps/api/src/db/migrations/*.sql.
    if [ -d "$MIGRATIONS_DIR" ]; then
      APPLIED_LIST="$(psql_query "select name from schema_migrations order by name")"
      for mig_path in "$MIGRATIONS_DIR"/*.sql; do
        [ -e "$mig_path" ] || continue
        mig_name="$(basename "$mig_path")"
        if ! printf '%s\n' "$APPLIED_LIST" | grep -Fxq "$mig_name"; then
          record_failure "live check: missing migration '${mig_name}'"
        fi
      done
    fi

    # 3. Check for orphaned chain operations:
    #    - chain_ops whose task_id does not exist in tasks
    #    - tasks with more than one submitted (in-flight) chain_op
    #    - tasks stuck in 'approved' without a submitted/confirmed approve op
    ORPHAN_OPS="$(psql_query "
      select count(*) from chain_ops c
      left join tasks t on t.id = c.task_id
      where t.id is null
    ")"
    if [ "${ORPHAN_OPS:-0}" -gt 0 ]; then
      record_failure "live check: found ${ORPHAN_OPS} orphaned chain_ops referencing missing tasks"
    fi

    DUP_INFLIGHT="$(psql_query "
      select count(*) from (
        select task_id from chain_ops where status = 'submitted' group by task_id having count(*) > 1
      ) s
    ")"
    if [ "${DUP_INFLIGHT:-0}" -gt 0 ]; then
      record_failure "live check: found ${DUP_INFLIGHT} task(s) with multiple submitted chain_ops"
    fi

    ORPHAN_APPROVED="$(psql_query "
      select count(*) from tasks t
      where t.status = 'approved'
        and not exists (
          select 1 from chain_ops c
          where c.task_id = t.id and c.action = 'approve' and c.status in ('submitted', 'confirmed')
        )
    ")"
    if [ "${ORPHAN_APPROVED:-0}" -gt 0 ]; then
      record_failure "live check: found ${ORPHAN_APPROVED} approved task(s) without an active or confirmed approve chain_op"
    fi

    # 4. Check for task rows whose status disagrees with the latest history event
    #    (most recent task_events row with a non-null to_status).
    STATE_MISMATCH="$(psql_query "
      select count(*) from tasks t
      join lateral (
        select e.to_status
        from task_events e
        where e.task_id = t.id and e.to_status is not null
        order by e.id desc
        limit 1
      ) latest on true
      where t.status <> latest.to_status
    ")"
    if [ "${STATE_MISMATCH:-0}" -gt 0 ]; then
      record_failure "live check: found ${STATE_MISMATCH} task(s) whose status disagrees with latest task_events.to_status"
    fi
  fi
fi

if [ "$ERRORS" -gt 0 ]; then
  printf 'db-verify: failed with %d error(s)\n' "$ERRORS" >&2
  exit 1
fi

printf 'db-verify: OK\n'
