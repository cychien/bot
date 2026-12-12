"""land on Sprite previews (phase 3): the verdict's evidence from the land App's preview/boot and the public URL, the
switch from `.preview/app.json` version 2, the refresh on check_run, the reconciler that boots, photographs, comments,
and reports from the Sprite, the runtime client, and the safety facts of blast-radius-policy.md (S1-S13)."""
import contextlib
import dataclasses
import fcntl
import http.server
import importlib.util
import itertools
import json
import pathlib
import subprocess
import sys
import tempfile
import threading
import unittest

from test_land import CONFIGURED, H, HEAD, OLD, PAYLOAD, SITE_CONFIG, FakeApi, approved, runner_routes, snap
from test_land import facts as land_facts

from land_lib import github, model, policy, preview_request, preview_runtime, previews, setup, steward

FLY_FIXTURE = pathlib.Path(__file__).resolve().parent / "fixtures" / "land_policy_fly_previews.py"
APP_ID = 424242
SPRITE = policy.Rules(design=("design/**",), content=("docs/blog/**",), reviewers=("cychien",), previews="sprite")
URL = "https://site-pr-5--project-site--default--bot-979.sprites.app/pricing"
KEY = "0123456789abcdef"
V2 = json.dumps({"version": 2, "targets": [{"name": "web", "boot": {"serve": "npm start"}}]})
SHOTS = preview_request.with_request("## Scope\n\nx", preview_request.from_flags([["/pricing"]], None, False))
NO_SHOT = preview_request.with_request("## Scope\n\nx", preview_request.from_flags([], "a refactor", False))


def run(**changes):
    base = {"id": 50, "name": "preview/boot", "head_sha": HEAD, "app": {"id": APP_ID}, "status": "completed", "conclusion": "success",
            "external_id": f"land-boot/v1/ready/{KEY}", "details_url": URL, "output": {"title": "ready", "summary": "booted"}}
    return {**base, **changes}


def held(**changes):
    """An approved bot PR that changes a design path and asks for shots: the one that waits on its preview."""
    return land_facts(**{"files": ("design/theme.css",), "body": SHOTS, "approvals": approved(), **changes})


def fly_policy():
    spec = importlib.util.spec_from_file_location("land_policy_fly_previews", FLY_FIXTURE)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


class Switch(unittest.TestCase):
    def test_s1_the_default_branch_says_what_serves_previews(self):
        self.assertEqual([policy.preview_kind(V2, False), policy.preview_kind(V2, True), policy.preview_kind(None, True),
                          policy.preview_kind(None, False), policy.preview_kind('{"version": 1}', True),
                          policy.preview_kind("not json", False), policy.preview_kind("[2]", False), policy.preview_kind('{"version": 1}', False)],
                         ["sprite", "fly", "fly", None, "fly", "sprite", "sprite", None])

    def test_s8_a_pull_request_that_turns_previews_on_or_off_is_held_as_a_gate_change(self):
        api = FakeApi([(r"GET repos/o/r/contents/\.preview/app\.json\?ref=a{40}", (200, V2)),
                       (r"GET repos/o/r/contents/\.github/workflows/land-preview\.yml\?ref=a{40}", (404, ""))])
        self.assertEqual(policy.preview_switch(api, "o/r", (".preview/app.json",), HEAD, None), True)
        self.assertEqual(policy.preview_switch(api, "o/r", (".preview/app.json",), HEAD, "sprite"), False)
        self.assertEqual(policy.preview_switch(api, "o/r", ("src/app.py",), HEAD, None), False)
        switched = policy.verdict(land_facts(files=(".preview/app.json",), preview_switch=True), SPRITE)
        self.assertEqual((switched.ok, switched.reasons[-1]), (False, policy.PREVIEW_SWITCH_REASON))


class BootReport(unittest.TestCase):
    def test_the_external_id_names_the_outcome_and_the_ask(self):
        self.assertEqual(policy.parse_boot_id(policy.boot_id("waived", KEY)), ("waived", KEY))
        for bad in ("land-boot/v1/shipped/0123456789abcdef", "land-boot/v1/ready/xyz", None, "", "land-boot/v2/ready/0123456789abcdef"):
            self.assertIsNone(policy.parse_boot_id(bad), bad)

    def test_a_check_run_reads_as_its_report_state(self):
        self.assertEqual(policy.boot_report(run()), policy.BootReport("ready", KEY, "success", URL, "booted"))
        self.assertEqual(policy.boot_report(run(status="in_progress", conclusion=None)).state, "pending")
        self.assertEqual(policy.boot_report(run(external_id=f"land-boot/v1/failed/{KEY}")).state, "failure")
        self.assertEqual(policy.boot_report(run(conclusion="cancelled")).state, "failure")
        self.assertIsNone(policy.boot_report(run(external_id="ci-42")))

    def test_s3_only_the_land_apps_newest_run_on_this_head_counts(self):
        runs = [run(id=50), run(id=61, external_id=f"land-boot/v1/failed/{KEY}", conclusion="failure"),
                run(id=70, app={"id": 15368}), run(id=71, head_sha=OLD), run(id=72, name="preview/other"),
                run(id=73, external_id="not-a-report")]
        api = FakeApi([(rf"GET repos/o/r/commits/{HEAD}/check-runs\?check_name=preview%2Fboot&app_id={APP_ID}&filter=latest&per_page=100",
                        (200, {"check_runs": runs}))])
        self.assertEqual(policy.read_sprite_boot(api, "o/r", HEAD, APP_ID).outcome, "failed")
        api.routes[0] = (api.routes[0][0], (200, {"check_runs": runs[2:]}))
        self.assertIsNone(policy.read_sprite_boot(api, "o/r", HEAD, APP_ID))


