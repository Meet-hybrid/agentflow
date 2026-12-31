"""Shared helpers for the pull-request review scripts.

Everything here reads git objects or calls the GitHub API. Nothing checks out,
builds or runs pull-request code.
"""

import json
import re
import subprocess
import sys

TEST_PATH = re.compile(
    r"(^|/)(tests?|__tests__|e2e)/|\.(test|spec)\.[cm]?[jt]sx?$|(^|/)\w*tests?\.rs$"
)
GENERATED = re.compile(
    r"(^|/)(pnpm-lock\.yaml|package-lock\.json|Cargo\.lock)$|\.generated\.|(^|/)generated/|(^|/)generated-[^/]*\.json$|\.snap$"
)


def die(message, code=3):
    print(f"::error::review: {message}", file=sys.stderr)
    sys.exit(code)


def warn(message):
    # Workflow commands are line based; keep untrusted text on one line.
    print("::warning::review: " + re.sub(r"[\r\n]+", " ", str(message))[:400], file=sys.stderr)


def git(*args, check=True, timeout=120):
    result = subprocess.run(
        ["git", "-c", "core.quotePath=false", *args],
        capture_output=True,
        timeout=timeout,
    )
    if check and result.returncode != 0:
        raise RuntimeError(f"git {args[0]} failed: {result.stderr.decode('utf-8', 'replace')[:300]}")
    return result.stdout.decode("utf-8", "replace")


def show(rev, path):
    """File content at a revision, or None when it does not exist or is binary."""
    result = subprocess.run(["git", "cat-file", "blob", f"{rev}:{path}"], capture_output=True)
    if result.returncode != 0 or b"\0" in result.stdout[:8000]:
        return None
    return result.stdout.decode("utf-8", "replace")


def diff(old, new, *paths, context=0):
    return git(
        "diff", "--no-ext-diff", "--no-textconv", "--no-renames", f"--unified={context}",
        old, new, "--", *paths,
    )


def added_lines(old, new):
    """{path: [added line, ...]} between two revisions, generated files excluded."""
    result, path = {}, None
    in_header = False
    for line in diff(old, new).split("\n"):
        if line.startswith("diff --git "):
            path, in_header = None, True
        elif in_header and line.startswith("+++ "):
            name = line[4:].rstrip("\t")
            path = name[2:] if name.startswith("b/") else None
            if path and GENERATED.search(path):
                path = None
        elif line.startswith("@@"):
            in_header = False
        elif not in_header and path and line.startswith("+"):
            result.setdefault(path, []).append(line[1:])
    return result


def gh(*args, check=True):
    result = subprocess.run(["gh", "api", *args], capture_output=True)
    if check and result.returncode != 0:
        raise RuntimeError(f"GitHub API call failed: {result.stderr.decode('utf-8', 'replace')[:300]}")
    return result.stdout.decode("utf-8", "replace") if result.returncode == 0 else None


def gh_json(*args):
    return json.loads(gh(*args))


def gh_pages(path, max_pages=10):
    """All items of a paginated REST list, up to max_pages of 100."""
    items = []
    for page in range(1, max_pages + 1):
        separator = "&" if "?" in path else "?"
        batch = gh_json(f"{path}{separator}per_page=100&page={page}")
        items.extend(batch)
        if len(batch) < 100:
            break
    return items
