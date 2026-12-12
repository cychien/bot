"""land's side of CI previews: the shot request codec, the docs-only rule, the policy's Deployment evidence, setup's
preview check and audit, `next`'s refusal of a code change with no request, and the upgrade from the preview command."""
import contextlib
import dataclasses
import importlib.util
import io
import json
import pathlib
import re
import subprocess
import sys
import unittest

from test_land import (CONFIGURED, H, HEAD, REF, LAND_SCRIPTS, OLD, PAYLOAD, ROOT, SITE, SITE_CONFIG, FakeApi, FakeGitHub,
                       GitRepos, approved, found, runner_routes, set_up, snap)
from test_land import facts as land_facts

from land_lib import model, policy, setup, steward, workspace
from land_lib import preview_request as request_codec

FIXTURE = pathlib.Path(__file__).resolve().parent / "fixtures" / "land_policy_before_previews.py"
RULES = policy.Rules(design=("design/**",), content=("docs/blog/**",), reviewers=("cychien",), previews="fly")
RUN = 4242


def facts(**changes):
    """test_land's facts with a green preview/boot, so a spec reads the one rule it is about."""
    return land_facts(**{"boot": policy.Boot("success"), **changes})


URL = "https://site-pr-5.fly.dev/"


def deployment(**changes):
    base = {"id": 9, "sha": HEAD, "task": "land-preview", "environment": "land-preview/pr-5", "transient_environment": True,
            "production_environment": False, "creator": {"login": "github-actions[bot]", "type": "Bot"},
            "payload": {"version": 1, "pull_request": 5, "head": HEAD, "run_id": RUN, "run_attempt": 1, "skipped": None}}
    return {**base, **changes}


def preview_run(**changes):
    base = {"id": RUN, "path": ".github/workflows/land-preview.yml", "event": "pull_request_target",
            "display_title": f"preview/synchronize/5/77/{HEAD}", "repository": {"id": 1, "full_name": "o/r"}}
    return {**base, **changes}


def status(state="success", **changes):
    return {"state": state, "environment_url": URL, "description": "", "creator": {"login": "github-actions[bot]"}, **changes}


def evidence_api(deployments=None, run=None, statuses=None):
    return FakeApi([
        (r"GET repos/o/r/deployments\?sha=a{40}&environment=land-preview%2Fpr-5&task=land-preview&per_page=1",
         (200, [deployment()] if deployments is None else deployments)),
        (rf"GET repos/o/r/actions/runs/{RUN}", (200, preview_run()) if run is None else run),
        (r"GET repos/o/r/deployments/9/statuses\?per_page=1", (200, [status()] if statuses is None else statuses)),
    ])


class Request(unittest.TestCase):
    """preview_request: the flags, the description block, and what it refuses."""

    def test_flags_become_a_request_and_the_block_round_trips_through_a_description(self):
        request = request_codec.from_flags([["website:/pricing", "[data-test=plans]"], ["/sites/demo?status=archived"]], None, False)
        self.assertEqual(request, request_codec.PreviewRequest(request_codec.Shots(
            request_codec.Shot("/pricing", "[data-test=plans]", "website"), (request_codec.Shot("/sites/demo?status=archived"),))))
        body = request_codec.with_request("## Scope\n\nx\n", request)
        self.assertEqual(body.split("\n")[:3], ["## Scope", "", "x"])
        self.assertTrue(body.split("\n")[-1].startswith("<!-- land:preview-request v1 ") and body.endswith(" -->"))
        self.assertEqual(request_codec.from_body(body), request)
        replaced = request_codec.with_request(body + "\n\nmore text", request_codec.from_flags([], "a backfill", True))
        self.assertEqual(request_codec.from_body(replaced),
                         request_codec.PreviewRequest(request_codec.NoPreview("a backfill"), "signed-out"))
        self.assertEqual(replaced.count("land:preview-request"), 1)
        self.assertEqual(request_codec.with_request(replaced, None), "## Scope\n\nx\n\nmore text")

    def test_no_flags_is_no_request(self):
        self.assertIsNone(request_codec.from_flags([], None, False))
        self.assertIsNone(request_codec.from_body("## Scope\n\nx"))

    def test_bad_flags_are_refused(self):
        cases = {
            "//evil.example/x": "starting with one /", "pricing": "starting with one /", "/a\\b": "backslash",
            "/%2e%2e/admin": "encoded", "/a/../b": "dot segment", "/a\x07": "control", "Website:/x": "target",
        }
        for path, why in cases.items():
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, why):
                request_codec.from_flags([[path]], None, False)
        with self.assertRaisesRegex(ValueError, "at most 8 shots"):
            request_codec.from_flags([[f"/p{i}"] for i in range(9)], None, False)
        self.assertEqual(len(request_codec.shots_of(request_codec.from_flags([[f"/p{i}"] for i in range(8)], None, False))), 8)
        with self.assertRaisesRegex(ValueError, "a path and at most one CSS selector"):
            request_codec.from_flags([["/a", "b", "c"]], None, False)
        with self.assertRaisesRegex(ValueError, "needs --shot or --no-preview"):
            request_codec.from_flags([], None, True)
        with self.assertRaisesRegex(ValueError, "one line"):
            request_codec.from_flags([], "two\nlines", False)

    def test_a_block_that_is_duplicated_malformed_or_not_canonical_is_refused(self):
        block = request_codec.block(request_codec.from_flags([["/a"]], None, False))
        with self.assertRaisesRegex(ValueError, "more than one"):
            request_codec.from_body(f"{block}\n{block}")
        with self.assertRaisesRegex(ValueError, "malformed"):
            request_codec.from_body("<!-- land:preview-request v1 not*base64 -->")
        forged = request_codec.base64.urlsafe_b64encode(json.dumps(
            {"session": "reviewer", "evidence": {"shots": [{"path": "/a"}]}}).encode()).decode().rstrip("=")
        with self.assertRaisesRegex(ValueError, "canonical"):
            request_codec.from_body(f"<!-- land:preview-request v1 {forged} -->")
        sneaky = request_codec.base64.urlsafe_b64encode(json.dumps(
            {"evidence": {"shots": [{"path": "https://evil.example/"}]}, "session": "reviewer"}, separators=(",", ":"),
            sort_keys=True).encode()).decode().rstrip("=")
        with self.assertRaisesRegex(ValueError, "starting with one /"):
            request_codec.from_body(f"<!-- land:preview-request v1 {sneaky} -->")

    def test_the_command_line_prints_the_block_for_a_pull_request_opened_without_land(self):
        done = subprocess.run(["python3", str(LAND_SCRIPTS / "land_lib" / "preview_request.py"), "--shot", "/pricing", "main"],
                              capture_output=True, text=True, check=True)
        self.assertEqual(request_codec.from_body(done.stdout),
                         request_codec.PreviewRequest(request_codec.Shots(request_codec.Shot("/pricing", "main"))))