class Evidence(unittest.TestCase):
    def evidence(self, report, fetched=(200, HEAD), number=5):
        asked = []
        return policy.sprite_evidence(report, "cychien/site", number, HEAD, lambda url: asked.append(url) or fetched), asked

    def test_s4_ready_only_when_the_link_is_this_pull_requests_preview_and_serves_the_head(self):
        ready = policy.boot_report(run())
        self.assertEqual(self.evidence(ready), (policy.PreviewReady(URL), [URL]))
        for status in (302, 404):
            self.assertEqual(self.evidence(ready, (status, HEAD))[0], policy.PreviewFailed(f"{URL} answers {status}, not the page itself"))
        self.assertEqual(self.evidence(ready, (200, OLD))[0], policy.PreviewFailed(f"{URL} serves {OLD[:12]}, not {HEAD[:12]}"))
        for fetched in ((503, HEAD), (None, None), (200, None)):
            self.assertEqual(self.evidence(ready, fetched)[0],
                             policy.PreviewFailed(f"{URL} did not answer with its revision within 90 s"), fetched)

    def test_s4_a_link_that_is_not_this_pull_requests_sprite_preview_is_never_fetched(self):
        for url in ("https://site-pr-6--project-site--default--bot-979.sprites.app/",
                    "https://site-pr-55--project-site--default--bot-979.sprites.app/",
                    "https://site-pr-5--project-site--default--bot-979.sprites.app.evil.example/",
                    "https://evil.example/?h=site-pr-5--project-site--default--bot-979.sprites.app",
                    "https://site-pr-5--project-site--default--bot-979.sprites.app@evil.example/",
                    "https://site-pr-5--project-site--default--bot-979.sprites.app:8443/",
                    "http://site-pr-5--project-site--default--bot-979.sprites.app/",
                    "https://blog-pr-5--project-site--default--bot-979.sprites.app/",
                    "https://sit-pr-5--project-site--default--bot-979.sprites.app/", ""):
            evidence, asked = self.evidence(policy.boot_report(run(details_url=url)))
            self.assertEqual((type(evidence), asked), (policy.PreviewFailed, []), url)
        self.assertTrue(policy.is_sprite_preview("https://site-pr-5-admin--project-site--default--bot-979.sprites.app/x?y=1", "cychien/Site", 5))
        long = "cychien/a-very-long-repository-name-for-the-host-label"
        self.assertTrue(policy.is_sprite_preview("https://a-very-long-repo-pr-7--project-x--default--bot-979.sprites.app/", long, 7))
        self.assertFalse(policy.is_sprite_preview("https://a-pr-7--project-x--default--bot-979.sprites.app/", "cychien/ab", 7))

    def test_a_report_that_is_not_ready_maps_without_a_fetch(self):
        cases = {"failed": policy.PreviewFailed("health: no answer"), "no-sprite": policy.PreviewUnavailable("no-sprite"),
                 "waived": policy.PreviewMissing(), "not-requested": policy.PreviewMissing(), "docs": policy.PreviewMissing()}
        for outcome, want in cases.items():
            report = policy.BootReport(outcome, KEY, "failure" if outcome == "failed" else "success", "", "health: no answer")
            self.assertEqual(self.evidence(report), (want, []), outcome)
        self.assertEqual(self.evidence(None), (policy.PreviewMissing(), []))
        self.assertEqual(self.evidence(policy.BootReport("ready", KEY, "pending", URL)), (policy.PreviewMissing(), []))

    def test_s5_no_sprite_never_releases_a_held_approved_pull_request(self):
        judged = policy.verdict(held(preview=policy.PreviewUnavailable("no-sprite"), boot=policy.Boot("success")), SPRITE)
        self.assertEqual(judged.ok, False)
        self.assertIn("was not published from a Sprite", judged.reasons[0])
        self.assertEqual(policy.verdict(held(preview=policy.PreviewReady(URL), boot=policy.Boot("success", URL)), SPRITE).ok, True)

    def test_s6_the_owners_own_pull_request_needs_no_boot_on_sprite_previews(self):
        owners = land_facts(author="cychien", head_pushed_by="cychien", files=(".github/workflows/land-policy.yml",), boot=None)
        self.assertEqual(policy.verdict(owners, SPRITE).ok, True)
        self.assertEqual(policy.boot_required(owners, SPRITE), False)
        self.assertEqual(policy.boot_required(held(), SPRITE), True)
        self.assertEqual(policy.boot_required(held(body=NO_SHOT), SPRITE), False)
        self.assertEqual(policy.boot_required(held(labels=frozenset({policy.LABEL_NO_PREVIEW})), SPRITE), False)
        waits = policy.verdict(held(boot=policy.Boot("pending"), preview=policy.PreviewReady(URL)), SPRITE)
        self.assertEqual(waits.reasons, (f"waits for preview/boot on {HEAD[:12]}; land-refresh reruns this verdict when preview/boot completes",))


