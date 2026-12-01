"""The land skill's tests: the verdict, change_id, the workflow reader, setup's plan, and the bot's token handling, all
in-process with literal values; and the wiring that spans files and would otherwise drift."""
import contextlib
import copy
import io
import dataclasses
import datetime
import json
import pathlib
import re
import subprocess
import sys
import tempfile
import types
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
LAND_SCRIPTS = ROOT / "skills" / "shared" / "land" / "scripts"
GATEWAY_GITHUB = ROOT / "gateway" / "src" / "github.ts"

sys.path.insert(0, str(LAND_SCRIPTS))

from land_lib import github, model, policy, setup, workflows  # noqa: E402

HEAD = "a" * 40
OLD = "b" * 40
RULES = policy.Rules(design=("app/**/*.css", "app/components/**"), content=("content/**",), reviewers=("cychien",))


def facts(**changes):
    """A bot PR that changes one backend file, with no reviews, bound to HEAD."""
    base = policy.Facts(head=HEAD, author="cychien-land[bot]", head_pushed_by="cychien-land[bot]", files=("src/api.py",),
                        labels=frozenset(), body="## Scope\n\nx", change_id="cid-1", approvals=(), changes_requested_by=frozenset(),
                        preview_head=None, head_config_readable=True, owner="cychien")
    return dataclasses.replace(base, **changes)


def approved(commit=HEAD, change="cid-1", login="cychien"):
    return (policy.Approval(login, commit, change),)


class Policy(unittest.TestCase):
    """policy.verdict over literal Facts and Rules."""

    def test_a_backend_only_change_passes_with_no_review(self):
        self.assertEqual(policy.verdict(facts(), RULES), policy.Verdict(True, ("passes: no design, content, or gate path changed",)))

    def test_a_design_or_content_path_waits_for_a_listed_reviewers_approval(self):
        for path, reason in (("app/styles/a.css", "design: app/styles/a.css"), ("content/blog/x.md", "content: content/blog/x.md")):
            self.assertEqual(policy.verdict(facts(files=(path,)), RULES),
                             policy.Verdict(False, (f"waits for cychien to approve {HEAD[:12]}", reason)))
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
                             policy.Verdict(False, (f"waits for cychien to approve {HEAD[:12]}", f"gate: {gate}")))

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

    def test_an_approved_design_change_waits_for_a_preview_of_its_head(self):
        r = dataclasses.replace(RULES, preview=True)
        f = facts(files=("app/a.css",), approvals=approved(commit=OLD), preview_head=OLD)
        self.assertEqual(policy.verdict(f, r), policy.Verdict(False, (f"approved by cychien, but the preview is for {OLD[:12]}, not {HEAD[:12]}",)))
        self.assertEqual(policy.verdict(dataclasses.replace(f, preview_head=None), r).reasons[0],
                         f"approved by cychien, but the preview is for no commit, not {HEAD[:12]}")
        self.assertTrue(policy.verdict(dataclasses.replace(f, preview_head=HEAD), r).ok)
        gate_only = facts(files=(".github/workflows/x.yml",), approvals=approved())
        self.assertTrue(policy.verdict(gate_only, r).ok)

    def test_a_pull_request_the_owner_opened_and_pushed_counts_as_reviewed(self):
        f = facts(files=(".github/land.json", ".github/workflows/land-policy.yml"), author="cychien", head_pushed_by="cychien")
        self.assertEqual(policy.verdict(f, dataclasses.replace(RULES, preview=True)),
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

    def test_the_preview_section_names_its_head_only_in_the_marked_first_line(self):
        mark = f'{policy.PREVIEW_MARK}{{"head": "{HEAD}", "url": "https://p.example"}}{policy.MARK_END}'
        self.assertEqual(policy.preview_head(f"## Scope\n\nx\n\n## Preview\n\n{mark}\nhttps://p.example\n"), HEAD)
        self.assertIsNone(policy.preview_head(f"## Scope\n\n{mark}\n"))
        self.assertIsNone(policy.preview_head(f"## Preview\n\nsee below\n{mark}\n"))
        self.assertIsNone(policy.preview_head(f'## Preview\n\n{policy.PREVIEW_MARK}{{"head": "main"}}{policy.MARK_END}\n'))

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
                status, body = reply(path) if callable(reply) else reply
                return status, body if isinstance(body, str) else json.dumps(body)
        return 404, '{"message": "Not Found"}'


CONFIG = json.dumps({"version": 1, "mode": "gated", "design": ["design/**"], "content": [], "checks": ["test"], "reviewers": ["cychien"], "preview": None})


def runner_routes(reviews=(), files=("design/theme.css",), head=HEAD, author="cychien-land[bot]", pushes=None, elsewhere=(), fork=False):
    """GitHub for one PR from branch `f`. `pushes` is the branch's activity, newest first, as (actor, after, kind); by
    default the bot created the branch at HEAD. `elsewhere` is activity on other branches."""
    pr = {"head": {"sha": head, "ref": "f", "repo": {"full_name": "fork/r" if fork else "o/r"}}, "base": {"ref": "main"},
          "user": {"login": author}, "labels": [], "body": "## Scope\n\nx", "changed_files": len(files)}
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
    ]