class DocsOnly(unittest.TestCase):
    def test_only_docs_and_the_root_documentation_files_are_docs(self):
        cases = {
            ("docs/guide.md",): True, ("docs/a/b/c.png", "README.md", "LICENSE", "CHANGELOG.md", "AGENTS.md", "CONTRIBUTING.rst"): True,
            (): False, ("docs",): False, ("site/README.md",): False, ("docs/a.md", "src/app.py"): False,
            ("docs/old.md", "src/new.md"): False, (".preview/app.json",): False, ("readme.md",): False, ("README.html",): False,
        }
        for files, expected in cases.items():
            with self.subTest(files=files):
                self.assertIs(policy.docs_only(files), expected)


class Verdict(unittest.TestCase):
    """policy.verdict for a repository that requires preview/boot."""

    def held(self, preview, **changes):
        return policy.verdict(facts(files=("design/theme.css",), approvals=approved(), preview=preview, **changes), RULES)

    def test_an_approved_design_change_waits_for_the_preview_of_its_exact_head(self):
        self.assertEqual(self.held(policy.PreviewReady(URL)), policy.Verdict(True, (f"passes: approved by cychien, with the preview of {HEAD[:12]} at {URL}",)))
        self.assertEqual(self.held(policy.PreviewMissing()), policy.Verdict(False, (
            f"approved by cychien, but no preview of {HEAD[:12]} is ready yet; land-refresh reruns this verdict when land-preview finishes",)))
        self.assertEqual(self.held(policy.PreviewFailed("build: the Dockerfile failed")), policy.Verdict(False, (
            f"approved by cychien, but the preview of {HEAD[:12]} failed: build: the Dockerfile failed",)))
        self.assertEqual(self.held(policy.PreviewUnavailable("fork")), policy.Verdict(True, (
            f"passes: approved by cychien; {HEAD[:12]} has no preview because it comes from a fork",)))
        self.assertEqual(self.held(policy.PreviewUnavailable("missing-secret")), policy.Verdict(True, (
            f"passes: approved by cychien; {HEAD[:12]} has no preview because the repository holds no preview token",)))

    def test_no_preview_is_asked_where_none_is_deployed_or_needed(self):
        missing = policy.PreviewMissing()
        self.assertTrue(policy.verdict(facts(files=("docs/blog/post.md",), approvals=approved(), preview=missing), RULES).ok)
        self.assertTrue(policy.verdict(facts(files=("design/theme.css",), approvals=approved(), preview=missing),
                                       dataclasses.replace(RULES, previews=None)).ok)
        self.assertTrue(policy.verdict(facts(files=("design/theme.css",), author="cychien", head_pushed_by="cychien", preview=missing), RULES).ok)
        self.assertTrue(policy.verdict(facts(files=(".github/land.json",), approvals=approved(), preview=missing), RULES).ok)
        waived = facts(files=("design/theme.css", ".github/workflows/ci.yml"), approvals=approved(), preview=missing,
                       labels=frozenset({"land:no-review"}))
        self.assertTrue(policy.verdict(waived, RULES).ok)

    def test_the_authors_request_decides_the_review_where_it_is_written(self):
        shots = request_codec.with_request("## Scope\n\nx", request_codec.from_flags([["/"]], None, False))
        none = request_codec.with_request("## Scope\n\nx", request_codec.from_flags([], "a spacing tweak", False))
        missing, ready = policy.PreviewMissing(), policy.PreviewReady(URL)
        waits = f"waits for cychien to approve {HEAD[:12]}"
        cases = (
            (dict(body=shots), policy.Verdict(False, (waits, policy.ASKED_REASON), wants_review=True)),
            (dict(body=shots, approvals=approved(), preview=missing), policy.Verdict(False, (
                f"approved by cychien, but no preview of {HEAD[:12]} is ready yet; land-refresh reruns this verdict when land-preview finishes",))),
            (dict(body=shots, approvals=approved(), preview=ready), policy.Verdict(True, (
                f"passes: approved by cychien, with the preview of {HEAD[:12]} at {URL}",))),
            (dict(body=none, files=("design/theme.css", "docs/blog/post.md")), policy.Verdict(True, ("passes: its author judged it needs no review",))),
            (dict(body=none, files=(".github/workflows/ci.yml",)), policy.Verdict(False, (waits, "gate: .github/workflows/ci.yml"), wants_review=True)),
            (dict(body=shots, labels=frozenset({"land:no-review"})), policy.Verdict(True, ("passes: the owner waived review of this PR",))),
            (dict(body=none, labels=frozenset({"land:no-preview"})), policy.Verdict(False, (waits, policy.OWNER_REVIEWS_REASON), wants_review=True)),
            (dict(body=none, labels=frozenset({"land:no-preview"}), approvals=approved(), preview=missing), policy.Verdict(True, ("passes: approved by cychien",))),
            (dict(body=shots, labels=frozenset({"land:no-preview"}), approvals=approved(), preview=missing), policy.Verdict(True, ("passes: approved by cychien",))),
            (dict(files=("design/theme.css",)), policy.Verdict(False, (waits, "design: design/theme.css"), wants_review=True)),
        )
        for changes, expected in cases:
            with self.subTest(changes={k: v for k, v in changes.items() if k != "approvals"}):
                self.assertEqual(policy.verdict(facts(**changes), RULES), expected)

    def test_policy_reads_the_request_block_the_codec_writes_and_holds_one_it_cannot_read(self):
        marker = request_codec.MARKER
        self.assertEqual(policy.REQUEST_MARKER, marker)
        for body, asks in (("## Scope\n\nx", False),
                           (request_codec.with_request("x", request_codec.from_flags([["/a", ".hero"], ["web:/b"]], None, True)), True),
                           (request_codec.with_request("x", request_codec.from_flags([], "a refactor", False)), False),
                           (f"x\n\n{marker}!!! -->", True),
                           (f"x\n\n{marker}e30 -->", True),
                           (request_codec.with_request("x", request_codec.from_flags([], "a refactor", False)) + f"\n{marker}e30 -->", True)):
            with self.subTest(body=body[-40:]):
                self.assertEqual(policy.asks_owner(body), asks)
                self.assertEqual(policy.has_request(body), marker.strip() in body)
        import base64
        for data, asks in (('{"evidence":{"no_shot":"x"},"session":"reviewer"}', False), ('{"evidence":{"no_shot":"x"}}', True),
                           ('{"evidence":{"no_shot":""},"session":"reviewer"}', True), ('{"evidence":{"no_shot":"  "},"session":"reviewer"}', True),
                           ('{"evidence":{"no_shot":"' + "x" * 301 + '"},"session":"reviewer"}', True),
                           ('{"evidence":{"no_shot":"a\\nb"},"session":"reviewer"}', True),
                           ('{"session":"reviewer","evidence":{"no_shot":"x"}}', True), ('{"evidence":{"no_shot":"x"},"session":"owner"}', True),
                           ('{"evidence":{"no_shot":"\\ud800"},"session":"reviewer"}', True)):
            body = f"x\n\n{marker}{base64.urlsafe_b64encode(data.encode()).decode().rstrip('=')} -->"
            with self.subTest(data=data[:60]):
                self.assertEqual(policy.asks_owner(body), asks)
                try:
                    decoded = request_codec.from_body(body)
                except ValueError:
                    decoded = None
                self.assertEqual(not asks, decoded is not None and isinstance(decoded.evidence, request_codec.NoPreview))

    def test_a_waiver_label_or_a_new_request_reruns_the_heads_preview_runs(self):
        body = request_codec.with_request("## Scope\n\nx", request_codec.from_flags([["/a"]], None, False))
        none = request_codec.with_request("## Scope\n\nx", request_codec.from_flags([], "a refactor", False))
        pr = {"body": body}
        for payload, changes in (({"action": "labeled", "label": {"name": "land:no-preview"}}, True),
                                 ({"action": "unlabeled", "label": {"name": "land:no-review"}}, True),
                                 ({"action": "labeled", "label": {"name": "land:stacked"}}, False),
                                 ({"action": "edited", "changes": {"body": {"from": none}}}, True),
                                 ({"action": "edited", "changes": {"body": {"from": body + "\n\nmore words"}}}, False),
                                 ({"action": "edited", "changes": {"title": {"from": "x"}}}, False),
                                 ({"action": "submitted"}, False)):
            with self.subTest(payload=payload):
                self.assertEqual(policy.changes_preview({**payload, "pull_request": pr}), changes)
        title = policy.preview_run_name("opened", 5, 77, HEAD)
        runs = [{"id": 1, "display_title": title}, {"id": 2, "display_title": policy.preview_run_name("opened", 6, 77, HEAD)}]
        api = FakeApi([
            (r"GET repos/o/r/actions/workflows/land-preview\.yml/runs\?.*", (200, {"workflow_runs": runs})),
            (r"GET repos/o/r/actions/runs/1", (200, {"status": "completed"})),
            (r"POST repos/o/r/actions/runs/1/rerun", (201, {})),
        ])
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(policy.rerun_previews(api, "o/r", 5, 77, HEAD), 1)
        self.assertEqual(out.getvalue(), "reran preview run 1\n")

    def test_without_previews_a_request_never_replaces_the_paths(self):
        none = request_codec.with_request("## Scope\n\nx", request_codec.from_flags([], "a spacing tweak", False))
        rules = dataclasses.replace(RULES, previews=None)
        self.assertEqual(policy.verdict(facts(body=none, files=("design/theme.css",)), rules),
                         policy.Verdict(False, (f"waits for cychien to approve {HEAD[:12]}", "design: design/theme.css"), wants_review=True))


    def test_a_listed_boot_check_turns_nothing_on(self):
        config = {"version": 1, "mode": "gated", "design": ["design/**"], "checks": ["test", "preview/boot"], "reviewers": ["cychien"]}
        self.assertFalse(policy.rules(json.dumps(config)).previews)
        legacy = {**config, "checks": ["test"], "preview": "npx vercel deploy", "preview_cleanup": "x", "preview_timeout_s": 60}
        self.assertEqual(policy.rules(json.dumps(legacy)), policy.Rules(design=("design/**",), reviewers=("cychien",)))