class Fetch(unittest.TestCase):
    """fetch_revision against a real HTTP server: no redirect followed, exactly one header, a 503 asked again."""

    def serve(self, answers):
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                status, headers = answers.pop(0) if len(answers) > 1 else answers[0]
                self.send_response(status)
                for name, value in headers:
                    self.send_header(name, value)
                self.end_headers()

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_port}/"

    def fetch(self, url, budget=9):
        clock = itertools.count(0, 1)
        sleeps = []
        return policy.fetch_revision(url, budget, sleep=sleeps.append, clock=lambda: next(clock)), sleeps

    def test_the_header_of_the_first_answer_counts_and_a_redirect_is_not_followed(self):
        url = self.serve([(302, [("Location", "https://evil.example/"), ("X-Preview-Revision", HEAD)])])
        self.assertEqual(self.fetch(url), ((302, HEAD), []))

    def test_two_revision_headers_read_as_none(self):
        url = self.serve([(200, [("X-Preview-Revision", "forged"), ("X-Preview-Revision", HEAD)])])
        self.assertEqual(self.fetch(url)[0], (200, None))

    def test_a_waking_preview_is_asked_again_until_it_answers_or_the_budget_is_spent(self):
        url = self.serve([(503, [("X-Preview-Revision", HEAD)]), (503, []), (200, [("X-Preview-Revision", HEAD)])])
        self.assertEqual(self.fetch(url), ((200, HEAD), [3, 3]))
        down = self.serve([(503, [("X-Preview-Revision", HEAD)])])
        status, sleeps = self.fetch(down, budget=4)
        self.assertEqual((status[0], len(sleeps) <= 2), (503, True))

    def test_nothing_listening_is_no_answer(self):
        self.assertEqual(self.fetch("http://127.0.0.1:9/", budget=1)[0], (None, None))


R_URL = "https://r-pr-5--project-site--default--bot-979.sprites.app/pricing"


def r_run(body=SHOTS, **changes):
    return run(details_url=R_URL, external_id=policy.boot_id("ready", policy.request_key(body, frozenset())), **changes)


class ReadFacts(unittest.TestCase):
    def api(self, reviews=(), runs=None, body=SHOTS):
        routes = runner_routes(reviews=reviews)
        pr = dict(routes[2][1][1])
        routes[2] = (routes[2][0], (200, {**pr, "body": body, "number": 5}))
        return FakeApi([
            (r"GET repos/o/r/contents/\.github/land\.json\?ref=main",
             (200, json.dumps({"version": 1, "mode": "gated", "design": ["design/**"], "checks": ["test"], "reviewers": ["cychien"]}))),
            (r"GET repos/o/r/contents/\.preview/app\.json\?ref=main", (200, V2)),
            (r"GET repos/o/r/contents/\.github/workflows/land-preview\.yml\?ref=main", (404, "")),
            (rf"GET repos/o/r/commits/{HEAD}/check-runs\?.*", (200, {"check_runs": [r_run()] if runs is None else runs})),
            *routes,
        ])

    def test_an_approval_waiting_on_the_preview_reads_the_check_and_fetches_the_url(self):
        review = {"id": 1, "user": {"login": "cychien"}, "state": "APPROVED", "commit_id": HEAD, "submitted_at": "2026-12-08T00:00:00Z"}
        fetched = []
        original = policy.fetch_revision
        policy.fetch_revision = lambda url, *a, **k: fetched.append(url) or (200, HEAD)
        try:
            found_facts, rules = policy.read_facts(self.api([review]), "o/r", 5, PAYLOAD, APP_ID)
        finally:
            policy.fetch_revision = original
        self.assertEqual((rules.previews, found_facts.boot, found_facts.preview, fetched),
                         ("sprite", policy.Boot("success", R_URL), policy.PreviewReady(R_URL), [R_URL]))
        self.assertEqual(policy.verdict(found_facts, rules).ok, True)

    def test_no_approval_fetches_nothing_and_a_copy_without_the_app_id_trusts_no_report(self):
        found_facts, _ = policy.read_facts(self.api(), "o/r", 5, PAYLOAD, APP_ID)
        self.assertEqual((found_facts.boot, found_facts.preview), (policy.Boot("success", R_URL), policy.PreviewMissing()))
        unnamed, rules = policy.read_facts(self.api(), "o/r", 5, PAYLOAD, None)
        self.assertEqual(unnamed.boot, policy.Boot("pending"))
        self.assertEqual(policy.verdict(dataclasses.replace(unnamed, approvals=approved()), rules).ok, False)


    def test_s3_a_report_that_answered_an_earlier_ask_on_this_head_is_pending(self):
        review = {"id": 1, "user": {"login": "cychien"}, "state": "APPROVED", "commit_id": HEAD, "submitted_at": "2026-12-08T00:00:00Z"}
        earlier = preview_request.with_request("## Scope\n\nx", preview_request.from_flags([["/about"]], None, False))
        found_facts, rules = policy.read_facts(self.api([review], runs=[r_run(body=earlier)]), "o/r", 5, PAYLOAD, APP_ID)
        self.assertEqual((found_facts.boot, found_facts.preview), (policy.Boot("pending"), policy.PreviewMissing()))
        self.assertEqual(policy.verdict(found_facts, rules).ok, False)