PAYLOAD = {"action": "opened", "sender": {"login": "cychien-land[bot]"}, "repository": {"owner": {"login": "cychien"}},
           "pull_request": {"number": 5, "head": {"sha": HEAD, "repo": {"id": 77}}}}


class Runner(unittest.TestCase):
    """read_facts, rerun_verdicts, and main against a fake GitHub."""

    def test_read_facts_binds_each_approval_to_its_commits_change_id(self):
        reviews = [{"user": {"login": "cychien"}, "state": "APPROVED", "commit_id": OLD},
                   {"user": {"login": "someone"}, "state": "COMMENTED", "commit_id": HEAD}]
        f, r = policy.read_facts(FakeApi(runner_routes(reviews)), "o/r", 5, PAYLOAD)
        self.assertEqual((f.approvals, f.change_id, f.head_pushed_by, f.files, r.design),
                         ((policy.Approval("cychien", OLD, policy.change_id(DIFF)),),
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
                event.write_text(json.dumps(PAYLOAD))
                self.assertEqual(policy.main(env, FakeApi([])), 1)
            self.assertEqual(api.calls, [f"GET repos/o/r/actions/workflows/land-policy.yml/runs?event=pull_request_target&head_sha={HEAD}&per_page=100"])
            self.assertEqual(out.getvalue().split("\n"), [
                f"waits for cychien to approve {HEAD[:12]}", "design: design/theme.css", f"reran 0 verdict run(s) for {HEAD[:12]}",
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
        ruleset=None, direct_push=True, setup_pr=None, labels=(), app=setup.AppStatus(True, "cychien-land[bot]"))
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


def set_up(want):
    return found(config_text=want.config.to_text(), workflows=found().workflows + want.files[:2], actions=want.actions,
                 ruleset=as_github_returns(want.ruleset), direct_push=False, labels=want.labels)


class Setup(unittest.TestCase):
    """setup.diff, audit, and apply over literal Found and Desired."""

    def test_a_fresh_repository_gets_every_change_in_apply_order(self):
        want = setup.desired(CONFIGURED)
        self.assertEqual(setup.diff(found(settings=(("allow_auto_merge", False),) + setup.SETTINGS[1:]), want), (
            setup.Change("settings", "allow_auto_merge: false -> true"),
            setup.Change("actions", 'default_workflow_permissions: "write" -> "read"'),
            setup.Change("label", "create label land:parked"),
            setup.Change("label", "create label land:no-review"),
            setup.Change("files", "commit .github/workflows/land-policy.yml, .github/workflows/land-refresh.yml and .github/land.json to main"),
            setup.Change("ruleset", "create ruleset land on main: required checks land/policy (GitHub Actions), test, up to date, "
                                    "squash only, resolved conversations, no deletion or force push, no bypass"),
        ))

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
        self.assertEqual([c.what for c in setup.diff(f, want)], ["actions", "label", "label", "setup-pr"])
        self.assertIn("the land ruleset waits for the setup pull request: it requires land/policy, which nothing reports until the "
                      "workflow is on main; run setup again once that pull request merges", setup.audit(f, want).notes)
        merged = found(direct_push=False, workflows=found().workflows + want.files[:2], config_text=want.config.to_text(), actions=want.actions,
                       labels=want.labels)
        self.assertEqual([c.what for c in setup.diff(merged, want)], ["ruleset"])
        disabled = {**as_github_returns(want.ruleset), "enforcement": "disabled"}
        self.assertEqual([c.what for c in setup.diff(dataclasses.replace(f, ruleset=disabled), want)], ["actions", "label", "label", "setup-pr"])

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
        gh = FakeGh(f, graphql={"data": None, "errors": [{"message": "Pull request is in clean status"}]})
        with self.assertRaisesRegex(setup.SetupError, "GitHub would not arm auto-merge on https://github.com/x/pull/3: Pull request is in clean status"):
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

    def test_propose_reads_the_layout_the_checks_and_the_host(self):
        f = found(paths=("app/globals.css", "app/components/Nav.tsx", "app/components/ui/Button.tsx", "content/blog/a.mdx",
                         "src/server.ts", "node_modules/x/styles/a.css", "vercel.json"))
        self.assertEqual(setup.propose(f), setup.Proposal(design=("**/*.css", "app/components/**"), content=("content/**",),
                                                         checks=("test",), preview="npx vercel deploy --yes", reviewers=("cychien",)))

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


class FakeGh(setup.Gh):
    """The user's gh login against a fake GitHub that records every call."""

    def __init__(self, f, ruleset=(201, {"id": 9}), graphql=None, current=None):
        self.f, self.calls, self.ruleset, self.graphql = f, [], ruleset, graphql or {"data": {}}
        self.current = current if current is not None else f.ruleset
        super().__init__(run=None)

    def call(self, method, path, body=None, accept=None):
        self.calls.append((method, path, body))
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
            return 200, self.graphql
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
                                            "reviewers": ["cychien"], "preview": None})
        self.assertEqual(model.RepoConfig.from_text(text), CONFIGURED)
        self.assertEqual(policy.config_problems({"version": 2, "mode": "ff", "design": [""], "preview": "", "preview_timeout_s": True, "x": 1}), (
            "version must be 1", "mode must be one of gated, local-merge", "design must be a list of non-empty strings",
            "preview must be a command or null", "preview_timeout_s must be a positive whole number of seconds", "unknown keys: x"))
        with self.assertRaisesRegex(model.ConfigError, "version must be 1"):
            model.RepoConfig.from_text('{"version": 3}')


class Wiring(unittest.TestCase):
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
                          {"contents": "read", "pull-requests": "read"}))
        self.assertEqual((refresh.triggers, [j.name for j in refresh.jobs], refresh.permissions),
                         ({"pull_request_target": {"types": ["edited", "labeled", "unlabeled"]}, "pull_request_review": {"types": ["submitted", "dismissed"]}},
                          ["land/refresh"], {"contents": "read", "pull-requests": "read", "actions": "write"}))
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
            self.assertEqual([s for s in ("workflows", "administration") if s in levels], [], name)

    def test_land_carries_no_copy_of_the_gateway_client(self):
        sources = "\n".join(p.read_text() for p in (LAND_SCRIPTS / "land_lib").glob("*.py"))
        self.assertNotIn("def save_config", sources)
        self.assertNotIn("skills-gateway-client", sources)
        from land_lib import siblings
        self.assertEqual(pathlib.Path(siblings.gateway().__file__).resolve(),
                         (ROOT / "skills" / "shared" / "guard" / "scripts" / "guard_lib" / "gateway.py").resolve())

    def test_setup_prints_the_plan_through_its_cli(self):
        done = subprocess.run([sys.executable, str(LAND_SCRIPTS / "land.py"), "setup", "--help"], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0)
        self.assertIn("--apply", done.stdout)
        done = subprocess.run([sys.executable, str(LAND_SCRIPTS / "land.py"), "setup", "--repo", "not-a-repo"], capture_output=True, text=True)
        self.assertEqual((done.returncode, done.stdout.strip()), (2, "setup: not an owner/name repository: 'not-a-repo'"))

if __name__ == "__main__":
    unittest.main()
