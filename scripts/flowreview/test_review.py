#!/usr/bin/env python3
"""Tests for the requirement check, rule warnings, comment and reminders.

Runs offline against a throwaway git repository and a stand-in for the Claude
client. Usage: python3 test_review.py
"""

import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace as Obj
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import collect  # noqa: E402
import compose  # noqa: E402
import remind  # noqa: E402
import requirements as req  # noqa: E402
import signals  # noqa: E402

ISSUE = {
    "number": 7,
    "title": "Add refunds",
    "state": "OPEN",
    "assignees": ["alice"],
    "body": "## Description\nRefund.\n\n## Scope\n- Crate or area: `escrow`\n- Out of scope: everything else\n"
    "- Add a refund\n  function.\n\n## Acceptance criteria\n- [ ] Expired tasks refund.\n1. Emits an event.\n\n"
    "## Verification\n- Run tests.\n",
}


def sh(*args):
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True).stdout.strip()


def commit(files, message="c", remove=()):
    for path, text in files.items():
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        Path(path).write_text(text)
    for path in remove:
        Path(path).unlink()
    sh("add", "-A")
    sh("commit", "-qm", message)
    return sh("rev-parse", "HEAD")


def context(**changes):
    base = {
        "repo": "o/r", "number": 1, "author": "alice", "author_is_bot": False,
        "author_is_maintainer": False, "maintainers": ["boss"], "issues": [ISSUE], "commits": [],
        "other_prs": [], "feedback": [], "ci": {"jobs": [], "rust": {}, "files": {}},
    }
    return {**base, **changes}


class RepoCase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(self.dir.name)
        sh("init", "-q", "-b", "main")
        sh("config", "user.email", "t@example.com")
        sh("config", "user.name", "t")
        self.quiet = contextlib.redirect_stderr(io.StringIO())
        self.quiet.__enter__()
        self.addCleanup(self.quiet.__exit__, None, None, None)
        self.base = commit({"src/a.ts": "export const one = 1;\n", "test/a.test.ts": 'it("adds", () => { expect(1).toBe(1); });\n'})