class Refresh(unittest.TestCase):
    def payload(self, **changes):
        check = {"name": "preview/boot", "app": {"id": APP_ID}, "status": "completed", "head_sha": HEAD, **changes}
        return {"action": "completed", "check_run": check, "repository": {"id": 1}}

    def api(self, pulls):
        return FakeApi([
            (rf"GET repos/o/r/commits/{HEAD}/pulls", (200, pulls)),
            (rf"GET repos/o/r/actions/workflows/land-policy\.yml/runs\?event=pull_request_target&head_sha={HEAD}&per_page=100",
             (200, {"workflow_runs": [{"id": 31, "display_title": f"land/pull_request_target/opened/5/77/{HEAD}", "status": "completed"}]})),
            (r"GET repos/o/r/actions/runs/31", (200, {"status": "completed"})),
            (r"POST repos/o/r/actions/runs/31/rerun", (201, "")),
        ])

    def test_s9_a_completed_land_app_report_reruns_its_open_pull_requests_verdict(self):
        pr = {"number": 5, "state": "open", "head": {"sha": HEAD, "repo": {"id": 77, "full_name": "o/r"}}}
        api = self.api([pr, {**pr, "number": 6, "state": "closed"}, {**pr, "number": 7, "head": {"sha": HEAD, "repo": {"id": 78, "full_name": "fork/r"}}}])
        self.assertEqual(policy.refresh_after_boot(api, "o/r", self.payload(), APP_ID, sleep=lambda s: None), 1)
        self.assertIn("POST repos/o/r/actions/runs/31/rerun", api.calls)

    def test_s9_another_name_app_status_or_a_policy_without_the_app_reruns_nothing(self):
        for payload, app_id in ((self.payload(name="test"), APP_ID), (self.payload(app={"id": 15368}), APP_ID),
                                (self.payload(status="in_progress"), APP_ID), (self.payload(), None),
                                ({"action": "completed", "repository": {"id": 1}}, APP_ID)):
            api = self.api([])
            self.assertEqual(policy.refresh_after_boot(api, "o/r", payload, app_id), 0)
            self.assertEqual(api.calls, [])

    def test_s9_main_takes_a_check_run_event_without_a_pull_request_in_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            event = pathlib.Path(tmp) / "event.json"
            event.write_text(json.dumps(self.payload(name="test")))
            environ = {"GITHUB_EVENT_PATH": str(event), "GITHUB_EVENT_NAME": "check_run", "GITHUB_REPOSITORY": "o/r", "GH_TOKEN": "x",
                       policy.LAND_APP_ENV: str(APP_ID)}
            self.assertEqual(policy.main(environ, self.api([])), 0)
        self.assertEqual((policy.land_app({policy.LAND_APP_ENV: "424242"}), policy.land_app({policy.LAND_APP_ENV: "0"}),
                          policy.land_app({})), (APP_ID, None, None))


