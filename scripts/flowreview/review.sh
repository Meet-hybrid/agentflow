#!/usr/bin/env bash
#
# FlowReview — review assistant for pull requests.
#
# After CI finishes on a pull request, FlowReview reads the PR's code as git
# objects, checks it against the issues it would close (requirements.py), looks
# for warning signs (analyze.py, signals.py), and keeps exactly ONE sticky
# comment per pull request plus an informational commit status. The PR's title
# and description are never used as evidence.
#
# It never approves, never merges, never checks out or executes pull-request
# code, and never touches labels or settings. It is advisory only:
# required CODEOWNER review and FlowGuard are unchanged.
#
# Normally invoked by .github/workflows/flowreview.yml. See docs/FLOWREVIEW.md.
#
# Environment:
#   GH_TOKEN                  required  token with pull-requests:write and statuses:write
#   FLOWREVIEW_REPO          required  owner/repo
#   FLOWREVIEW_RUN_ID        required  the completed `CI` workflow run
#   FLOWREVIEW_LOGIN         optional  comment author to update (default: github-actions[bot])
#   FLOWREVIEW_DRY_RUN       optional  set to 1 to print the comment instead of posting
#   REVIEW_MAINTAINERS        optional  logins whose comments count as review requests
#   REVIEW_PYTHON             optional  Python with the Claude SDK installed
#   REQUIREMENT_CHECK         optional  set to "on" to run the requirement check
#   ANTHROPIC_API_KEY         optional  needed when the requirement check is on
#
# Exit codes: 0 = handled or deliberately skipped, 1 = FlowReview could not run.

set -euo pipefail

MARKER='<!-- flowreview -->'
HERE="$(cd "$(dirname "$0")" && pwd)"

log() { printf 'flowreview: %s\n' "$*"; }
fail() {
  printf '::error::flowreview: %s\n' "$*" >&2
  exit 1
}

: "${GH_TOKEN:?GH_TOKEN must be set}"
: "${FLOWREVIEW_REPO:?FLOWREVIEW_REPO must be set}"
: "${FLOWREVIEW_RUN_ID:?FLOWREVIEW_RUN_ID must be set}"

# Values below reach API paths or git refspecs, so constrain them first.
[[ "$FLOWREVIEW_RUN_ID" =~ ^[0-9]+$ ]] \
  || fail "FLOWREVIEW_RUN_ID must be a numeric workflow run ID, got: ${FLOWREVIEW_RUN_ID}"