class ReadPreview(unittest.TestCase):
    """policy.read_preview over GitHub's answers."""

    def test_a_ready_deployment_from_land_preview_for_the_head_is_ready(self):
        api = evidence_api()
        self.assertEqual(policy.read_preview(api, "o/r", 5, HEAD), policy.PreviewReady(URL))
        self.assertEqual(api.calls, [
            f"GET repos/o/r/deployments?sha={HEAD}&environment=land-preview%2Fpr-5&task=land-preview&per_page=1",
            f"GET repos/o/r/actions/runs/{RUN}", "GET repos/o/r/deployments/9/statuses?per_page=1"])

    def test_the_latest_status_decides(self):
        cases = (
            ([], policy.PreviewMissing()),
            ([status("in_progress")], policy.PreviewMissing()),
            ([status("failure", description="deploy: the app did not answer")], policy.PreviewFailed("deploy: the app did not answer")),
            ([status("inactive")], policy.PreviewMissing()),
            ([status("success", environment_url="http://site-pr-5.fly.dev/")], policy.PreviewFailed("the Deployment has no https link")),
            ([status(creator={"login": "cychien-land[bot]"})], policy.PreviewFailed("the Deployment's status was not written by GitHub Actions")),
        )
        for statuses, expected in cases:
            with self.subTest(statuses=statuses):
                self.assertEqual(policy.read_preview(evidence_api(statuses=statuses), "o/r", 5, HEAD), expected)
        self.assertEqual(policy.read_preview(evidence_api(deployments=[]), "o/r", 5, HEAD), policy.PreviewMissing())

    def test_an_inactive_status_passes_only_for_a_typed_skip(self):
        for skipped, expected in (("fork", policy.PreviewUnavailable("fork")), ("missing-secret", policy.PreviewUnavailable("missing-secret")),
                                  ("docs", policy.PreviewMissing()), (None, policy.PreviewMissing())):
            payload = {**deployment()["payload"], "skipped": skipped}
            api = evidence_api(deployments=[deployment(payload=payload)], statuses=[status("inactive")])
            with self.subTest(skipped=skipped):
                self.assertEqual(policy.read_preview(api, "o/r", 5, HEAD), expected)

    def test_a_deployment_another_workflow_or_writer_made_is_not_evidence(self):
        not_land_preview = "the Deployment was not written by .github/workflows/land-preview.yml for this pull request and head"
        cases = (
            (deployment(creator={"login": "cychien-land[bot]"}), None, "the Deployment was not created by GitHub Actions"),
            (deployment(sha=OLD), None, "the Deployment is not for this head"),
            (deployment(transient_environment=False), None, "the Deployment is not a transient preview environment"),
            (deployment(payload={**deployment()["payload"], "pull_request": 6}), None,
             "the Deployment's payload does not name this pull request and head"),
            (deployment(), (200, preview_run(path=".github/workflows/ci.yml")), not_land_preview),
            (deployment(), (200, preview_run(event="pull_request")), not_land_preview),
            (deployment(), (200, preview_run(display_title=f"preview/synchronize/6/77/{HEAD}")), not_land_preview),
            (deployment(), (200, preview_run(display_title="preview/maintenance")), not_land_preview),
            (deployment(), (404, {"message": "Not Found"}), "the run that wrote the Deployment cannot be read"),
        )
        for found_deployment, run, why in cases:
            with self.subTest(why=why, run=run):
                api = evidence_api(deployments=[found_deployment], run=run)
                self.assertEqual(policy.read_preview(api, "o/r", 5, HEAD), policy.PreviewFailed(why))
                self.assertNotIn("GET repos/o/r/deployments/9/statuses?per_page=1", api.calls)

    def test_a_request_that_fails_raises(self):
        with self.assertRaisesRegex(RuntimeError, "HTTP 502"):
            policy.read_preview(evidence_api(run=(502, "bad gateway")), "o/r", 5, HEAD)


