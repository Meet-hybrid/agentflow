#!/usr/bin/env python3
"""Remind quiet contributors before the review deadline.

Posts at most one comment per stage (5 days and 2 days before the deadline) on
an open pull request when a maintainer asked for something and the author has
neither pushed nor replied since. Never closes, labels or assigns anything.

Usage: remind.py OWNER/REPO MAINTAINERS

Environment:
  REVIEW_DEADLINE   YYYY-MM-DD; empty means reminders are off
  REVIEW_DRY_RUN    1 prints the comments instead of posting them
  REVIEW_TODAY      YYYY-MM-DD, for tests
"""

import datetime
import os
import re
import sys

from common import die, gh, gh_pages, warn

STAGES = (5, 2)
# A maintainer puts this label on when the author has nothing left to do.
SKIP_LABEL = "waiting-on-maintainer"
BOT_LOGIN = "github-actions[bot]"


def stage_for(days_left):
    """The reminder that is due, or None. A missed day is caught up later."""
    due = [stage for stage in STAGES if 0 <= days_left <= stage]
    return min(due) if due else None


def is_request(text):
    text = (text or "").strip()
    return len(text) >= 20 and not text.startswith(("<!--", "@dependabot"))


def last_request(comments, reviews, maintainers):
    """(time, url) of the newest thing a maintainer asked for."""
    found = [
        (item.get("submitted_at") or item["created_at"], item["html_url"])
        for item in [*comments, *reviews]
        if (item.get("user") or {}).get("login", "").lower() in maintainers and is_request(item.get("body"))
    ]
    return max(found) if found else None


def answered(author, since, comments, commits):
    for comment in comments:
        if (comment.get("user") or {}).get("login") == author and comment["created_at"] > since:
            return True
    return any(
        commit["commit"]["committer"]["date"] > since
        and (commit.get("author") or {}).get("login") == author
        for commit in commits
    )


def main():
    if len(sys.argv) != 3 or not re.fullmatch(r"[\w.-]+/[\w.-]+", sys.argv[1]):
        die("usage: remind.py OWNER/REPO MAINTAINERS")
    repo, maintainers = sys.argv[1], {m.lower() for m in sys.argv[2].split()}
    text = os.environ.get("REVIEW_DEADLINE", "").strip()
    if not text:
        print("review: REVIEW_DEADLINE is not set, so reminders are off.")
        return
    try:
        deadline = datetime.date.fromisoformat(text)
        today = datetime.date.fromisoformat(
            os.environ.get("REVIEW_TODAY") or datetime.datetime.now(datetime.UTC).date().isoformat()
        )
    except ValueError:
        die("REVIEW_DEADLINE must look like 2027-01-08")
    days_left = (deadline - today).days
    stage = stage_for(days_left)
    if stage is None:
        print(f"review: {days_left} day(s) to the deadline, no reminder due.")
        return
    marker = f"<!-- review-reminder:{deadline}:{stage} -->"
    when = {0: "today", 1: "tomorrow"}.get(days_left, f"in {days_left} days")
    for pull in gh_pages(f"repos/{repo}/pulls?state=open"):
        author, number = pull["user"]["login"], pull["number"]
        if pull["user"]["type"] == "Bot" or author.lower() in maintainers:
            continue
        if any(label["name"] == SKIP_LABEL for label in pull["labels"]):
            continue
        try:
            comments = gh_pages(f"repos/{repo}/issues/{number}/comments")
            request = last_request(comments, gh_pages(f"repos/{repo}/pulls/{number}/reviews"), maintainers)
            if not request:
                continue
            if any(
                (c.get("user") or {}).get("login") == BOT_LOGIN and (c.get("body") or "").startswith(marker)
                for c in comments
            ):
                continue
            if answered(author, request[0], comments, gh_pages(f"repos/{repo}/pulls/{number}/commits")):
                continue
            body = (
                f"{marker}\n@{author} a reminder: the deadline for this pull request is "
                f"**{deadline:%B} {deadline.day}, {deadline.year}** ({when}). "
                f"A maintainer is still waiting for changes, [listed here]({request[1]}).\n\n"
                "If you are still working on it, push your changes or leave a comment. "
                "If you can't finish, saying so is fine too."
            )
            if os.environ.get("REVIEW_DRY_RUN") == "1":
                print(f"--- would remind on #{number}\n{body}\n")
            else:
                gh("-X", "POST", f"repos/{repo}/issues/{number}/comments", "-f", f"body={body}")
                print(f"review: reminded the author of #{number}.")
        except (RuntimeError, KeyError) as error:
            warn(f"could not handle #{number}: {error}")


if __name__ == "__main__":
    main()