[[ "$FLOWREVIEW_REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] \
  || fail "FLOWREVIEW_REPO must be owner/repo, got: ${FLOWREVIEW_REPO}"

FLOWREVIEW_LOGIN="${FLOWREVIEW_LOGIN:-github-actions[bot]}"
FLOWREVIEW_DRY_RUN="${FLOWREVIEW_DRY_RUN:-0}"
REVIEW_MAINTAINERS="${REVIEW_MAINTAINERS:-}"
api_key="${ANTHROPIC_API_KEY:-}"
unset ANTHROPIC_API_KEY
API="repos/${FLOWREVIEW_REPO}"

for tool in gh jq git python3; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is required but was not found on PATH"
done

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# ---------------------------------------------------------------------------
# 1. Resolve the CI run and its pull request.
# ---------------------------------------------------------------------------
run_json=$(gh api "${API}/actions/runs/${FLOWREVIEW_RUN_ID}") \
  || fail "cannot read workflow run ${FLOWREVIEW_RUN_ID}"

run_event=$(jq -r '.event // ""' <<<"$run_json")
run_conclusion=$(jq -r '.conclusion // ""' <<<"$run_json")
head_sha=$(jq -r '.head_sha // ""' <<<"$run_json")
head_branch=$(jq -r '.head_branch // ""' <<<"$run_json")
head_owner=$(jq -r '.head_repository.owner.login // ""' <<<"$run_json")
pr_number=$(jq -r '.pull_requests[0].number // empty' <<<"$run_json")

if [[ "$run_event" != "pull_request" ]]; then
  log "run ${FLOWREVIEW_RUN_ID} event is '${run_event}', not a pull_request run — nothing to review."
  exit 0
fi
if [[ "$run_conclusion" == "cancelled" ]]; then
  log "run ${FLOWREVIEW_RUN_ID} was cancelled — staying quiet."
  exit 0
fi
[[ "$head_sha" =~ ^[0-9a-f]{40}$ ]] || fail "run ${FLOWREVIEW_RUN_ID} has no usable head SHA"

if [[ -z "$pr_number" && -n "$head_owner" && -n "$head_branch" ]]; then
  # workflow_run payloads do not always carry pull_requests for fork heads.
  pr_number=$(gh api -X GET "${API}/pulls" -f state=open -f "head=${head_owner}:${head_branch}" \
    --jq '.[0].number // empty' 2>/dev/null || true)
fi
if [[ ! "$pr_number" =~ ^[0-9]+$ ]]; then
  log "no open pull request found for ${head_owner:-?}:${head_branch:-?} — nothing to review."
  exit 0
fi

pr_json=$(gh api "${API}/pulls/${pr_number}") || fail "cannot read pull request #${pr_number}"
if [[ "$(jq -r '.head.sha' <<<"$pr_json")" != "$head_sha" ]]; then
  log "PR #${pr_number} moved past ${head_sha:0:12} — a newer CI run will be reviewed instead."
  exit 0
fi
base_ref=$(jq -r '.base.ref' <<<"$pr_json")
[[ "$base_ref" =~ ^[A-Za-z0-9._/-]+$ ]] || fail "unexpected base branch name: ${base_ref}"

# ---------------------------------------------------------------------------
# 2. Fetch the PR head as git objects only — nothing from it is checked out.
# ---------------------------------------------------------------------------
git fetch --quiet --no-tags origin \
  "+refs/heads/${base_ref}:refs/flowreview/base" \
  "+refs/pull/${pr_number}/head:refs/flowreview/head" \
  || fail "cannot fetch base and head of PR #${pr_number}"
[[ "$(git rev-parse refs/flowreview/head)" == "$head_sha" ]] || {
  log "PR #${pr_number} head changed while fetching — skipping stale review."
  exit 0
}

# ---------------------------------------------------------------------------
# 3. Run the checks. Each writes JSON; compose.py turns it into the comment.
# ---------------------------------------------------------------------------
base_rev=refs/flowreview/base head_rev=refs/flowreview/head
python3 "$HERE/analyze.py" "$base_rev" "$head_rev" >"$WORK/analysis.json" \
  || fail "analyzer failed for PR #${pr_number}"
python3 "$HERE/collect.py" "$FLOWREVIEW_REPO" "$pr_number" "$FLOWREVIEW_RUN_ID" "$REVIEW_MAINTAINERS" \
  >"$WORK/context.json" || fail "cannot collect the details of PR #${pr_number}"
python3 "$HERE/signals.py" "$WORK/context.json" "$base_rev" "$head_rev" >"$WORK/signals.json" \
  || fail "rule checks failed for PR #${pr_number}"
# Only this step sees the API key.
ANTHROPIC_API_KEY="$api_key" "${REVIEW_PYTHON:-python3}" "$HERE/requirements.py" \
  "$WORK/context.json" "$base_rev" "$head_rev" >"$WORK/requirements.json" \
  || fail "requirement check failed for PR #${pr_number}"

# ---------------------------------------------------------------------------
# 4. Compose the comment and the commit status.
# ---------------------------------------------------------------------------
body_file="$WORK/body.md"
python3 "$HERE/compose.py" FlowReview docs/FLOWREVIEW.md "$head_sha" \
  "$WORK/context.json" "$WORK/analysis.json" "$WORK/signals.json" "$WORK/requirements.json" \
  "$body_file" "$WORK/status.json" || fail "cannot write the review of PR #${pr_number}"
state=$(jq -r '.state' "$WORK/status.json")
description=$(jq -r '.description' "$WORK/status.json")

if [[ "$FLOWREVIEW_DRY_RUN" == "1" ]]; then
  log "dry run — status ${state}: ${description}"
  cat "$body_file"
  exit 0
fi

# ---------------------------------------------------------------------------
# 5. Upsert the single sticky comment.
# ---------------------------------------------------------------------------
existing_id=$(gh api -X GET "${API}/issues/${pr_number}/comments" -f per_page=100 --paginate \
  --jq ".[] | select(.user.login == \"${FLOWREVIEW_LOGIN}\" and (.body | startswith(\"${MARKER}\"))) | .id" \
  2>/dev/null | head -n1 || true)

if [[ "$existing_id" =~ ^[0-9]+$ ]]; then
  gh api -X PATCH "${API}/issues/comments/${existing_id}" -F "body=@${body_file}" >/dev/null \
    || fail "cannot update comment ${existing_id} on PR #${pr_number}"
  log "updated review comment on PR #${pr_number} (${state}: ${description})."
else
  gh api -X POST "${API}/issues/${pr_number}/comments" -F "body=@${body_file}" >/dev/null \
    || fail "cannot comment on PR #${pr_number}"
  log "posted review comment on PR #${pr_number} (${state}: ${description})."
fi

# No status when the check is off, so it cannot look like a pass or a failure.
# Informational only: not a required check, and FlowGuard ignores it.
[[ "$state" == "none" ]] && exit 0
gh api -X POST "${API}/statuses/${head_sha}" -f state="$state" -f context="FlowReview / requirements" \
  -f description="$description" >/dev/null || fail "cannot set the status on ${head_sha:0:12}"