class Requirements(RepoCase):
    def test_requirements_come_from_scope_and_acceptance(self):
        found = req.parse_requirements(ISSUE)
        self.assertEqual(
            [(r["id"], r["kind"], r["text"]) for r in found],
            [("7-1", "scope", "Add a refund function."), ("7-2", "acceptance", "Expired tasks refund."),
             ("7-3", "acceptance", "Emits an event.")],
        )

    def test_out_of_scope_and_optional_items_are_not_requirements(self):
        body = (
            "## Scope\nAdd rubrics.\n\nOut of scope:\n- Generation.\n\nIn scope:\n- Scores.\n- Agent support (optional).\n\n"
            "Out of scope:\n- Multi-round review.\n\n### Non-goals\n- Speed.\n\n## Acceptance criteria\n- Mean is stored.\n"
        )
        found = req.parse_requirements({**ISSUE, "body": body})
        self.assertEqual([r["text"] for r in found], ["Scores.", "Mean is stored."])

    def test_issue_without_sections_is_still_checked(self):
        found = req.parse_requirements({**ISSUE, "body": "please add refunds"})
        self.assertEqual(len(found), 1)
        self.assertIn("Add refunds", found[0]["text"])

    def entry(self, **changes):
        return {"id": "7-1", "status": "done", "reason": "ok", "evidence": [], "tests": [], **changes}

    def verdict(self, entry, ci=None):
        ctx = context(ci=ci or {"jobs": [], "rust": {}, "files": {}})
        checked, _ = req.verify({"requirements": [entry]}, req.parse_requirements(ISSUE), ctx, self.base)
        return checked

    def test_done_needs_a_quote_that_exists(self):
        for evidence in (
            [],
            [{"path": "src/missing.ts", "line": 1, "quote": "export const one = 1;"}],
            [{"path": "src/a.ts", "line": 1, "quote": "export const refund = 1;"}],
            [{"path": "../../etc/passwd", "line": 1, "quote": "root:x:0:0"}],
        ):
            self.assertEqual(self.verdict(self.entry(evidence=evidence))[0]["status"], "not_proven")

    def test_real_quote_is_accepted_and_its_line_corrected(self):
        entry = self.entry(evidence=[{"path": "src/a.ts", "line": 3, "quote": "export  const one = 1;"}])
        checked = self.verdict(entry)
        self.assertEqual(checked[0]["status"], "done")
        self.assertEqual(checked[0]["evidence"], [{"path": "src/a.ts", "line": 1}])

    def test_requirements_without_an_answer_are_not_proven(self):
        self.assertEqual([r["status"] for r in self.verdict(self.entry())[1:]], ["not_proven"] * 2)

    def test_failing_test_lowers_done_and_unknown_tests_are_dropped(self):
        ci = {"jobs": [], "rust": {}, "files": {"test/a.test.ts": {"total": 1, "failed": 1, "skipped": 0}}}
        entry = self.entry(
            evidence=[{"path": "src/a.ts", "line": 1, "quote": "export const one = 1;"}],
            tests=[{"path": "test/a.test.ts", "name": "adds"}, {"path": "test/a.test.ts", "name": "invented"}],
        )
        checked = self.verdict(entry, ci)[0]
        self.assertEqual(checked["status"], "partial")
        self.assertEqual([t["name"] for t in checked["tests"]], ["adds"])

    def test_tools_stay_inside_the_tree(self):
        self.assertIn("src/a.ts:1:", req.run_tool(self.base, "search", {"pattern": "one", "path": ""}))
        self.assertIn("1\texport", req.run_tool(self.base, "read_file", {"path": "src/a.ts", "start": 1, "end": 9}))
        self.assertIn("src/a.ts", req.run_tool(self.base, "list_files", {"path": "src"}))
        for name, args in (
            ("read_file", {"path": "../x", "start": 1, "end": 2}),
            ("read_file", {"path": "src/a.ts", "start": "1", "end": 2}),
            ("search", {"pattern": "(", "path": ""}),
            ("search", {"pattern": "x"}),
            ("shell", {"path": ""}),
        ):
            with self.assertRaises(ValueError):
                req.run_tool(self.base, name, args)

    def test_a_pattern_is_never_a_git_option(self):
        out = req.run_tool(self.base, "search", {"pattern": "--open-files-in-pager=touch pwned", "path": ""})
        self.assertEqual(out, "no matches")
        self.assertFalse(Path("pwned").exists())

    def test_prompt_has_the_issue_and_code_but_not_the_authors_words(self):
        sh("checkout", "-qb", "pr")
        head = commit({"src/b.ts": "export const two = 2;\n"}, "I DID EVERYTHING")
        prompt = req.build_prompt(context(), req.parse_requirements(ISSUE), self.base, head, True)
        self.assertIn("Expired tasks refund.", prompt)
        self.assertIn("+export const two = 2;", prompt)
        self.assertNotIn("I DID EVERYTHING", prompt)

    def test_missing_key_is_reported_not_hidden(self):
        Path("context.json").write_text(json.dumps(context()))
        out = io.StringIO()
        with mock.patch.dict(os.environ, {"ANTHROPIC_API_KEY": "", "REQUIREMENT_CHECK": "on"}), contextlib.redirect_stdout(out), \
                mock.patch.object(sys, "argv", ["x", "context.json", self.base, self.base]):
            req.main()
        result = json.loads(out.getvalue())
        self.assertEqual(result["state"], "not_checked")
        self.assertEqual({r["status"] for r in result["requirements"]}, {"not_checked"})

    def test_check_is_off_unless_turned_on(self):
        Path("context.json").write_text(json.dumps(context()))
        for value in ("", "off"):
            out = io.StringIO()
            with mock.patch.dict(os.environ, {"ANTHROPIC_API_KEY": "key", "REQUIREMENT_CHECK": value}), \
                    contextlib.redirect_stdout(out), mock.patch.object(req, "call_claude") as call, \
                    mock.patch.object(sys, "argv", ["x", "context.json", self.base, self.base]):
                req.main()
            call.assert_not_called()
            self.assertEqual(json.loads(out.getvalue())["state"], "off")


USAGE = Obj(input_tokens=1000, cache_creation_input_tokens=0, cache_read_input_tokens=0, output_tokens=100)


def reply(stop, *content):
    return Obj(stop_reason=stop, content=list(content), usage=USAGE)


def call(name, args, id="t1"):
    return Obj(type="tool_use", name=name, input=args, id=id)


