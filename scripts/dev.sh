#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

API_HEALTH_URL="${AGENTFLOW_API_HEALTH_URL:-http://127.0.0.1:8787/health}"
HEALTH_TIMEOUT_SECONDS="${AGENTFLOW_API_HEALTH_TIMEOUT_SECONDS:-60}"
RESTART_DELAY_SECONDS="${AGENTFLOW_DEV_RESTART_DELAY_SECONDS:-2}"
SHUTDOWN_TIMEOUT_SECONDS=10
STARTUP_DEADLINE=$((SECONDS + HEALTH_TIMEOUT_SECONDS))

api_pid=""
web_pid=""
stopping=0
ready_once=0

job_is_running() {
  jobs -pr | grep -qx "$1"
}

stop_service_command() {
  local command_pid="$1"
  local windows_pid=""
  local attempt
  if [[ "$OSTYPE" == msys* || "$OSTYPE" == cygwin* ]]; then
    windows_pid="$(ps -l -p "$command_pid" | awk 'NR == 2 { print $4 }')"
    if [[ "$windows_pid" =~ ^[0-9]+$ ]]; then
      local powershell_script
      local encoded_script
      powershell_script="\$root = [int]$windows_pid
\$processes = @(Get-CimInstance Win32_Process)
function Get-ChildPids([int]\$parent) {
  foreach (\$process in \$processes) {
    if ([int]\$process.ParentProcessId -eq \$parent) {
      Get-ChildPids ([int]\$process.ProcessId)
      [int]\$process.ProcessId
    }
  }
}
\$processIds = @(Get-ChildPids \$root) + \$root
foreach (\$processId in \$processIds) {
  Stop-Process -Id \$processId -Force -ErrorAction SilentlyContinue
}"
      encoded_script="$(printf '%s' "$powershell_script" | iconv -f UTF-8 -t UTF-16LE | base64 -w 0)"
      if ! powershell.exe -NoProfile -NonInteractive -EncodedCommand "$encoded_script" \
        >/dev/null 2>&1; then
        printf '[dev] failed to stop Windows process tree rooted at PID %s\n' \
          "$windows_pid" >&2
      fi
    else
      kill -TERM "$command_pid" 2>/dev/null || true
      for (( attempt = 1; attempt <= SHUTDOWN_TIMEOUT_SECONDS * 5; attempt++ )); do
        job_is_running "$command_pid" || break
        sleep 0.2
      done
      if job_is_running "$command_pid"; then
        kill -KILL "$command_pid" 2>/dev/null || true
      fi
    fi
  else
    kill -TERM "$command_pid" 2>/dev/null || true
    for (( attempt = 1; attempt <= SHUTDOWN_TIMEOUT_SECONDS * 5; attempt++ )); do
      job_is_running "$command_pid" || break
      sleep 0.2
    done
    if job_is_running "$command_pid"; then
      kill -KILL "$command_pid" 2>/dev/null || true
    fi
  fi
  [ -z "$command_pid" ] || wait "$command_pid" 2>/dev/null || true
  exit 0
}

run_service() {
  local service="$1"
  local package="$2"
  local command_pid=""
  local status

  trap 'stop_service_command "$command_pid"' INT TERM HUP
  while true; do
    pnpm --recursive --stream --filter "$package" run dev &
    command_pid=$!
    if wait "$command_pid"; then
      status=0
    else
      status=$?
    fi
    command_pid=""

    if [ "$status" -eq 0 ]; then
      printf '[dev] %s stopped\n' "$service"
      exit 0
    fi

    printf '[dev] %s exited with status %s; restarting in %s seconds\n' \
      "$service" "$status" "$RESTART_DELAY_SECONDS"
    sleep "$RESTART_DELAY_SECONDS"
  done
}

wait_for_api() {
  local deadline="$1"
  while (( SECONDS < deadline )); do
    if curl --fail --silent --show-error --max-time 2 "$API_HEALTH_URL" >/dev/null 2>&1; then
      return 0
    fi
    if ! job_is_running "$api_pid"; then
      return 1
    fi
    sleep 1
  done
  return 2
}

stop_runner() {
  local pid="$1"
  local attempt
  [ -z "$pid" ] && return
  if job_is_running "$pid"; then
    kill -TERM "$pid" 2>/dev/null || true
    for (( attempt = 1; attempt <= SHUTDOWN_TIMEOUT_SECONDS * 5; attempt++ )); do
      job_is_running "$pid" || break
      sleep 0.2
    done
    if job_is_running "$pid"; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
  fi
  wait "$pid" 2>/dev/null || true
}

cleanup() {
  local exit_code=$?
  (( stopping )) && return
  stopping=1
  trap - INT TERM HUP EXIT
  printf '\n[dev] stopping API and web...\n'
  stop_runner "$api_pid"
  stop_runner "$web_pid"
  exit "$exit_code"
}

trap cleanup INT TERM HUP EXIT

run_service api @agentflow/api &
api_pid=$!
run_service web @agentflow/web &
web_pid=$!

while true; do
  if (( ready_once )); then
    readiness_deadline=$((SECONDS + HEALTH_TIMEOUT_SECONDS))
  else
    readiness_deadline="$STARTUP_DEADLINE"
  fi

  if wait_for_api "$readiness_deadline"; then
    if (( ! ready_once )); then
      printf '[dev] API is ready; web is running (Vite defaults to http://localhost:5173)\n'
      ready_once=1
    fi
  else
    readiness_status=$?
    if [ "$readiness_status" -eq 2 ]; then
      printf '[dev] API did not become ready within %s seconds\n' "$HEALTH_TIMEOUT_SECONDS" >&2
      exit 1
    fi
  fi

  while job_is_running "$api_pid" && job_is_running "$web_pid"; do
    sleep 0.2
  done

  if ! job_is_running "$api_pid"; then
    if wait "$api_pid"; then service_status=0; else service_status=$?; fi
    api_pid=""
  else
    if wait "$web_pid"; then service_status=0; else service_status=$?; fi
    web_pid=""
  fi

  if [ "$service_status" -eq 0 ]; then
    exit 0
  fi

  printf '[dev] service supervisor exited with status %s; stopping the other service\n' \
    "$service_status"
  exit "$service_status"
done