class Differential(unittest.TestCase):
    """S2: on Fly previews, and with none, the new policy answers exactly as the policy every gated repository runs."""

    def test_s2_every_verdict_matches_the_fly_era_policy(self):
        old = fly_policy()
        bodies = ("## Scope\n\nx", SHOTS, NO_SHOT, "## Scope\n\nx\n\n## Verification\n\n- [ ] failed: y")
        evidences = ((policy.PreviewMissing(), old.PreviewMissing()), (policy.PreviewReady("https://p.fly.dev/"), old.PreviewReady("https://p.fly.dev/")),
                     (policy.PreviewFailed("boot"), old.PreviewFailed("boot")), (policy.PreviewUnavailable("fork"), old.PreviewUnavailable("fork")),
                     (policy.PreviewUnavailable("missing-secret"), old.PreviewUnavailable("missing-secret")))
        boots = ((None, None), (policy.Boot("success"), old.Boot("success")), (policy.Boot("failure", "u"), old.Boot("failure", "u")),
                 (policy.Boot("pending"), old.Boot("pending")))
        compared = 0
        for previews_on, files, labels, body, approver, (new_ev, old_ev), (new_boot, old_boot), author in itertools.product(
                (True, False), (("src/a.py",), ("design/a.css",), ("docs/blog/x.md",), (".github/land.json",), ("README.md",)),
                (frozenset(), frozenset({policy.LABEL_NO_PREVIEW}), frozenset({policy.LABEL_NO_REVIEW})), bodies, (None, "cychien"),
                evidences, boots, ("cychien-land[bot]", "cychien")):
            fields = dict(head=HEAD, author=author, head_pushed_by=author, files=files, labels=labels, body=body, change_id="cid-1",
                          changes_requested_by=frozenset(), head_config_readable=True, owner="cychien")
            new_facts = policy.Facts(**fields, approvals=approved() if approver else (), preview=new_ev, boot=new_boot)
            old_facts = old.Facts(**fields, approvals=(old.Approval("cychien", HEAD, frozenset({"cid-1"})),) if approver else (),
                                  preview=old_ev, boot=old_boot)
            new_rules = policy.Rules(design=("design/**",), content=("docs/blog/**",), reviewers=("cychien",), previews="fly" if previews_on else None)
            old_rules = old.Rules(design=("design/**",), content=("docs/blog/**",), reviewers=("cychien",), previews=previews_on)
            mine, theirs = policy.verdict(new_facts, new_rules), old.verdict(old_facts, old_rules)
            self.assertEqual((mine.ok, mine.reasons, mine.wants_review), (theirs.ok, theirs.reasons, theirs.wants_review),
                             (previews_on, files, labels, body, approver, new_ev, new_boot, author))
            compared += 1
        self.assertEqual(compared, 2 * 5 * 3 * 4 * 2 * 5 * 4 * 2)

    def test_s7_setups_config_is_valid_under_every_shipped_policy(self):
        text = json.loads(setup.desired(CONFIGURED, APP_ID).files[-1][1])
        self.assertEqual(fly_policy().config_problems(text), ())
        self.assertEqual(policy.config_problems(text), ())


class Workflows(unittest.TestCase):
    def test_s10_the_land_apps_id_is_rendered_into_both_workflows_and_read_back_offline(self):
        for path in model.WORKFLOW_PATHS:
            text = setup.render_workflow(path, APP_ID)
            self.assertIn(f'LAND_APP_ID: "{APP_ID}"', text)
            self.assertNotIn(setup.APP_MARKER, text)
            self.assertEqual(setup.land_app_of(text), APP_ID)
            self.assertIsNone(setup.land_app_of(setup.render_workflow(path)))
        refresh = setup.render_workflow(model.REFRESH_PATH, APP_ID)
        self.assertIn(f"github.event.check_run.app.id == {APP_ID}", refresh)
        self.assertIn("github.event.check_run.head_sha", refresh)
        self.assertIn("check_run", setup.EVENT_POLICY["rules"][0]["parameters"]["allowed_events"])

    def test_setup_learns_the_app_id_from_the_bots_slug_with_the_users_gh(self):
        class Gh:
            def call(self, method, path, *args):
                return (200, {"id": APP_ID}) if path == "apps/cychien-land" else (404, {})
        self.assertEqual(setup._with_app_id(Gh(), setup.AppStatus(True, "cychien-land[bot]")).app_id, APP_ID)
        self.assertIsNone(setup._with_app_id(Gh(), setup.AppStatus(None, "the gateway is down")).app_id)

    def test_s13_the_ruleset_never_requires_preview_boot(self):
        ruleset = setup.ruleset(dataclasses.replace(CONFIGURED, checks=("test",), previews="sprite"))
        contexts = [c["context"] for rule in ruleset["rules"] if rule["type"] == "required_status_checks"
                    for c in rule["parameters"]["required_status_checks"]]
        self.assertEqual(contexts, ["test", "land/policy"])
        self.assertNotIn("preview/boot", json.dumps(setup.desired(with_boot(CONFIGURED), APP_ID).ruleset))


def with_boot(config):
    return dataclasses.replace(config, checks=(*config.checks, "preview/boot"))


SPRITE_CONFIG = dataclasses.replace(SITE_CONFIG, previews="sprite")


def boot_check(outcome=None, key=None, state=model.CheckState.PASSED, missing=False):
    return model.Check("preview/boot", state, URL if outcome == "ready" else None, None, missing=missing,
                       external_id=policy.boot_id(outcome, key) if outcome else None)