class FakeClient:
    """Plays back replies and records each request, like client.beta.messages.stream."""

    def __init__(self, *replies):
        self.replies, self.requests = list(replies), []
        self.beta = Obj(messages=Obj(stream=self.stream))

    @contextlib.contextmanager
    def stream(self, **request):
        self.requests.append({**request, "messages": list(request["messages"])})
        answer = self.replies.pop(0)
        if isinstance(answer, Exception):
            raise answer
        yield Obj(get_final_message=lambda: answer)


ANSWER = Obj(type="text", text='{"requirements": [], "feedback": []}')
READ = ("read_file", {"path": "src/a.ts", "start": 1, "end": 5})


class Loop(RepoCase):
    def ask(self, *replies, turns=5, cost=2.0):
        self.client = FakeClient(*replies)
        return req.ask(self.client, req.DEFAULT_MODEL, "prompt", self.base, turns, cost)

    def test_tools_run_and_history_only_grows(self):
        answer, cost, turns = self.ask(reply("tool_use", call(*READ), call("read_file", {"path": "no"}, "t2")),
                                       reply("end_turn", ANSWER))
        self.assertEqual((answer, turns), ({"requirements": [], "feedback": []}, 2))
        self.assertAlmostEqual(cost, 2 * (1000 * 4 + 100 * 20) / 1e6)
        first, second = (r["messages"] for r in self.client.requests)
        self.assertEqual(second[: len(first)], first)
        good, bad = second[-1]["content"]
        self.assertIn("export const one", good["content"])
        self.assertTrue(bad["is_error"])

    def test_limit_asks_for_a_final_answer(self):
        self.ask(reply("tool_use", call(*READ)), reply("end_turn", ANSWER), turns=1)
        self.assertEqual(self.client.requests[1]["tool_choice"], {"type": "none"})
        self.ask(reply("tool_use", call(*READ)), reply("end_turn", ANSWER), cost=0.001)
        self.assertEqual(self.client.requests[1]["tool_choice"], {"type": "none"})

    def test_unusable_replies_are_not_an_answer(self):
        for replies in (
            [reply("refusal")],
            [reply("max_tokens", call(*READ))],
            [reply("schema_enforcement_failed"), reply("schema_enforcement_failed")],
            [reply("end_turn", Obj(type="text", text='{"requirements": ['))],
            [ValueError("bad json"), ValueError("bad json")],
        ):
            with self.assertRaises(req.NotChecked):
                self.ask(*replies)

    def test_one_broken_reply_is_retried(self):
        self.ask(reply("schema_enforcement_failed"), reply("end_turn", ANSWER))
        self.assertEqual(len(self.client.requests), 2)


class Signals(RepoCase):
    def test_commits_from_another_account(self):
        def by(login, **changes):
            return {"sha": "1", "login": login, "bot": False, "merge": False, **changes}

        self.assertEqual(signals.check_account(context(commits=[by("Alice"), by("boss"), by("x", merge=True)])), [])
        found = signals.check_account(context(commits=[by("mallory")]))
        self.assertEqual(found[0]["level"], "high")
        self.assertIn("`mallory`", found[0]["message"])
        self.assertEqual(signals.check_account(context(commits=[by("alice"), by(None)]))[0]["level"], "medium")

    def test_same_change_in_another_pull_request(self):
        code = "".join(f"export const value_number_{i} = compute({i});\n" for i in range(30))
        for name, text in (("1", code), ("2", code), ("3", code.replace("compute", "other"))):
            sh("checkout", "-qb", f"pr{name}", self.base)
            commit({"src/new.ts": text}, f"pr {name}")
            sh("update-ref", f"refs/pull/{name}/head", "HEAD")
        sh("remote", "add", "origin", self.dir.name)
        others = [{"number": n, "author": "bob", "state": "open", "base": self.base} for n in (2, 3)]
        found = signals.check_copied(context(other_prs=others), self.base, "pr1")
        self.assertEqual(len(found), 1)
        self.assertIn("exactly the same change as #2", found[0]["message"])

    def merge_dropping(self, keep):
        """The author adds lines, main moves on, and the merge keeps only `keep`."""
        mine = [f"const authored_{word}_value = load{word}();" for word in ("Alpha", "Bravo", "Charlie", "Delta")]
        sh("checkout", "-qb", "pr")
        commit({"src/a.ts": "export const one = 1;\n" + "\n".join(mine) + "\n"})
        sh("checkout", "-q", "main")
        main = commit({"src/a.ts": "export const one = 2;\n"})
        sh("checkout", "-q", "pr")
        subprocess.run(["git", "merge", "-q", "main"], capture_output=True)
        commit({"src/a.ts": "export const one = 2;\n" + "\n".join(keep(mine)) + "\n"}, "merge")
        return signals.check_lost(main, "pr")

    def test_code_lost_in_a_merge(self):
        self.assertIn("4 lines", self.merge_dropping(lambda mine: [])[0]["message"])

    def test_code_reworded_in_a_merge_is_not_lost(self):
        self.assertEqual(self.merge_dropping(lambda mine: [line.replace("const", "let") for line in mine]), [])

    def after_change(self, text):
        sh("checkout", "-qb", "pr")
        return signals.check_tests(self.base, commit({"test/a.test.ts": text}))

    def test_weakened_tests(self):
        for text, message in (
            ("// nothing\n", "1 test(s) removed"),
            ('it.skip("adds", () => { expect(1).toBe(1); });\n', "skip/only"),
            ('it("adds", () => { });\n', "1 assertion(s) removed"),
        ):
            with self.subTest(message):
                self.assertIn(message, self.after_change(text)[0]["message"])
                sh("checkout", "-q", "main")
                sh("branch", "-qD", "pr")

    def test_moved_and_added_tests_are_fine(self):
        sh("checkout", "-qb", "pr")
        text = Path("test/a.test.ts").read_text()
        head = commit({"test/b.test.ts": text * 2}, remove=["test/a.test.ts"])
        self.assertEqual(signals.check_tests(self.base, head), [])

    def test_one_broken_check_does_not_hide_the_others(self):
        Path("context.json").write_text(json.dumps(context()))
        out = io.StringIO()
        with mock.patch.object(signals, "check_lost", side_effect=RuntimeError("x")), \
                contextlib.redirect_stdout(out), mock.patch.object(sys, "argv", ["x", "context.json", self.base, self.base]):
            signals.main()
        self.assertEqual(json.loads(out.getvalue()), {"findings": [], "failed": ["lost"]})


