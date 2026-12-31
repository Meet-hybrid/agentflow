#!/usr/bin/env python3
"""Rule-based warnings about how a pull request was made.

Four checks, all on git objects and GitHub metadata, no AI:
  - account   commits come from someone other than the pull request's author
  - copied    the change also appears in another pull request
  - lost      merging the base branch dropped lines the author had written
  - tests     tests were removed, skipped or lost assertions

They are hints for a maintainer. Each has innocent explanations (pairing, a
stacked branch, a deliberate rewrite), so the wording stays neutral.

Usage: signals.py CONTEXT_JSON BASE_REF HEAD_REF >signals.json
"""

import json
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from difflib import get_close_matches

from common import GENERATED, TEST_PATH, added_lines, die, diff, git, show, warn

COPY_MIN_LINES = 20
COPY_SHARE = 0.7
LOST_MIN_LINES = 3

TS_TEST = re.compile(r"^\s*(?:it|test)(?:\.\w+)*\s*(?:\(|`)", re.M)
RUST_TEST = re.compile(r"#\[(?:\w+::)?test\]")
SKIPPED = re.compile(
    r"\b(?:it|test|describe)\.(?:skip|todo|skipIf|runIf|only)\b|\bx(?:it|describe)\s*\(|#\[ignore\b"
)
ASSERTION = re.compile(r"\bexpect\s*\(|\bassert(?:_\w+)?!|\bassert\w*(?:\.\w+)?\s*\(")
TRIVIAL = re.compile(r"^(?:import\b|use\b|export \*|//|/?\*|#|<!--|[\W\d_]*$)")


def significant(lines, minimum=20):
    return {s for s in (line.strip() for line in lines) if len(s) >= minimum and not TRIVIAL.match(s)}


def check_account(context):
    author = context["author"].lower()
    allowed = {author, *context["maintainers"]}
    own = [c for c in context["commits"] if not c["merge"] and not c["bot"]]
    others = sorted({c["login"] for c in own if c["login"] and c["login"].lower() not in allowed})
    unlinked = sum(1 for c in own if not c["login"])
    if not own or context["author_is_maintainer"]:
        return []
    by_author = sum(1 for c in own if (c["login"] or "").lower() == author)
    messages = []
    if others:
        count = sum(1 for c in own if c["login"] in others)
        names = ", ".join(f"`{login}`" for login in others)
        messages.append(
            f"{count} of {len(own)} commits come from {names}, not from the pull request's author"
        )
    if unlinked:
        messages.append(f"{unlinked} of {len(own)} commits are not linked to any GitHub account")
    level = "high" if by_author == 0 else "medium"
    return [{"kind": "account", "level": level, "message": m} for m in messages]


def patch_id(old, new):
    patch = diff(old, new, context=3)
    out = subprocess.run(["git", "patch-id", "--stable"], input=patch.encode(), capture_output=True)
    return out.stdout.split(b" ")[0].decode() if out.stdout else ""


def check_copied(context, base, head):
    others = context["other_prs"]
    if not others:
        return []
    refspecs = [f"+refs/pull/{o['number']}/head:refs/review-prs/{o['number']}" for o in others]
    git("fetch", "--quiet", "--no-tags", "origin", *refspecs, timeout=300)

    merge_base = git("merge-base", base, head).strip()
    mine = significant(line for lines in added_lines(merge_base, head).values() for line in lines)
    my_id = patch_id(merge_base, head)
    my_commits = set(git("rev-list", "--no-merges", f"{base}..{head}").split())
    if not my_id:
        return []

    def compare(other):
        ref = f"refs/review-prs/{other['number']}"
        try:
            # Its own base, so a merged pull request still has a diff to compare.
            start = other["base"] if git("cat-file", "-t", other["base"], check=False) else base
            other_base = git("merge-base", start, ref).strip()
            theirs = significant(
                line for lines in added_lines(other_base, ref).values() for line in lines
            )
            shared = len(mine & theirs) / len(mine) if len(mine) >= COPY_MIN_LINES else 0
            commits = my_commits & set(git("rev-list", "--no-merges", f"{base}..{ref}").split())
            identical = patch_id(other_base, ref) == my_id
        except RuntimeError:
            return None
        if not (identical or shared >= COPY_SHARE):
            return None
        what = "makes exactly the same change as" if identical else f"shares {shared:.0%} of its new code with"
        how = " and contains the same commits" if commits else ""
        same = other["author"].lower() == context["author"].lower()
        who = "same author" if same else f"by `{other['author']}`"
        return {
            "kind": "copied",
            "level": "high" if identical or not same else "medium",
            "message": f"{what} #{other['number']} ({other['state']}, {who}){how}",
        }

    with ThreadPoolExecutor(4) as pool:
        return [found for found in pool.map(compare, others) if found][:5]


