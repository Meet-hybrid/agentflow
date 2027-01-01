#!/usr/bin/env python3
"""Write the review comment and the commit status from the review's results.

Usage: compose.py BOT_NAME DOCS_PATH HEAD_SHA CONTEXT ANALYSIS SIGNALS REQUIREMENTS BODY_OUT STATUS_OUT
"""

import json
import re
import sys

from common import die

LIMIT = 60_000
RISK = {"high": "🔴 HIGH", "medium": "🟠 MEDIUM"}
DOT = {"high": "🔴", "medium": "🟠"}
STATUS = {
    "done": "✅ Done",
    "partial": "🟠 Partly done",
    "missing": "❌ Missing",
    "not_proven": "❔ Not proven",
    "not_checked": "⚪ Not checked",
    "fixed": "✅ Fixed",
    "not_fixed": "❌ Not fixed",
}


def clean(text, limit=400):
    """Make model or contributor text safe inside a comment and a table cell."""
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", "[image removed]", str(text))
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"<(?=[A-Za-z/!?])[^>\n]*>?", "", text)
    text = re.sub(r"https?://\S+", "[link removed]", text)
    text = re.sub(r"(?<![\w`])@(?=[A-Za-z0-9])", "@\u200b", text)
    # A bare #123 or "closes #123" from the model must not link or act.
    text = re.sub(r"#(?=\d)", "#\u200b", text)
    text = " ".join(text.split()).replace("|", "\\|")
    return text[:limit].rstrip() + ("…" if len(text) > limit else "")


def code(text, limit=160):
    return "`" + " ".join(str(text).replace("`", "'").replace("|", "¦").split())[:limit] + "`"


def places(evidence):
    # Not links: line numbers refer to the merge result, which can differ from the head.
    return ", ".join(code(f"{e['path']}:{e['line']}") for e in evidence)


def tests_cell(tests):
    if not tests:
        return "None found"
    icons = {"passed": "✅", "failed": "❌", "skipped": "⏭️", "partly skipped": "⏭️", "not seen": "❔"}
    return "<br>".join(f"{icons[t['result']]} {code(t['name'], 80)} {t['result']}" for t in tests)


def closing_warnings(context, checked):
    """What the maintainer should know before a merge closes these issues."""
    warnings = []
    author = context["author"]
    for issue in context["issues"]:
        number = issue["number"]
        if issue["state"] == "CLOSED":
            continue
        logins = [a.lower() for a in issue["assignees"]]
        if not context["author_is_maintainer"] and author.lower() not in logins:
            who = ", ".join(code(a) for a in issue["assignees"]) or "nobody"
            warnings.append(f"#{number} is assigned to {who}, not to {code(author)}.")
        own = [r for r in checked["requirements"] if r["issue"] == number]
        open_items = [r for r in own if r["status"] != "done"]
        if checked["state"] == "checked" and open_items:
            warnings.append(
                f"#{number} would be closed as completed, but {len(open_items)} of {len(own)} "
                "requirements are not shown to be done."
            )
    return warnings


def commit_status(context, checked, warnings):
    if checked["state"] == "off":
        return "none", "The requirement check is off"
    if checked["state"] == "not_checked":
        return "error", f"Not checked: {checked['reason']}"
    if not context["issues"]:
        return "success", "No linked issue to check"
    if checked["state"] == "nothing":
        return "success", "Nothing to check"
    left = sum(r["status"] != "done" for r in checked["requirements"])
    total = len(checked["requirements"])
    if left:
        return "failure", f"{left} of {total} requirements not shown to be done"
    if warnings:
        return "failure", "An issue this closes is assigned to someone else"
    return "success", f"All {total} requirements shown to be done"


