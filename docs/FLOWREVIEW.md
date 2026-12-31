# FlowReview

**FlowReview is an AgentFlow automation tool. It is NOT an official Drips or
Stellar bot.**

FlowReview checks whether a pull request really does what its issues ask for.
After CI finishes on a pull request, it posts **one** comment (updated in place
on every push) with a result per requirement and a list of things to look at
closely before approving.

FlowReview is **advisory only**. It never approves, never merges, and is not a
CODEOWNER. Required maintainer review, [FlowGuard](FLOWGUARD.md) and branch
protection are unchanged: a maintainer still reads the change and approves it,
and FlowGuard merges only after that approval.

```
PR opened / updated -> CI -> FlowBot (CI status) + FlowReview (is it done?)
                                         |
                       maintainer reviews and approves
                                         |
                      FlowGuard scans and merges the approved head
```

## What it checks

Rules run in `scripts/flowreview/analyze.py`. Like FlowGuard they read git
objects only and never build or run pull-request code.

| Risk | Rule |
| --- | --- |
| 🔴 high | `require_auth` removed from contract code |
| 🔴 high | contract upgrade path added (`update_current_contract`, `update_current_contract_wasm`) |
| 🔴 high | Cargo build script (`build.rs` at a crate root, or `build = "…"`) |
| 🔴 high | changes under `.github/`, `scripts/`, `.vscode/`, `.devcontainer/`, or shell/batch files |
| 🔴 high | dependency from git, another registry, or a path outside the repository |
| 🟠 medium | new or changed dependency (normal, dev or build) in `Cargo.toml` / `package.json` |
| 🟠 medium | `unsafe`, `.unwrap()`, `.expect(` or `panic!` added to contract code (test-only code excluded) |
| 🟠 medium | contract code changed with no test change |
| 🟠 medium | more than 800 changed lines |

Contract code means `.rs` files in crates that build a `cdylib`. Files under
`tests/`, `#[cfg(test)] mod …;` modules and `*.test.ts`-style files count as
tests.

## Does the code do what the issues ask?

**This check is off by default** because it uses paid Claude API credit. While
it is off, the comment says so and no commit status is set; every other check
still runs. See [Setup](#setup) to turn it on.

`requirements.py` takes each bullet under **Scope** and **Acceptance criteria**
of every issue the merge would close, and asks Claude to find it in the code.
Claude can search and read the whole repository as it would be after the merge,
so it can tell code that is used from code that is only there. Items an issue
lists as out of scope, non-goals or optional are not counted.

**It never sees the pull request's title, description, commit messages or the
author's comments.** Only the issue, maintainers' review requests, and the code
count.

| Result | Meaning |
| --- | --- |
| ✅ Done | the code does it, and the quoted line was found in the file |
| 🟠 Partly done | some of it is missing, or a test for it fails in CI |
| ❌ Missing | not in the code |
| ❔ Not proven | Claude could not tell, or its quote was not in the file |
| ⚪ Not checked | the check did not run; the comment says why |

Claude's answer is checked by script before it is posted: requirements come
from the issue text, every quoted line must exist, and test results come from
the CI log (web tests per file, Rust tests per test).

The comment also warns before merging when a merge would close an issue that is
unfinished, or assigned to someone other than the author. Closing an issue as
completed pays its assignee and cannot be undone.

Earlier review requests from maintainers are listed as fixed or not fixed.

The result is also a commit status, `FlowReview / requirements`. **It never
blocks a merge**: it is not a required check and FlowGuard ignores it.

**It can be wrong.** Comments in the code can still try to steer it, so treat
it as a careful first read, not a decision.

### Setup

1. Create an API key at [platform.claude.com](https://platform.claude.com)
   (Settings → API keys). Put a spend limit on its workspace. The model,
   `claude-opus-5-6`, needs 30-day data retention.
2. In this repository: **Settings → Secrets and variables → Actions**, set the
   repository secret `ANTHROPIC_API_KEY`, and the repository **variable**
   `REQUIREMENT_CHECK` to `on`. Delete the variable to turn the check off.
3. The next CI run on a pull request uses it. To refresh a pull request now:
   **Actions → FlowReview → Run workflow**, with its CI run ID.

Each CI run on a pull request that closes an issue is one check. Reading stops
at about $2 or 40 steps per check (`REVIEW_MAX_COST`, `REVIEW_MAX_TURNS`), after
which one last request asks for the answer. If a safety filter declines a
request, the API may answer with another Claude model.

## How the pull request was made

`signals.py` adds four warnings. They are hints with innocent explanations too
(pairing, a deliberate rewrite), not accusations:

- commits from a GitHub account other than the author's;
- the same change in another recent pull request;
- code the author wrote that disappeared while merging the base branch;
- tests removed, skipped, or with fewer assertions.

## Deadline reminders

`flowreview-reminders.yml` runs daily. When the repository **variable**
`REVIEW_DEADLINE` (such as `2027-01-08`) is set, it comments 5 and 2 days before
on open pull requests where a maintainer is waiting and the author has neither
pushed nor replied. Each reminder is posted once. The label
`waiting-on-maintainer` skips a pull request. Nothing is ever closed.

## Security model

- Runs on `workflow_run` after `CI`, so fork pull requests get the same review.
- Checks out the **default branch only**, without persisted credentials; the
  pull request head is fetched as git objects and never checked out, built or
  executed.
- Permissions: `contents: read`, `actions: read`, `issues: read`,
  `pull-requests: write` (comment only) and `statuses: write`.
- Only the requirement check receives the API key. Its Python packages are
  pinned by hash, and Claude can only search, list and read files.
- @-mentions, images, links and HTML in Claude's text are neutralized.
- Every value reaching an API path or git refspec is validated first.

## Testing

```bash
bash scripts/flowreview/test-review.sh
```

The regression tests build a throwaway repository with one branch per rule,
and run the other checks against a stand-in for Claude (no network, no key). They run in CI next to FlowGuard's tests.

To preview a comment for a real PR without posting it:

```bash
GH_TOKEN=$(gh auth token) FLOWREVIEW_REPO=Meet-hybrid/agentflow \
  FLOWREVIEW_RUN_ID=<ci run id> FLOWREVIEW_DRY_RUN=1 \
  bash scripts/flowreview/review.sh
```