class Owed(unittest.TestCase):
    def test_the_head_owes_what_its_description_and_labels_ask_until_a_report_answers_that_ask(self):
        shots = snap(body=SHOTS)
        key = policy.request_key(SHOTS, frozenset())
        owed = previews.owed(shots, SPRITE_CONFIG)
        self.assertEqual((owed.head, owed.key, owed.skip, owed.request), (shots.head, key, None, preview_request.from_body(SHOTS)))
        answered = dataclasses.replace(shots, checks=(*shots.checks, boot_check("failed", key, model.CheckState.FAILED)))
        self.assertIsNone(previews.owed(answered, SPRITE_CONFIG))
        self.assertEqual(previews.owed(dataclasses.replace(answered, labels=frozenset({model.LABEL_NO_PREVIEW})), SPRITE_CONFIG).skip,
                         ("waived", previews.WAIVED))

    def test_a_head_that_asks_no_shots_is_reported_without_a_boot(self):
        self.assertEqual(previews.owed(snap(), SPRITE_CONFIG).skip, ("not-requested", previews.NO_REQUEST))
        self.assertEqual(previews.owed(snap(files=("docs/x.md",)), SPRITE_CONFIG).skip, ("docs", previews.DOCS_ONLY))
        self.assertEqual(previews.owed(snap(body=NO_SHOT), SPRITE_CONFIG).skip, ("not-requested", "a refactor"))
        self.assertIsNone(previews.owed(snap(body="<!-- land:preview-request v1 broken -->"), SPRITE_CONFIG))
        self.assertIsNone(previews.owed(snap(body=SHOTS), SITE_CONFIG))
        self.assertIsNone(previews.owed(snap(body=SHOTS, state=model.PRState.MERGED), SPRITE_CONFIG))

    def test_the_key_moves_with_the_request_and_the_owners_labels_only(self):
        base = policy.request_key(SHOTS, frozenset())
        self.assertEqual(policy.request_key(SHOTS + "\n\nmore words", frozenset({"bug"})), base)
        self.assertNotEqual(policy.request_key(NO_SHOT, frozenset()), base)
        self.assertNotEqual(policy.request_key(SHOTS, frozenset({model.LABEL_NO_REVIEW})), base)
        self.assertRegex(base, r"^[0-9a-f]{16}$")

    def test_a_missing_boot_on_sprite_previews_is_lands_own_debt_never_a_fix_round(self):
        missing = snap(checks=(*snap().checks, boot_check(state=model.CheckState.FAILED, missing=True)))
        self.assertEqual(steward.classify(missing, SPRITE_CONFIG).cls, model.PRClass.PENDING)
        self.assertEqual(steward.classify(missing, dataclasses.replace(SITE_CONFIG, previews="fly")).cls, model.PRClass.CI_RED)

    def test_a_red_report_that_answered_an_earlier_ask_waits_for_the_new_one_instead_of_a_fix_round(self):
        earlier = policy.request_key(NO_SHOT, frozenset())
        red = boot_check("failed", earlier, model.CheckState.FAILED)
        stale = snap(body=SHOTS, checks=(*snap().checks, red))
        self.assertEqual(steward.classify(stale, SPRITE_CONFIG).cls, model.PRClass.PENDING)
        self.assertIsNotNone(previews.owed(stale, SPRITE_CONFIG))
        current = snap(body=NO_SHOT, checks=(*snap().checks, red))
        self.assertEqual(steward.classify(current, SPRITE_CONFIG).cls, model.PRClass.CI_RED)

    def test_the_duty_joins_a_pass_that_publishes_nothing_and_replaces_its_wait(self):
        shots = snap(body=SHOTS)
        waiting = model.Plan((), model.Wait("sentinel", "baseline", "pending", False))
        planned = steward._with_preview_duty(waiting, shots, SPRITE_CONFIG)
        self.assertEqual((len(planned.actions), type(planned.actions[0]), planned.instruction), (1, model.Preview, None))
        pushing = model.Plan((model.Push("feat-x", H2),), model.Wait("sentinel", "baseline", "pending", False))
        self.assertIs(steward._with_preview_duty(pushing, shots, SPRITE_CONFIG), pushing)
        self.assertIs(steward._with_preview_duty(waiting, shots, SITE_CONFIG), waiting)


H2 = "9" * 40


class FakeBot:
    def __init__(self, stale=False, head=None):
        self.calls, self.stale, self._head = [], stale, head

    def head(self, number):
        return self._head or H

    def report_boot(self, number, head, outcome, key, url, summary):
        if self.stale:
            raise github.StaleHead("moved")
        self.calls.append(("report", outcome, url, summary))

    def preview_comment(self, number, body):
        self.calls.append(("comment", body.split("\n")[3]))

    def store_images(self, number, head, files):
        self.calls.append(("images", sorted(files)))
        return "c" * 40

    def open_pulls(self):
        return frozenset({5})

    def close_preview_comment(self, number):
        self.calls.append(("closed", number))