def check_lost(base, head):
    merges = git("rev-list", "--merges", f"{base}..{head}").split()
    if not merges:
        return []
    # Every line that exists anywhere at the head: moved code is not lost code.
    present = {line.strip() for line in git("grep", "-hI", "-e", "", head).split("\n")}
    lost = {}
    for merge in merges[:20]:
        parents = git("rev-list", "--parents", "-n", "1", merge).split()[1:]
        if len(parents) != 2:
            continue
        ours, theirs = parents
        start = git("merge-base", ours, theirs, check=False).strip()
        # Only merges that bring the base branch in, not merges of side branches.
        if not start or git("merge-base", theirs, base, check=False).strip() != theirs:
            continue
        for path, lines in added_lines(start, ours).items():
            merged = {line.strip() for line in (show(merge, path) or "").split("\n")}
            missing = significant(lines, minimum=12) - merged - present
            # A line that was only reworded still has a close relative in the file.
            now = merged | {line.strip() for line in (show(head, path) or "").split("\n")}
            gone = {line for line in missing if not get_close_matches(line, now, 1, 0.7)}
            if gone:
                entry = lost.setdefault(path, {"lines": set(), "merge": merge[:7]})
                entry["lines"] |= gone
    total = sum(len(entry["lines"]) for entry in lost.values())
    if total < LOST_MIN_LINES:
        return []
    ranked = sorted(lost.items(), key=lambda item: -len(item[1]["lines"]))
    places = ", ".join(f"`{path}` ({len(entry['lines'])}, merge `{entry['merge']}`)" for path, entry in ranked[:6])
    return [
        {
            "kind": "lost",
            "level": "medium",
            "message": f"{total} lines the author had added disappeared while merging the base branch: {places}",
            "sample": [max(entry["lines"], key=len) for _, entry in ranked[:4]],
        }
    ]


def counts(text):
    text = text or ""
    return {
        "tests": len(TS_TEST.findall(text)) + len(RUST_TEST.findall(text)),
        "skipped": len(SKIPPED.findall(text)),
        "assertions": len(ASSERTION.findall(text)),
    }


def check_tests(base, head):
    merge_base = git("merge-base", base, head).strip()
    changed = git("diff", "--name-only", "--no-renames", merge_base, head).split("\n")
    before, after, rows = 0, 0, []
    for path in changed:
        if not path or GENERATED.search(path) or not (TEST_PATH.search(path) or path.endswith(".rs")):
            continue
        old, new = counts(show(merge_base, path)), counts(show(head, path))
        before += old["tests"]
        after += new["tests"]
        rows.append((path, old, new))
    findings = []
    for path, old, new in rows:
        notes = []
        # A test that only moved to another file does not lower the total.
        if new["tests"] < old["tests"] and after < before:
            notes.append(f"{old['tests'] - new['tests']} test(s) removed")
        if new["skipped"] > old["skipped"]:
            notes.append(f"{new['skipped'] - old['skipped']} skip/only marker(s) added")
        if new["tests"] == old["tests"] and new["assertions"] < old["assertions"]:
            notes.append(f"{old['assertions'] - new['assertions']} assertion(s) removed")
        if notes:
            findings.append(
                {"kind": "tests", "level": "medium", "location": path, "message": ", ".join(notes)}
            )
    return findings[:15]


def main():
    if len(sys.argv) != 4:
        die("usage: signals.py CONTEXT_JSON BASE_REF HEAD_REF")
    with open(sys.argv[1], encoding="utf-8") as file:
        context = json.load(file)
    base, head = sys.argv[2], sys.argv[3]
    findings, failed = [], []
    checks = {"tests": lambda: check_tests(base, head)}
    if not context["author_is_bot"]:
        checks["account"] = lambda: check_account(context)
        checks["copied"] = lambda: check_copied(context, base, head)
        checks["lost"] = lambda: check_lost(base, head)
    for name, run in checks.items():
        try:
            findings.extend(run())
        except Exception as error:  # one broken check must not hide the others
            warn(f"{name} check failed: {error}")
            failed.append(name)
    json.dump({"findings": findings, "failed": failed}, sys.stdout, indent=2)


if __name__ == "__main__":
    main()