class Logs(unittest.TestCase):
    def test_results_are_read_from_ci_logs(self):
        rust, files = collect.parse_log(
            "2026-01-01T00:00:00Z test vault::refunds ... ok\n"
            "2026-01-01T00:00:00Z test vault::panics - should panic ... ok\n"
            "2026-01-01T00:00:00Z test other::slow ... ignored\n"
            "2026-01-01T00:00:00Z  \x1b[32m✓\x1b[39m test/a.test.ts \x1b[2m(\x1b[22m5 tests | 2 skipped\x1b[2m)\x1b[22m 9ms\n"
            "2026-01-01T00:00:00Z  ❯ |web| test/b.test.ts (3 tests | 1 failed) 9ms\n"
        )
        self.assertEqual(rust, {"vault::refunds": "ok", "vault::panics": "ok", "other::slow": "ignored"})
        self.assertEqual(files["test/a.test.ts"], {"total": 5, "failed": 0, "skipped": 2})
        self.assertEqual(files["test/b.test.ts"]["failed"], 1)


class Comment(unittest.TestCase):
    def checked(self, *statuses, state="checked", reason=""):
        rows = [{**r, "status": s, "reason": "because", "evidence": [], "tests": []}
                for r, s in zip(req.parse_requirements(ISSUE), statuses)]
        return {"state": state, "reason": reason, "requirements": rows, "feedback": [], "cost": 0.5, "turns": 3}

    def write(self, ctx, checked, findings=()):
        analysis = {"risk": "low", "totals": {"files": 0, "additions": 0, "deletions": 0}, "files": [], "findings": []}
        with tempfile.TemporaryDirectory() as folder:
            names = []
            for i, data in enumerate((ctx, analysis, {"findings": list(findings), "failed": []}, checked)):
                names.append(f"{folder}/{i}.json")
                Path(names[-1]).write_text(json.dumps(data))
            with mock.patch.object(sys, "argv", ["x", "FlowReview", "docs/x.md", "a" * 40, *names, f"{folder}/b", f"{folder}/s"]):
                compose.main()
            return Path(f"{folder}/b").read_text(), json.loads(Path(f"{folder}/s").read_text())

    def test_all_done_passes(self):
        body, status = self.write(context(), self.checked("done", "done", "done"))
        self.assertTrue(body.startswith("<!-- flowreview -->"))
        self.assertEqual(status["state"], "success")
        self.assertNotIn("Before merging", body)

    def test_unfinished_issue_warns_before_merging(self):
        body, status = self.write(context(), self.checked("done", "missing", "not_proven"))
        self.assertEqual(status["state"], "failure")
        self.assertIn("2 of 3 requirements are not shown to be done", body)

    def test_issue_assigned_to_someone_else_warns(self):
        body, status = self.write(context(author="bob"), self.checked("done", "done", "done"))
        self.assertIn("#7 is assigned to `alice`, not to `bob`", body)
        self.assertEqual(status["state"], "failure")

    def test_not_checked_is_never_a_pass(self):
        body, status = self.write(context(), self.checked(*["not_checked"] * 3, state="not_checked", reason="no key"))
        self.assertEqual(status, {"state": "error", "description": "Not checked: no key"})
        self.assertIn("**Not checked:** no key", body)
        self.assertNotIn("0 of 3 done", body)

    def test_off_sets_no_status_but_keeps_the_warnings(self):
        finding = {"level": "medium", "message": "code disappeared"}
        body, status = self.write(context(author="bob"), self.checked(state="off"), [finding])
        self.assertEqual(status["state"], "none")
        self.assertIn("requirement check is off", body)
        self.assertIn("#7 is assigned to `alice`, not to `bob`", body)
        self.assertIn("code disappeared", body)

    def test_untrusted_text_is_neutralized(self):
        text = "ping @maintainer ![x](https://t.example/p.png) [go](https://evil.example) <!-- flowreview --> closes #9 | <b>x</b>"
        cleaned = compose.clean(text)
        for bad in ("@maintainer", "p.png", "evil.example", "<", "#9", " | "):
            self.assertNotIn(bad, cleaned)
        self.assertEqual(compose.code("a`b|c\nd"), "`a'b¦c d`")