class ReadFacts(unittest.TestCase):
    CONFIG = json.dumps({"version": 1, "mode": "gated", "design": ["design/**"], "content": [], "checks": ["test", "preview/boot"],
                         "reviewers": ["cychien"]})

    def api(self, reviews):
        routes = [(r"GET repos/o/r/contents/\.github/land\.json\?ref=main", (200, self.CONFIG))] + runner_routes(reviews=reviews)
        return FakeApi(routes + evidence_api().routes + boot_api().routes)

    def test_the_deployment_is_read_only_for_an_approved_held_change(self):
        review = {"id": 1, "user": {"login": "cychien"}, "state": "APPROVED", "commit_id": HEAD, "submitted_at": "2026-12-08T00:00:00Z"}
        api = self.api([review])
        found_facts, rules = policy.read_facts(api, "o/r", 5, PAYLOAD)
        self.assertEqual((found_facts.preview, rules.previews), (policy.PreviewReady(URL), "fly"))
        self.assertEqual(policy.verdict(found_facts, rules).ok, True)
        unapproved = self.api([])
        self.assertEqual(policy.read_facts(unapproved, "o/r", 5, PAYLOAD)[0].preview, policy.PreviewMissing())
        self.assertFalse(any("deployments" in call for call in unapproved.calls))


def boot_api(runs=None, jobs=None, workflow=True):
    title = f"preview/synchronize/5/77/{HEAD}"
    listed = [preview_run(id=RUN, display_title=title), preview_run(id=RUN - 1, display_title=title),
              preview_run(id=RUN + 1, display_title=f"preview/synchronize/6/77/{HEAD}"),
              preview_run(id=RUN + 2, display_title=title, path=".github/workflows/other.yml")] if runs is None else runs
    boot = {"name": "preview/boot", "status": "completed", "conclusion": "success", "html_url": "https://github.com/o/r/job/1"}
    return FakeApi([
        (r"GET repos/o/r/contents/\.github/workflows/land-preview\.yml\?ref=main", (200, "name: land-preview\n") if workflow else (404, "")),
        (rf"GET repos/o/r/actions/workflows/land-preview\.yml/runs\?event=pull_request_target&head_sha={HEAD}&per_page=100",
         (200, {"workflow_runs": listed})),
        (rf"GET repos/o/r/actions/runs/{RUN}/jobs\?per_page=100",
         (200, {"jobs": [{"name": "fly", "status": "completed", "conclusion": "failure"}, boot] if jobs is None else jobs})),
    ])


class Boot(unittest.TestCase):
    """With land-preview.yml on the base, land/policy itself waits for the head's preview/boot."""

    ON = RULES

    def test_a_change_that_would_pass_waits_for_a_green_boot(self):
        head = HEAD[:12]
        self.assertEqual(policy.verdict(facts(boot=policy.Boot("success")), self.ON),
                         policy.Verdict(True, ("passes: no design, content, or gate path changed",)))
        self.assertEqual(policy.verdict(facts(boot=policy.Boot("pending")), self.ON), policy.Verdict(False, (
            f"waits for preview/boot on {head}; land-refresh reruns this verdict when land-preview finishes",)))
        self.assertEqual(policy.verdict(facts(boot=None), self.ON), policy.verdict(facts(boot=policy.Boot("pending")), self.ON))
        self.assertEqual(policy.verdict(facts(boot=policy.Boot("failure", "https://github.com/o/r/job/1")), self.ON),
                         policy.Verdict(False, (f"preview/boot failed on {head}: https://github.com/o/r/job/1",)))
        self.assertEqual(policy.verdict(facts(files=("README.md",), boot=policy.Boot("success")), self.ON).ok, True)

    def test_a_verdict_that_fails_anyway_and_a_repository_without_previews_ignore_the_boot(self):
        unreviewed = policy.verdict(facts(files=("design/theme.css",), boot=policy.Boot("failure")), self.ON)
        self.assertEqual((unreviewed.ok, unreviewed.wants_review), (False, True))
        self.assertEqual(policy.verdict(facts(boot=policy.Boot("failure")), dataclasses.replace(RULES, previews=None)).ok, True)

    def test_the_rules_turn_previews_on_from_the_workflow_alone(self):
        text = json.dumps({"version": 1, "mode": "gated", "design": [], "content": [], "checks": ["test"], "reviewers": ["cychien"]})
        self.assertEqual((policy.rules(text).previews, policy.rules(text, "fly").previews), (None, "fly"))

    def test_read_boot_reads_the_newest_land_preview_run_of_this_head(self):
        self.assertEqual(policy.read_boot(boot_api(), "o/r", 5, 77, HEAD), policy.Boot("success", "https://github.com/o/r/job/1"))
        red = {"name": "preview/boot", "status": "completed", "conclusion": "failure", "html_url": "https://github.com/o/r/job/2"}
        self.assertEqual(policy.read_boot(boot_api(jobs=[red]), "o/r", 5, 77, HEAD), policy.Boot("failure", "https://github.com/o/r/job/2"))
        running = {"name": "preview/boot", "status": "in_progress", "conclusion": None}
        self.assertEqual(policy.read_boot(boot_api(jobs=[running]), "o/r", 5, 77, HEAD), policy.Boot("pending"))
        self.assertEqual(policy.read_boot(boot_api(jobs=[]), "o/r", 5, 77, HEAD), policy.Boot("pending"))
        self.assertEqual(policy.read_boot(boot_api(runs=[]), "o/r", 5, 77, HEAD), policy.Boot("pending"))
        forged = [preview_run(id=RUN, display_title=f"preview/synchronize/5/77/{HEAD}", path=".github/workflows/ci.yml")]
        self.assertEqual(policy.read_boot(boot_api(runs=forged), "o/r", 5, 77, HEAD), policy.Boot("pending"))

    def test_read_facts_reads_the_boot_only_with_the_workflow_on_the_base(self):
        config = (r"GET repos/o/r/contents/\.github/land\.json\?ref=main", (200, CONFIG_TEXT))
        on = FakeApi([config, *runner_routes(), *boot_api().routes])
        found_facts, rules = policy.read_facts(on, "o/r", 5, PAYLOAD)
        self.assertEqual((rules.previews, found_facts.boot), ("fly", policy.Boot("success", "https://github.com/o/r/job/1")))
        off = FakeApi([config, *runner_routes(), *boot_api(workflow=False).routes])
        found_facts, rules = policy.read_facts(off, "o/r", 5, PAYLOAD)
        self.assertEqual((rules.previews, found_facts.boot), (None, None))
        self.assertFalse(any("actions/workflows" in call for call in off.calls))

    def test_next_waits_on_the_boot_check_while_previews_are_on(self):
        self.assertEqual(dataclasses.replace(SITE_CONFIG, checks=("test",), previews="fly").required, ("test", "preview/boot"))
        self.assertEqual(dataclasses.replace(SITE_CONFIG, checks=("test", "preview/boot"), previews="fly").required, ("test", "preview/boot"))
        self.assertEqual(dataclasses.replace(SITE_CONFIG, checks=("test",)).required, ("test",))
        self.assertEqual(dataclasses.replace(SITE_CONFIG, checks=("test",), previews="fly"), dataclasses.replace(SITE_CONFIG, checks=("test",)))