def main():
    if len(sys.argv) != 10:
        die("usage: compose.py BOT DOCS SHA CONTEXT ANALYSIS SIGNALS REQUIREMENTS BODY_OUT STATUS_OUT")
    bot, docs, sha = sys.argv[1:4]
    loaded = []
    for name in sys.argv[4:8]:
        with open(name, encoding="utf-8") as file:
            loaded.append(json.load(file))
    context, analysis, signals, checked = loaded
    warnings = closing_warnings(context, checked)
    out = [f"<!-- {bot.lower()} -->", f"## 🔍 {bot} — `{sha[:7]}`", ""]
    out += [
        f"> Advisory only. {bot} never approves, merges or closes anything, and it can be wrong. "
        "A maintainer decides.",
        "",
    ]
    if warnings:
        out += ["### ⚠️ Before merging", ""]
        out += [f"- {w}" for w in warnings]
        out += ["", "Take an unfinished issue out of the description (`Closes #…`) to keep it open.", ""]

    out += ["### Does the code do what the issues ask?", ""]
    if checked["state"] == "off":
        out += ["The automatic requirement check is off here. A maintainer compares the code with the issue.", ""]
    elif checked["state"] == "not_checked":
        out += [f"⚪ **Not checked:** {clean(checked['reason'])}.", ""]
    elif not context["issues"]:
        out += ["This pull request does not close an issue, so there were no requirements to check.", ""]
    elif checked["state"] == "nothing":
        out += [f"Nothing to check: {clean(checked['reason'])}.", ""]
    if checked["requirements"]:
        for issue in context["issues"]:
            rows = [r for r in checked["requirements"] if r["issue"] == issue["number"]]
            done = sum(r["status"] == "done" for r in rows)
            score = f"{done} of {len(rows)} done"
            if checked["state"] == "not_checked":
                score = f"{len(rows)} requirements"
            out += [f"**#{issue['number']}** {clean(issue['title'], 120)}: {score}", ""]
            if checked["state"] == "not_checked":
                continue
            out += ["| Requirement | Result | Why | Code | Tests |", "| --- | --- | --- | --- | --- |"]
            for r in rows:
                out.append(
                    f"| {clean(r['text'], 220)} | {STATUS[r['status']]} | {clean(r['reason'])} "
                    f"| {places(r['evidence']) or '-'} | {tests_cell(r['tests'])} |"
                )
            out.append("")
    if checked["feedback"]:
        out += ["### Review requests", "", "| Asked for | Result | Why | Code |", "| --- | --- | --- | --- |"]
        for item in checked["feedback"]:
            out.append(
                f"| [{clean(item['request'], 200)}]({item['url']}) | {STATUS[item['status']]} "
                f"| {clean(item['reason'])} | {places(item['evidence']) or '-'} |"
            )
        out.append("")

    out += ["### Look closely at", ""]
    lines = []
    for item in signals["findings"]:
        where = f"{code(item['location'])}: " if item.get("location") else ""
        lines.append(f"- {DOT[item['level']]} {where}{item['message']}")
        lines += [f"  - {code(sample)}" for sample in item.get("sample", [])]
    ranked = sorted(analysis["findings"], key=lambda f: f["level"] != "high")
    lines += [f"- {DOT.get(f['level'], '🟠')} {code(f['location'])}: {f['message']}" for f in ranked[:25]]
    if len(ranked) > 25:
        lines.append(f"- …and {len(ranked) - 25} more")
    lines += [f"- ⚪ The {name} check could not run; see the workflow log" for name in signals["failed"]]
    out += lines or ["Nothing flagged by the rules."]
    out.append("")

    totals = analysis["totals"]
    files = analysis["files"]
    out += [
        f"<details><summary>Risk {RISK.get(analysis['risk'], '🟢 LOW')} · {totals['files']} files changed "
        f"(+{totals['additions']} / −{totals['deletions']})</summary>",
        "",
        "| File | Change | Kind |",
        "| --- | --- | --- |",
    ]
    out += [
        f"| {code(f['path'], 300)} | {f['status']} +{f['additions']}/−{f['deletions']} | {f['category']} |"
        for f in files[:60]
    ]
    if len(files) > 60:
        out += ["", f"…and {len(files) - 60} more files"]
    out += ["", "</details>", ""]
    how = ""
    if checked["state"] == "checked":
        how = (
            " The requirement check is written by Claude and verified by script, "
            f"about ${checked['cost']:.2f} of API use."
        )
    out.append(f"<sub>{bot} reads the issue and the code, not the description.{how} See {docs}.</sub>")
    body = "\n".join(out) + "\n"
    if len(body) > LIMIT:
        body = body[:LIMIT].rsplit("\n", 1)[0] + "\n\n_(cut off: the review is too long for one comment)_\n"
    state, description = commit_status(context, checked, warnings)
    with open(sys.argv[8], "w", encoding="utf-8") as file:
        file.write(body)
    with open(sys.argv[9], "w", encoding="utf-8") as file:
        json.dump({"state": state, "description": description[:140]}, file)


if __name__ == "__main__":
    main()