class FakeRuntime:
    def __init__(self, up, shoot=None, sweep=()):
        self._up, self._shoot, self._sweep, self.calls = up, shoot, sweep, []

    def hold(self, root, n):
        self.calls.append(("hold", n))
        return contextlib.nullcontext()

    def up(self, root, n, head):
        self.calls.append(("up", n, head))
        return self._up

    def shoot(self, root, n, head, request):
        self.calls.append(("shoot", n, head))
        return self._shoot

    def sweep(self, root, keep):
        self.calls.append(("sweep", root, sorted(keep)))
        return self._sweep


class Fulfil(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.png = self.tmp / "shot-1.png"
        self.png.write_bytes(b"\x89PNG\r\n\x1a\npixels")
        self.local = type("Local", (), {"root": "/home/sprite/site", "repo": model.Repo("cychien", "site")})()
        self.booted = preview_runtime.Booted(H, (preview_runtime.Target("web", "site-pr-12", URL),), 41200)

    def action(self, body=SHOTS):
        return previews.owed(snap(body=body), SPRITE_CONFIG)

    def test_boot_link_photographs_images_then_the_report_last(self):
        shots = preview_runtime.Photographed(H, URL, (preview_runtime.Shot("/pricing", "/pricing", self.png),), ())
        bot, runtime = FakeBot(), FakeRuntime(self.booted, shots)
        line = previews.fulfil(self.action(), bot, self.local, snap(body=SHOTS), runtime)
        self.assertEqual(bot.calls, [
            ("comment", f"**[Open the preview]({URL})** - built from `{H[:12]}` {github.PREVIEW_LINK_MARK}"),
            ("images", ["shot-1.png"]),
            ("comment", f"**[Open the preview]({URL})** - built from `{H[:12]}` {github.PREVIEW_LINK_MARK}"),
            ("report", "ready", URL, "booted and photographed"),
        ])
        self.assertEqual(line, f"booted {H[:12]} at {URL} and photographed it (1 image(s))")

    def test_no_sprite_a_failed_boot_a_browser_failure_and_a_moved_head(self):
        bot = FakeBot()
        previews.fulfil(self.action(), bot, self.local, snap(body=SHOTS), FakeRuntime(preview_runtime.Unavailable("no skit here")))
        self.assertEqual(bot.calls[-1], ("report", "no-sprite", None, "no skit here"))
        bot = FakeBot()
        failed = preview_runtime.Failed("install", "web", "npm ci exited 1", ("npm ERR! code E404",))
        line = previews.fulfil(self.action(), bot, self.local, snap(body=SHOTS), FakeRuntime(failed))
        self.assertEqual((bot.calls[-1], line.split("\n")[-1]), (("report", "failed", None, "install: npm ci exited 1"), "npm ERR! code E404"))
        bot = FakeBot()
        broken = preview_runtime.Photographed(H, URL, (), (), ("/pricing: the page threw x",))
        previews.fulfil(self.action(), bot, self.local, snap(body=SHOTS), FakeRuntime(self.booted, broken))
        self.assertEqual(bot.calls[-1], ("report", "failed", URL, "browser: 1 page(s) failed"))
        self.assertEqual(previews.fulfil(self.action(), FakeBot(stale=True), self.local, snap(body=SHOTS), FakeRuntime(self.booted, broken)),
                         "the head moved while its preview booted; the new head gets its own")

    def test_a_skip_comments_and_reports_without_booting(self):
        bot, runtime = FakeBot(), FakeRuntime(self.booted)
        previews.fulfil(self.action("## Scope\n\nx"), bot, self.local, snap(), runtime)
        self.assertEqual((bot.calls, runtime.calls), ([("comment", f"No preview: {previews.NO_REQUEST}"),
                                                       ("report", "not-requested", None, previews.NO_REQUEST)], [("hold", 12)]))

    def test_a_head_that_moved_before_the_lock_was_free_boots_and_says_nothing(self):
        bot, runtime = FakeBot(head=H2), FakeRuntime(self.booted)
        line = previews.fulfil(self.action(), bot, self.local, snap(body=SHOTS), runtime)
        self.assertEqual((line, bot.calls, runtime.calls),
                         ("the head moved while its preview booted; the new head gets its own", [], [("hold", 12)]))

    def test_the_sweep_keeps_open_pull_requests_and_closes_the_comments_of_the_rest(self):
        bot, runtime = FakeBot(), FakeRuntime(None, sweep=(7, 9))
        said = []
        self.assertEqual(previews.sweep({"cychien/site": "/home/sprite/site"}, lambda repo: bot, runtime, said.append), 2)
        self.assertEqual((runtime.calls, bot.calls), ([("sweep", "/home/sprite/site", [5])], [("closed", 7), ("closed", 9)]))
        self.assertEqual(previews.sweep({"cychien/site": "/s"}, lambda repo: bot, FakeRuntime(None, sweep=preview_runtime.Unavailable("x"))), 0)


class Runtime(unittest.TestCase):
    def runtime(self, code=0, stdout="", which="/usr/bin/skit", timeout=False):
        calls = []

        def run(argv, **kw):
            calls.append((argv, kw.get("input")))
            if timeout:
                raise subprocess.TimeoutExpired(argv, 1)
            return subprocess.CompletedProcess(argv, code, stdout, None)
        return preview_runtime.Runtime(run=run, which=lambda name: which), calls

    def test_up_shoot_and_sweep_read_the_one_json_line(self):
        up = {"head": HEAD, "url": URL, "ready_ms": 900, "targets": [{"name": "web", "service": "site-pr-5", "url": URL, "waiting": ["K"], "public": True}]}
        rt, calls = self.runtime(stdout="noise\n" + json.dumps(up) + "\n")
        self.assertEqual(rt.up("/s", 5, HEAD), preview_runtime.Booted(HEAD, (preview_runtime.Target("web", "site-pr-5", URL, ("K",)),), 900))
        self.assertEqual(calls[0][0], ["skit", "preview", "up", "/s", "5", "--head", HEAD])
        shot = {"head": HEAD, "landing_url": URL, "named": [{"name": "/p", "path": "/p", "file": "/x/shot-1.png"}], "smoke": [], "failures": ["a"]}
        rt, calls = self.runtime(stdout=json.dumps(shot))
        request = preview_request.from_flags([["/p", "#hero"]], None, True)
        self.assertEqual(rt.shoot("/s", 5, HEAD, request).named[0].file, pathlib.Path("/x/shot-1.png"))
        self.assertEqual(json.loads(calls[0][1]), {"session": "signed-out", "shots": [{"target": None, "path": "/p", "selector": "#hero"}]})
        rt, calls = self.runtime(stdout=json.dumps({"down": [{"service": "site-pr-7", "pr": 7}, {"service": "site-pr-7-admin", "pr": 7}]}))
        self.assertEqual((rt.sweep("/s", frozenset({5, 3})), calls[0][0][-1]), ((7,), "3,5"))

    def test_a_failed_preview_an_absent_runtime_and_a_broken_one(self):
        rt, _ = self.runtime(code=1, stdout=json.dumps({"failed": {"stage": "health", "target": "web", "summary": "no answer", "log": ["l"]}}))
        self.assertEqual(rt.up("/s", 5, HEAD), preview_runtime.Failed("health", "web", "no answer", ("l",)))
        self.assertEqual(self.runtime(code=3, stdout='{"unavailable": "not a Sprite"}')[0].up("/s", 5, HEAD), preview_runtime.Unavailable("not a Sprite"))
        self.assertIsInstance(self.runtime(which=None)[0].up("/s", 5, HEAD), preview_runtime.Unavailable)
        for broken in (self.runtime(code=2, stdout="{}")[0], self.runtime(stdout="not json")[0], self.runtime(timeout=True)[0],
                       self.runtime(stdout=json.dumps({"head": OLD, "url": URL, "ready_ms": 1, "targets": [{"name": "w", "service": "s", "url": URL}]}))[0]):
            with self.assertRaises(preview_runtime.RuntimeBroken):
                broken.up("/s", 5, HEAD)


class Hold(unittest.TestCase):
    def test_one_pull_requests_preview_work_runs_at_a_time_and_others_do_not_wait(self):
        locks = pathlib.Path(tempfile.mkdtemp()) / "locks"
        rt = preview_runtime.Runtime(locks=locks)
        with rt.hold("/home/sprite/site", 5):
            held = next(locks.iterdir())
            with open(held, "a") as other:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with rt.hold("/home/sprite/site", 6), rt.hold("/home/sprite/blog", 5):
                self.assertEqual(len(list(locks.iterdir())), 3)
        with open(held, "a") as other:
            fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.assertEqual(locks.stat().st_mode & 0o777, 0o700)


class WireFixture(unittest.TestCase):
    def test_the_runtime_and_land_read_the_same_answers(self):
        fixture = json.loads((pathlib.Path(__file__).resolve().parents[1] / "services" / "box" / "test" / "wire-fixture.json").read_text())
        rt = preview_runtime.Runtime(run=lambda argv, **kw: subprocess.CompletedProcess(argv, 0, json.dumps(fixture[argv[2]]), None),
                                     which=lambda name: "/usr/bin/skit")
        self.assertEqual(rt.up("/s", 7, fixture["up"]["head"]).targets[0].service, "site-pr-7")
        self.assertEqual(rt.shoot("/s", 7, fixture["up"]["head"], preview_request.from_flags([["/"]], None, False)).smoke[0].name, "web /")
        self.assertEqual(rt.sweep("/s", frozenset()), (7,))


if __name__ == "__main__":
    unittest.main()