CONFIG_TEXT = json.dumps({"version": 1, "mode": "gated", "design": ["design/**"], "content": [], "checks": ["test"], "reviewers": ["cychien"]})


class Refresh(unittest.TestCase):
    """A completed land-preview run reruns its head's verdict."""

    def payload(self, **run):
        return {"repository": {"id": 1}, "workflow_run": {"path": ".github/workflows/land-preview.yml", "event": "pull_request_target",
                                                          "display_title": f"preview/opened/5/77/{HEAD}", "repository": {"id": 1}, **run}}

    def api(self, pr_head=HEAD, pr_state="open", rerun=(201, "")):
        return FakeApi([
            (r"GET repos/o/r/pulls/5", (200, {"state": pr_state, "head": {"sha": pr_head}})),
            (rf"GET repos/o/r/actions/workflows/land-policy\.yml/runs\?event=pull_request_target&head_sha={HEAD}&per_page=100",
             (200, {"workflow_runs": [{"id": 31, "display_title": f"land/pull_request_target/opened/5/77/{HEAD}", "status": "completed"}]})),
            (r"GET repos/o/r/actions/runs/31", (200, {"status": "completed"})),
            (r"POST repos/o/r/actions/runs/31/rerun", rerun),
        ])

    def test_it_reruns_the_verdict_of_the_head_the_run_deployed(self):
        api = self.api()
        self.assertEqual(policy.refresh_after_preview(api, "o/r", self.payload()), 1)
        self.assertIn("POST repos/o/r/actions/runs/31/rerun", api.calls)

    def test_anything_else_reruns_nothing(self):
        cases = (
            (self.payload(path=".github/workflows/ci.yml"), self.api()),
            (self.payload(event="pull_request"), self.api()),
            (self.payload(repository={"id": 2}), self.api()),
            (self.payload(display_title=f"preview/closed/5/77/{HEAD}"), self.api()),
            (self.payload(display_title="preview/maintenance"), self.api()),
            (self.payload(), self.api(pr_head=OLD)),
            (self.payload(), self.api(pr_state="closed")),
        )
        for payload, api in cases:
            with self.subTest(run=payload["workflow_run"]):
                self.assertEqual(policy.refresh_after_preview(api, "o/r", payload), 0)
                self.assertFalse(any(call.startswith("POST") for call in api.calls))

    def test_the_policy_entry_point_takes_a_workflow_run(self):
        event = ROOT / "tests" / "__pycache__" / "workflow_run_event.json"
        event.parent.mkdir(exist_ok=True)
        event.write_text(json.dumps(self.payload()))
        environ = {"GITHUB_EVENT_PATH": str(event), "GITHUB_EVENT_NAME": "workflow_run", "GITHUB_REPOSITORY": "o/r", "GH_TOKEN": "x"}
        self.assertEqual(policy.main(environ, self.api()), 0)


def old_policy():
    spec = importlib.util.spec_from_file_location("land_policy_before_previews", FIXTURE)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def with_boot(config: model.RepoConfig) -> model.RepoConfig:
    return dataclasses.replace(config, checks=(*config.checks, "preview/boot"))