class Reminders(unittest.TestCase):
    def test_stages(self):
        self.assertEqual([remind.stage_for(d) for d in (6, 5, 4, 3, 2, 1, 0, -1)], [None, 5, 5, 5, 2, 2, 2, None])

    def run_on(self, comments, commits=(), labels=(), today="2027-01-03"):
        pull = {"number": 1, "user": {"login": "alice", "type": "User"}, "labels": [{"name": n} for n in labels]}
        lists = {"pulls?state=open": [pull], "/1/comments": comments, "/1/reviews": [], "/1/commits": list(commits)}
        posted = []
        with mock.patch.object(remind, "gh_pages", lambda path: next(v for k, v in lists.items() if path.endswith(k))), \
                mock.patch.object(remind, "gh", lambda *args: posted.append(args[-1])), \
                mock.patch.dict(os.environ, {"REVIEW_DEADLINE": "2027-01-08", "REVIEW_TODAY": today, "REVIEW_DRY_RUN": "0"}), \
                mock.patch.object(sys, "argv", ["x", "o/r", "boss"]), contextlib.redirect_stdout(io.StringIO()):
            remind.main()
        return posted

    ASK = {"user": {"login": "boss"}, "body": "Please fix the refund path.", "created_at": "2026-12-20T00:00:00Z", "html_url": "u"}

    def test_quiet_author_is_reminded_once_per_stage(self):
        posted = self.run_on([self.ASK])
        self.assertEqual(len(posted), 1)
        self.assertIn("January 8, 2027** (in 5 days)", posted[0])
        done = {"user": {"login": remind.BOT_LOGIN}, "body": posted[0].removeprefix("body="),
                "created_at": "2027-01-03T00:00:00Z", "html_url": "u"}
        self.assertEqual(self.run_on([self.ASK, done], today="2027-01-04"), [])
        self.assertEqual(len(self.run_on([self.ASK, done], today="2027-01-06")), 1)

    def test_no_reminder_when_not_needed(self):
        answer = {"user": {"login": "alice"}, "body": "ok", "created_at": "2026-12-21T00:00:00Z", "html_url": "u"}
        push = {"author": {"login": "alice"}, "commit": {"committer": {"date": "2026-12-22T00:00:00Z"}}}
        self.assertEqual(self.run_on([]), [])
        self.assertEqual(self.run_on([self.ASK, answer]), [])
        self.assertEqual(self.run_on([self.ASK], commits=[push]), [])
        self.assertEqual(self.run_on([self.ASK], labels=[remind.SKIP_LABEL]), [])
        self.assertEqual(self.run_on([self.ASK], today="2026-12-31"), [])


if __name__ == "__main__":
    unittest.main()
