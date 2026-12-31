#!/usr/bin/env python3
"""Gather what the review needs to know about a pull request from GitHub.

The pull request's title and description are deliberately NOT collected: the
review judges the code, not what the author says about it. The one thing taken
from the description is GitHub's own list of issues the merge would close.

Usage: collect.py OWNER/REPO PR_NUMBER RUN_ID MAINTAINERS >context.json
  MAINTAINERS  space-separated logins whose comments count as review requests
"""

import json
import re
import sys
from concurrent.futures import ThreadPoolExecutor

from common import die, gh, gh_json, gh_pages, warn

QUERY = """query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){
pullRequest(number:$pr){closingIssuesReferences(first:20){nodes{number title body state
repository{nameWithOwner} assignees(first:10){nodes{login}}}}}}}"""

ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
RUST_TEST = re.compile(r"\btest (\S+)(?: - should panic)? \.\.\. (ok|ignored|FAILED)\b")
VITEST_FILE = re.compile(
    r"[✓❯×↓✗]\s+(?:\|[^|]+\|\s+)?(\S+\.(?:test|spec)\.[cm]?[jt]sx?)\s+\((\d+) tests?((?: \| \d+ \w+)*)\)"
)


def worst(result, other):
    """The same test name can run in several crates; keep the worst result."""
    order = {None: -1, "ok": 0, "ignored": 1, "FAILED": 2}
    return max(result, other, key=order.get)


def parse_log(text):
    """Test results printed in a CI log: Rust per test, Vitest per file."""
    rust, files = {}, {}
    for line in ANSI.sub("", text).split("\n"):
        if match := RUST_TEST.search(line):
            name, result = match.groups()
            rust[name] = worst(result, rust.get(name))
        elif match := VITEST_FILE.search(line):
            path, total, rest = match.groups()
            counts = {word: int(n) for n, word in re.findall(r"(\d+) (\w+)", rest)}
            files[path] = {
                "total": int(total),
                "failed": counts.get("failed", 0),
                "skipped": counts.get("skipped", 0) + counts.get("todo", 0),
            }
    return rust, files


def job_log(repo, job):
    path = f"repos/{repo}/actions/jobs/{job['id']}/logs"
    # Newer gh versions refuse to print logs with colour codes without the flag.
    log = gh("--allow-escape-sequences", path, check=False) or gh(path, check=False)
    if log is None:
        warn(f"no log for CI job {job['name']}")
    return log or ""


def ci_results(repo, run_id):
    found = gh_json(f"repos/{repo}/actions/runs/{run_id}/jobs?per_page=100")["jobs"]
    rust, files = {}, {}
    with ThreadPoolExecutor(4) as pool:
        for job_rust, job_files in pool.map(lambda job: parse_log(job_log(repo, job)), found):
            for name, result in job_rust.items():
                rust[name] = worst(result, rust.get(name))
            files.update(job_files)
    jobs = [{"name": job["name"], "conclusion": job["conclusion"]} for job in found]
    return {"jobs": jobs, "rust": rust, "files": files}


def feedback(repo, number, maintainers):
    """What maintainers wrote on the pull request, oldest first."""
    found = []
    for kind, path in (
        ("comment", f"repos/{repo}/issues/{number}/comments"),
        ("review", f"repos/{repo}/pulls/{number}/reviews"),
        ("line comment", f"repos/{repo}/pulls/{number}/comments"),
    ):
        for item in gh_pages(path):
            login = (item.get("user") or {}).get("login", "")
            body = (item.get("body") or "").strip()
            if login.lower() not in maintainers or len(body) < 20:
                continue
            if body.startswith(("<!--", "@dependabot")):
                continue
            found.append(
                {
                    "kind": kind,
                    "author": login,
                    "at": item.get("submitted_at") or item["created_at"],
                    "url": item["html_url"],
                    "path": item.get("path"),
                    "body": body[:4000],
                }
            )
    found.sort(key=lambda item: item["at"])
    return [{"id": f"F{i}", **item} for i, item in enumerate(found[-12:], 1)]


def main():
    if len(sys.argv) != 5:
        die("usage: collect.py OWNER/REPO PR_NUMBER RUN_ID MAINTAINERS")
    repo, number, run_id = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
    maintainers = {login.lower() for login in sys.argv[4].split()}
    owner, name = repo.split("/")

    pull = gh_json(f"repos/{repo}/pulls/{number}")
    author = pull["user"]["login"]
    nodes = gh_json(
        "graphql", "-f", f"query={QUERY}", "-f", f"owner={owner}", "-f", f"name={name}",
        "-F", f"pr={number}",
    )["data"]["repository"]["pullRequest"]["closingIssuesReferences"]["nodes"]
    issues = [
        {
            "number": node["number"],
            "title": node["title"],
            "body": (node["body"] or "")[:12000],
            "state": node["state"],
            "assignees": [a["login"] for a in node["assignees"]["nodes"]],
        }
        for node in nodes
        if node["repository"]["nameWithOwner"].lower() == repo.lower()
    ]
    commits = [
        {
            "sha": commit["sha"],
            "login": (commit.get("author") or {}).get("login"),
            "bot": (commit.get("author") or {}).get("type") == "Bot",
            "merge": len(commit["parents"]) > 1,
        }
        for commit in gh_pages(f"repos/{repo}/pulls/{number}/commits", max_pages=3)
    ]
    others = [
        {
            "number": other["number"],
            "author": other["user"]["login"],
            "base": other["base"]["sha"],
            "state": "merged" if other["merged_at"] else other["state"],
        }
        for other in gh_pages(
            f"repos/{repo}/pulls?state=all&sort=created&direction=desc", max_pages=2
        )
        if other["number"] != number and other["user"] and other["user"]["type"] != "Bot"
    ]
    json.dump(
        {
            "repo": repo,
            "number": number,
            "author": author,
            "author_is_bot": pull["user"]["type"] == "Bot",
            "author_is_maintainer": author.lower() in maintainers,
            "maintainers": sorted(maintainers),
            "issues": issues,
            "commits": commits,
            "other_prs": others,
            "feedback": feedback(repo, number, maintainers),
            "ci": ci_results(repo, run_id),
        },
        sys.stdout,
    )


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, KeyError, ValueError) as error:
        die(f"could not read the pull request: {error}")