class Upgrade(unittest.TestCase):
    """AC18: what the rollout relies on, proved against the policy every gated repository runs today."""

    def test_an_old_pasted_policy_accepts_the_new_config_and_asks_it_for_no_preview(self):
        old = old_policy()
        before = model.RepoConfig.from_text(json.dumps({"version": 1, "mode": "gated", "design": ["design/**"], "checks": ["test"],
                                                         "reviewers": ["cychien"], "preview": "npx wrangler preview",
                                                         "preview_cleanup": "npx wrangler preview delete"}))
        after = with_boot(before)
        approved_design = old.Facts(head=HEAD, author="cychien-land[bot]", head_pushed_by="cychien-land[bot]", files=("design/a.css",),
                                    labels=frozenset(), body="## Scope\n\nx", change_id="cid-1",
                                    approvals=(old.Approval("cychien", HEAD, frozenset({"cid-1"})),), changes_requested_by=frozenset(),
                                    preview_head=None, head_config_readable=True, owner="cychien")
        legacy_text = json.dumps({"version": 1, "mode": "gated", "design": ["design/**"], "checks": ["test"], "reviewers": ["cychien"],
                                  "preview": "npx wrangler preview"})
        self.assertEqual(old.verdict(approved_design, old.rules(legacy_text)).ok, False)
        self.assertEqual(old.config_problems(json.loads(after.to_text())), ())
        self.assertEqual(old.verdict(approved_design, old.rules(after.to_text())),
                         old.Verdict(True, ("passes: approved by cychien",)))
        self.assertEqual(json.loads(after.to_text())["checks"], ["test", "preview/boot"])

    def test_setup_does_not_hold_a_config_that_only_drops_the_legacy_keys(self):
        legacy = json.dumps({"version": 1, "mode": "gated", "design": ["design/**"], "content": [], "checks": ["test"],
                             "reviewers": ["cychien"], "preview": "npx wrangler preview", "preview_cleanup": "x"})
        old = setup.desired(CONFIGURED)
        stale = set_up(old, config_text=legacy,
                       workflows=found().workflows + tuple((path, "name: land-policy (older)\n") for path, _ in old.files[:2]))
        want = setup.desired(model.RepoConfig.from_text(legacy))
        self.assertIs(setup.staged(stale, want), want)
        self.assertEqual(json.loads(dict(want.files)[".github/land.json"]),
                         {"version": 1, "mode": "gated", "design": ["design/**"], "content": [], "checks": ["test"], "reviewers": ["cychien"]})
        held = setup.staged(stale, setup.desired(dataclasses.replace(model.RepoConfig.from_text(legacy), checks=("test", "lint"))))
        self.assertEqual(held.held, model.RepoConfig.from_text(legacy))
        self.assertEqual(setup.differing(lambda path: legacy if path == ".github/land.json" else None, want)[-1], ".github/land.json")

    def test_a_behind_pull_request_whose_only_red_check_never_reported_is_updated_not_fixed(self):
        never = (model.Check("test", model.CheckState.PASSED), model.Check("preview/boot", model.CheckState.FAILED, missing=True),
                 model.Check("land/policy", model.CheckState.PASSED))
        config = dataclasses.replace(SITE_CONFIG, checks=("test", "preview/boot"))
        self.assertEqual(steward.classify(snap(behind=True, checks=never), config).cls, model.PRClass.BEHIND)
        self.assertEqual(steward.classify(snap(behind=False, checks=never), config).cls, model.PRClass.CI_RED)
        red = (never[0], model.Check("preview/boot", model.CheckState.FAILED), never[2])
        self.assertEqual(steward.classify(snap(behind=True, checks=red), config).cls, model.PRClass.CI_RED)

    def test_a_red_preview_boot_is_a_fix_round(self):
        red = (model.Check("test", model.CheckState.PASSED), model.Check("preview/boot", model.CheckState.FAILED, "https://x/job/1", 1),
               model.Check("land/policy", model.CheckState.PASSED))
        assessed = steward.classify(snap(checks=red), dataclasses.replace(SITE_CONFIG, checks=("test", "preview/boot")))
        self.assertEqual((assessed.cls, assessed.failed), (model.PRClass.CI_RED, ("preview/boot",)))
        self.assertEqual(model.CAUSE[assessed.cls], "ci")

    def test_no_skill_passes_a_removed_flag(self):
        removed = re.compile(r"--preview-path|--preview-cleanup|--no-shot\b|land[^\n]*setup[^\n]*--preview\b")
        found_in = [str(path.relative_to(ROOT)) for path in (ROOT / "skills").rglob("*")
                    if path.is_file() and path.suffix in (".md", ".py", ".sh", ".yml", ".yaml", ".json")
                    and removed.search(path.read_text(errors="replace"))]
        self.assertEqual(found_in, [])

    def test_a_legacy_config_parses_notes_and_drops_its_keys(self):
        legacy = model.RepoConfig.from_text(json.dumps({"version": 1, "mode": "gated", "checks": ["test"], "preview": "x",
                                                         "preview_timeout_s": 60}))
        self.assertEqual((legacy.legacy_preview, legacy.checks), (True, ("test",)))
        self.assertNotIn("preview", legacy.to_text())
        self.assertIn(model.LEGACY_PREVIEW_NOTE, setup.audit(found(config_text=legacy.to_text()), setup.desired(legacy)).notes)
        receipt = {"v": 1, "round": 1, "cause": "preview", "prior": "2" * 40, "failed": ["preview"], "tried": [], "answers": []}
        from land_lib import receipts
        self.assertEqual(receipts.from_data(receipt).cause, "ci")


PREVIEW_WORKFLOW = """name: land-preview
on:
  pull_request_target:
    types: [opened, synchronize, reopened, closed]
  schedule:
    - cron: "17 4 * * *"
permissions: {}
jobs:
  fly:
    runs-on: x
    permissions:
      deployments: write
  boot:
    name: preview/boot
    runs-on: x
    permissions:
      contents: write
"""


class Setup(unittest.TestCase):
    """setup with the land-preview workflow on the default branch."""

    def with_preview(self, *extra, **changes):
        return found(workflows=found().workflows + ((".github/workflows/land-preview.yml", PREVIEW_WORKFLOW), *extra), **changes)

    def test_a_listed_boot_check_leaves_the_config_and_the_ruleset(self):
        want = setup.desired(with_boot(CONFIGURED))
        checks_rule = next(r for r in want.ruleset["rules"] if r["type"] == "required_status_checks")
        self.assertEqual(checks_rule["parameters"]["required_status_checks"], [{"context": "test"}, {"context": "land/policy", "integration_id": 15368}])
        self.assertEqual(want.config.checks, ("test",))
        self.assertEqual(setup.propose(self.with_preview()).checks, ("test",))

    def test_the_audit_requires_the_producer_and_refuses_a_forger(self):
        want = setup.desired(with_boot(CONFIGURED))
        self.assertEqual(setup.audit(self.with_preview(), want).refusals, ())
        self.assertEqual(setup.audit(found(), want).refusals, ())
        forger = ".github/workflows/deploy.yml", "name: deploy\non: pull_request\njobs:\n  d:\n    runs-on: x\n    permissions:\n      deployments: write\n"
        refusals = setup.audit(self.with_preview(forger), want).refusals
        self.assertEqual(refusals, (".github/workflows/deploy.yml can run code that is not on main and job `d` can write deployments, "
                                    "so it could forge the preview land/policy reads; drop that permission or the trigger",))
        job = "jobs:\n  d:\n    runs-on: x\n    permissions:\n      deployments: write\n"
        for on in ("push", "push:\n    branches: [main, 'land/**']", "push:\n    tags: ['v*']", "workflow_dispatch", "workflow_run:\n    workflows: [ci]",
                   "merge_group", "issue_comment"):
            pusher = ".github/workflows/p.yml", f"name: p\non:\n  {on}\n{job}" if "\n" in on else f"name: p\non: {on}\n{job}"
            self.assertEqual(len(setup.audit(self.with_preview(pusher), want).refusals), 1, on)
        main_only = ".github/workflows/p.yml", f"name: p\non:\n  push:\n    branches: [main]\n    paths: ['site/**']\n{job}"
        self.assertEqual(setup.audit(self.with_preview(main_only), want).refusals, ())
        nightly = ".github/workflows/n.yml", f"name: n\non:\n  schedule:\n    - cron: '0 3 * * *'\n{job}"
        self.assertEqual(setup.audit(self.with_preview(nightly), want).refusals, ())
        default_write = ".github/workflows/x.yml", "name: x\non: pull_request_target\njobs:\n  d:\n    runs-on: x\n"
        self.assertEqual(setup.audit(self.with_preview(default_write, actions=(("default_workflow_permissions", "write"),)), want).refusals, ())
        imposter = ".github/workflows/y.yml", "name: y\non: push\njobs:\n  b:\n    name: preview/boot\n    runs-on: x\n"
        self.assertIn(".github/workflows/y.yml also reports `preview/boot`; only .github/workflows/land-preview.yml may",
                      setup.audit(self.with_preview(imposter), want).refusals)

    def test_a_public_repository_lets_the_preview_workflow_run_before_it_has_one(self):
        before_previews = {**setup.EVENT_POLICY, "id": 4, "source_type": "Repository",
                           "conditions": {"workflow_path": {"include": list(model.WORKFLOW_PATHS), "exclude": []}},
                           "rules": [{"type": "restrict_action_events",
                                      "parameters": {"allowed_events": ["pull_request_review", "pull_request_target", "push"]}}]}
        for f in (found(event_policy=before_previews), self.with_preview(event_policy=before_previews)):
            self.assertEqual(setup.events_change(f).summary, "update Actions policy land: .github/workflows/land-policy.yml and "
                             ".github/workflows/land-refresh.yml and .github/workflows/land-preview.yml may run on "
                             "check_run, pull_request_review, pull_request_target, push, schedule, workflow_dispatch, workflow_run")
            self.assertIsNone(setup.events_change(dataclasses.replace(f, private=True)))
        self.assertIsNone(setup.events_change(found()))

    def test_the_setup_pull_request_carries_a_no_preview_request(self):
        body = setup._setup_preview_body(setup.SETUP_PR_BODY)
        self.assertEqual(request_codec.from_body(body), request_codec.PreviewRequest(request_codec.NoPreview(setup.SETUP_NO_PREVIEW)))
        self.assertTrue(body.startswith(setup.SETUP_PR_BODY.rstrip()))


INSTALLED = "name: land-preview\non: pull_request_target\njobs: {}\n"


class Publication(GitRepos):
    """`next` in a repository whose default branch holds land-preview.yml."""

    def setUp(self):
        super().setUp()
        (self.work / ".github" / "workflows").mkdir(parents=True)
        (self.work / ".github" / "workflows" / "land-preview.yml").write_text(INSTALLED)
        self.git(self.work, "add", ".")
        self.git(self.work, "commit", "--quiet", "-m", "ci: previews")
        self.git(self.work, "push", "--quiet", "origin", "main")

    def test_a_code_change_with_no_request_publishes_nothing(self):
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        self.commit("src/app.py", "x\n", "feat(app): add x")
        fake = FakeGitHub(SITE)
        result = steward.advance(str(self.work), steward.Request(title="feat(app): add x", body="## Scope\n\nx\n"), None,
                                 make_bot=lambda repo: fake)
        self.assertEqual(fake.calls, [])
        self.assertEqual(result.plan.instruction, model.Describe((steward.NEEDS_PREVIEW_REQUEST,)))

    def test_a_shot_goes_into_the_description_the_pull_request_opens_with(self):
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        head = self.commit("src/app.py", "x\n", "feat(app): add x")
        opened = []

        class Recording(FakeGitHub):
            def open(self, branch, base, title, body):
                opened.append(body)
                return super().open(branch, base, title, body)

        fake = Recording(SITE)
        wanted = request_codec.from_flags([["/pricing", "main"]], None, False)
        steward.advance(str(self.work), steward.Request(title="feat(app): add x", body="## Scope\n\nx\n", preview_request=wanted), None,
                        make_bot=lambda repo: fake)
        self.assertEqual(fake.calls[:2], [("push", "feat-x", head), ("open", "feat-x", "main", "feat(app): add x")])
        self.assertEqual(request_codec.from_body(opened[0]), wanted)
        self.assertTrue(opened[0].startswith("## Scope\n\nx\n\n<!-- land:preview-request v1 "))

    def test_a_design_change_the_agent_judges_needs_no_review_opens_with_its_no_preview_request(self):
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        head = self.commit("design/button.css", "a {}\n", "feat(app): add x")
        opened = []

        class Recording(FakeGitHub):
            def open(self, branch, base, title, body):
                opened.append(body)
                return super().open(branch, base, title, body)

        fake = Recording(SITE)
        wanted = request_codec.from_flags([], "a refactor; no page changes", False)
        steward.advance(str(self.work), steward.Request(title="feat(app): add x", body="## Scope\n\nx\n", preview_request=wanted),
                        None, make_bot=lambda repo: fake)
        self.assertEqual(fake.calls[:2], [("push", "feat-x", head), ("open", "feat-x", "main", "feat(app): add x")])
        self.assertEqual(request_codec.from_body(opened[0]),
                         request_codec.PreviewRequest(request_codec.NoPreview("a refactor; no page changes")))

    def test_a_land_policy_older_than_this_land_is_named_until_setup_renews_it(self):
        self.git(self.work, "switch", "--quiet", "-c", "docs-x")
        self.commit("docs/guide.md", "x\n", "docs: guide")
        stale = steward.STALE_POLICY.format(repo="cychien/site")
        for text, noted in (("on: pull_request_target\n", True), (setup.render_workflow(), False)):
            self.git(self.work, "switch", "--quiet", "main")
            (self.work / ".github" / "workflows" / "land-policy.yml").write_text(text)
            self.git(self.work, "add", ".")
            self.git(self.work, "commit", "--quiet", "-m", "ci: land policy")
            self.git(self.work, "push", "--quiet", "origin", "main")
            self.git(self.work, "switch", "--quiet", "docs-x")
            with self.subTest(noted=noted):
                result = steward.advance(str(self.work), steward.Request(title="docs: guide", body="## Scope\n\nx\n"), None,
                                         make_bot=lambda repo: FakeGitHub(SITE))
                self.assertEqual(stale in result.did, noted)

    def test_new_flags_on_a_quiet_pull_request_rewrite_its_request(self):
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        self.commit("src/app.py", "x\n", "feat(app): add x")
        fake = FakeGitHub(SITE)
        none = request_codec.from_flags([], "a refactor", False)
        steward.advance(str(self.work), steward.Request(title="feat(app): add x", body="## Scope\n\nx\n", preview_request=none), None,
                        make_bot=lambda repo: fake)
        shots = request_codec.from_flags([["/pricing"]], None, False)
        steward.advance(str(self.work), steward.Request(pr=model.PRRef(SITE, 12), preview_request=shots), None, make_bot=lambda repo: fake)
        self.assertEqual([c for c in fake.calls if c[0] == "edit"], [("edit", 12)])
        self.assertEqual(request_codec.from_body(fake.body), shots)

    def test_the_edit_that_asks_for_review_never_merges_on_the_verdict_before_it(self):
        none = request_codec.with_request("## Scope\n\nx", request_codec.from_flags([], "a refactor", False))
        shots = request_codec.from_flags([["/a"]], None, False)
        s = snap(body=none, armed=False)
        p = steward._with_preview_request(None, s, model.Plan((model.Arm(H, True),)), shots)
        self.assertEqual(p.actions, (model.EditPR("feat(app): add x", request_codec.with_request(none, shots)), model.Arm(H, False)))
        asked = dataclasses.replace(s, body=request_codec.with_request("## Scope\n\nx", shots))
        self.assertEqual(steward._with_preview_request(None, asked, model.Plan((model.Arm(H, True),)), None).actions, (model.Arm(H, False),))
        approved = dataclasses.replace(asked, reviews=(model.Review("cychien", "APPROVED", H),))
        self.assertEqual(steward._with_preview_request(None, approved, model.Plan((model.Arm(H, True),)), None).actions, (model.Arm(H, True),))
        waived = dataclasses.replace(asked, labels=frozenset({"land:no-review"}))
        self.assertEqual(steward._with_preview_request(None, waived, model.Plan((model.Arm(H, True),)), None).actions, (model.Arm(H, True),))

    def test_the_owners_label_goes_on_before_the_description_that_names_it(self):
        shots = request_codec.with_request("## Scope\n\nx", request_codec.from_flags([["/a"]], None, False))
        waiver = model.Bypass("/no-preview", "t", REF, "preview")
        p = steward._with_preview_request(None, snap(body=shots, armed=False), model.Plan((model.ApplyWaiver("/no-preview", "preview"), model.Arm(H, True))),
                                          None, waiver)
        wanted = request_codec.PreviewRequest(request_codec.NoPreview("the owner waived the preview: /no-preview"))
        self.assertEqual(p.actions, (model.ApplyWaiver("/no-preview", "preview"),
                                     model.EditPR("feat(app): add x", request_codec.with_request(shots, wanted)), model.Arm(H, False)))

    def test_a_docs_only_change_needs_no_request(self):
        self.git(self.work, "switch", "--quiet", "-c", "docs-x")
        head = self.commit("docs/guide.md", "x\n", "docs: guide")
        fake = FakeGitHub(SITE)
        steward.advance(str(self.work), steward.Request(title="docs: guide", body="## Scope\n\nx\n"), None, make_bot=lambda repo: fake)
        self.assertEqual(fake.calls[:2], [("push", "docs-x", head), ("open", "docs-x", "main", "docs: guide")])

    def test_the_paths_a_publication_changes_hold_both_names_of_a_rename_and_deletions(self):
        self.git(self.work, "switch", "--quiet", "-c", "feat-y")
        (self.work / "docs").mkdir()
        (self.work / "docs" / "a.md").write_text("one\ntwo\nthree\n")
        self.git(self.work, "add", ".")
        self.git(self.work, "commit", "--quiet", "-m", "docs: a")
        self.git(self.work, "push", "--quiet", "origin", "feat-y:main")
        (self.work / "src").mkdir()
        self.git(self.work, "mv", "docs/a.md", "src/a.md")
        self.git(self.work, "rm", "--quiet", "README.md")
        self.git(self.work, "commit", "--quiet", "-m", "move")
        local = workspace.read_local(str(self.work))
        self.assertEqual(sorted(workspace.publication_paths(local, local.head, "main")), ["README.md", "docs/a.md", "src/a.md"])


class Saved(unittest.TestCase):
    """_with_preview_request on an open pull request."""

    def plan(self, actions, body, request=None, files=("src/app.py",), labels=frozenset(), waiver=None):
        s = snap(body=body, files=files, labels=labels)
        return steward._with_preview_request(None, s, model.Plan(tuple(actions)), request, waiver)

    def test_an_edit_keeps_the_saved_request_and_new_flags_replace_it(self):
        saved = request_codec.from_flags([["/a"]], None, False)
        body = request_codec.with_request("## Scope\n\nx", saved)
        kept = self.plan([model.EditPR("feat(app): add x", "## Scope\n\ny\n")], body)
        self.assertEqual(kept.actions, (model.EditPR("feat(app): add x", request_codec.with_request("## Scope\n\ny\n", saved)),))
        self.assertEqual(self.plan([model.EditPR("feat(app): add x", "## Scope\n\nx")], body).actions, ())
        new = request_codec.from_flags([], "no page changes", False)
        replaced = self.plan([model.Arm(H, True)], body, new)
        self.assertEqual(replaced.actions, (model.EditPR("feat(app): add x", request_codec.with_request(body, new)), model.Arm(H, True)))

    def test_the_agent_may_take_a_design_change_from_shots_to_no_preview(self):
        body = request_codec.with_request("## Scope\n\nx", request_codec.from_flags([["/a"]], None, False))
        new = request_codec.from_flags([], "a spacing tweak nobody needs to approve", False)
        arm = model.Arm(H, True)
        self.assertEqual(self.plan([arm], body, new, files=("design/a.css",)).actions,
                         (model.EditPR("feat(app): add x", request_codec.with_request(body, new)), arm))

    def test_the_owners_waiver_writes_its_no_preview_whatever_the_flags(self):
        body = request_codec.with_request("## Scope\n\nx", request_codec.from_flags([["/a"]], None, False))
        arm = model.Arm(H, True)
        for waives, reason in (("preview", "the owner waived the preview: /no-preview"),
                               ("review", "the owner waived their review: 這次不用給我 review")):
            waiver = model.Bypass(reason.split(": ", 1)[1], "t", None, waives)
            wanted = request_codec.PreviewRequest(request_codec.NoPreview(reason))
            with self.subTest(waives=waives):
                self.assertEqual(self.plan([arm], body, request_codec.from_flags([["/b"]], None, False), waiver=waiver).actions,
                                 (model.EditPR("feat(app): add x", request_codec.with_request(body, wanted)), arm))
        opening = model.OpenPR("feat-x", "feat(app): add x", "## Scope\n\nx")
        opened = steward._with_preview_request(None, None, model.Plan((opening,)), None, model.Bypass("/no-preview", "t", None, "preview"))
        self.assertEqual(request_codec.from_body(opened.actions[0].body),
                         request_codec.PreviewRequest(request_codec.NoPreview("the owner waived the preview: /no-preview")))

    def test_an_edit_of_a_code_pull_request_with_no_request_is_refused_and_a_docs_one_is_not(self):
        edit = model.EditPR("t", "## Scope\n\ny")
        self.assertEqual(self.plan([edit], "## Scope\n\nx"), model.Plan((), model.Describe((steward.NEEDS_PREVIEW_REQUEST,))))
        self.assertEqual(self.plan([edit], "## Scope\n\nx", files=("docs/a.md",)).actions, (edit,))

    def test_a_branch_update_carries_the_request_first_or_waits_for_one(self):
        update = model.UpdateBranch(H)
        self.assertEqual(self.plan([update], "## Scope\n\nx"), model.Plan((), model.Describe((steward.NEEDS_PREVIEW_REQUEST,))))
        wanted = request_codec.from_flags([["/a"]], None, False)
        self.assertEqual(self.plan([update], "## Scope\n\nx", wanted).actions,
                         (model.EditPR("feat(app): add x", request_codec.with_request("## Scope\n\nx", wanted)), update))
        self.assertEqual(self.plan([update], "## Scope\n\nx", files=("docs/a.md",)).actions, (update,))

    def test_a_request_too_long_for_its_block_is_refused_when_written(self):
        with self.assertRaisesRegex(ValueError, "longer than a description's block holds"):
            request_codec.from_flags([["/" + "a" * 801] for _ in range(8)], None, False)


if __name__ == "__main__":
    unittest.main()
