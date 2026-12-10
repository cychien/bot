"""make-preview: vendor and status over a local origin, and the vendored control scripts over fake GitHub and Fly: what a
push deploys or skips, the Deployment and the comment it writes, the screenshots it stores, health, build and release,
and the destroy on close."""
import argparse
import dataclasses
import fcntl
import http.server
import io
import json
import os
import pathlib
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
import unittest.mock
import urllib.error
import zipfile
from pathlib import Path, PurePosixPath

ROOT = pathlib.Path(__file__).resolve().parents[1]
SKILL = ROOT / "skills" / "eng" / "make-preview"
sys.path.insert(0, str(SKILL / "scripts"))

import install  # noqa: E402

install.GATEWAY_CONFIG = pathlib.Path(tempfile.mkdtemp(prefix="make-preview-no-gateway-")) / "config.json"
from land_lib import policy, setup  # noqa: E402

VENDORED = pathlib.Path(tempfile.mkdtemp(prefix="make-preview-control-"))
for rel, data in install.generated().items():
    if rel.startswith(install.CONTROL + "/"):
        (VENDORED / rel.rsplit("/", 1)[1]).write_bytes(data)
sys.path.insert(0, str(VENDORED))

import ci  # noqa: E402
import cleanup  # noqa: E402
import contracts  # noqa: E402
import conventions  # noqa: E402
import deploy  # noqa: E402
import health  # noqa: E402
import post  # noqa: E402
import preview_request  # noqa: E402
import shoot  # noqa: E402
from fly import Done, untrusted  # noqa: E402
from github_api import GitHub  # noqa: E402

HEAD = "a" * 40
OTHER = "b" * 40
RUN = contracts.Run(77, 1, "https://github.com/cychien/site/actions/runs/77")
LIMITS = contracts.Limits(3, 2048, 8)
REPO = contracts.Repository(id=10, slug="cychien/site", default_sha="c" * 40, name="site", fly_org="previews", region="nrt",
                            limits=LIMITS, runtime_test_keys=frozenset({"STRIPE_KEY"}), browser_test_origins=frozenset())
PULL = contracts.Pull(5, HEAD, 10, "synchronize")
SURFACE = contracts.ReviewSurface("/", (), None, None)
SHOTS = preview_request.PreviewRequest(preview_request.Shots(preview_request.Shot("/pricing", "#plans")))
PLAN = contracts.Plan(PULL, SHOTS, frozenset())
REVISION = f"{HEAD}/77-1"
RELEASED = contracts.Released(REVISION, (contracts.Live("site", "https://site-pr-5.fly.dev", REVISION, SURFACE),))
PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 32
VARIABLES_TF = 'variable "clickhouse_version" {\n  type    = string\n  default = "25.8.4.13"\n}\n'
APP_TARGET = {
    "boot": {"prepare": "scripts/preview/prepare.sh", "seed": "scripts/preview/seed.sh", "serve": "scripts/preview/serve.sh"},
    "pins": [{"arg": "CLICKHOUSE_VERSION", "file": "infra/variables.tf",
              "pattern": 'variable "clickhouse_version" \\{[^}]*?default\\s*=\\s*"([^"]+)"'}],
    "health_path": "/__preview/health", "sign_in_path": "/__preview/sign-in",
    "scenarios": [{"name": "archived-site", "path": "/settings/archived"}],
    "environment": {"BETTER_AUTH_SECRET": {"value": "seed-only"}, "MAIL_FROM": {"off": True}, "STRIPE": {"test_key": "STRIPE_KEY"}},
}
APP_SURFACE = contracts.ReviewSurface("/__preview/health", (contracts.Scenario("archived-site", "/settings/archived"),), None,
                                      "/__preview/sign-in")


class FakeSend:
    """GitHub's REST API as a table of (method, path prefix) to (status, JSON), recording every call."""

    def __init__(self, routes):
        self.routes, self.calls = routes, []

    def __call__(self, method, url, body, accept):
        path = url.split("/repos/cychien/site/", 1)[-1]
        self.calls.append((method, path, json.loads(body) if body else None))
        for (m, prefix), answer in self.routes.items():
            if m == method and path.startswith(prefix):
                status, data = answer(path, body) if callable(answer) else answer
                return status, data if isinstance(data, bytes) else json.dumps(data).encode()
        return 404, b'{"message": "Not Found"}'

    def written(self, method=None):
        return [(m, p, b) for m, p, b in self.calls if m != "GET" and (method is None or m == method)]


def gh(routes):
    send = FakeSend(routes)
    return GitHub("token", "cychien/site", send=send), send


def pr(state="open", head=HEAD, body=None, changed=1, labels=()):
    return {"state": state, "head": {"sha": head}, "changed_files": changed, "labels": [{"name": name} for name in labels],
            "body": body if body is not None else "Adds plans.\n\n" + preview_request.block(SHOTS)}


class FakeFly:
    """flyctl over a set of app names: deploy prints a digest, create and destroy change the set."""

    def __init__(self, apps=(), failing=(), logs=""):
        self.token, self.known, self.calls, self.failing, self.logs, self.shown = "fly-token", set(apps), [], set(failing), logs, []

    def __call__(self, *args, cwd=None, timeout=900, quiet=False):
        self.calls.append(args)
        if args[0] in self.failing or (args[0] == "deploy" and "--build-only" in args and "build" in self.failing):
            return Done(1, "boom")
        if args[0] == "deploy" and "--image" in args and "release" in self.failing:
            return Done(1, f"Smoke checks for 1857 failed: the app appears to be crashing\n{self.logs}")
        if args[0] == "deploy" and "--build-only" in args:
            label = args[args.index("--image-label") + 1]
            return Done(0, f"#1 FROM docker.io/library/node:22@sha256:{'e' * 64}\n"
                           f"#9 pushing manifest for registry.fly.io/site-images:{label}@sha256:{'d' * 64} done\n")
        if args[0] == "logs":
            return Done(0, self.logs)
        return Done(0, "")

    def show(self, text):
        self.shown.append(text)

    def apps(self, org):
        return set(self.known)

    def ensure_app(self, name, org, known):
        self.calls.append(("create", name))
        self.known.add(name)
        known.add(name)

    def destroy(self, name):
        self.calls.append(("destroy", name))
        self.known.discard(name)
        return True


class Conventions(unittest.TestCase):
    """The vendored copy of land's names and docs-only rule cannot drift from the policy that judges the same PR."""

    def test_names_match_the_policy(self):
        self.assertEqual((conventions.WORKFLOW_PATH, conventions.BOOT_CHECK, conventions.ENVIRONMENT_PREFIX, conventions.TASK,
                          conventions.SKIP_REASONS, conventions.OWNER_NO_PREVIEW),
                         (policy.PREVIEW_WORKFLOW_PATH, policy.PREVIEW_CHECK, policy.PREVIEW_ENVIRONMENT_PREFIX, policy.PREVIEW_TASK,
                          policy.PREVIEW_SKIP_REASONS, ("land:no-review", "land:no-preview")))

    def test_docs_only_agrees_with_the_policy(self):
        for files in [(), ("docs/a.md",), ("README.md", "docs/x/y.png"), ("README",), ("LICENSE.txt",), ("src/a.ts",),
                      ("docs/a.md", "src/a.ts"), ("website/docs/a.md",), ("CHANGELOG.rst", "AGENTS.md"), ("readme.md",)]:
            self.assertEqual(conventions.docs_only(files), policy.docs_only(files), files)

    def test_the_vendored_codec_is_lands_own(self):
        self.assertEqual((VENDORED / "preview_request.py").read_bytes(),
                         (install.LAND_SCRIPTS / "land_lib" / "preview_request.py").read_bytes())


class Contracts(unittest.TestCase):
    """app.json as data: bounded, inside the tree, and refused for what only application previews will run."""

    def tree(self, **target):
        root = Path(tempfile.mkdtemp())
        (root / ".preview").mkdir()
        (root / ".preview" / "Dockerfile").write_text("FROM scratch\n")
        base = json.loads((install.ASSETS / ".preview" / "app.json").read_text())
        base["targets"][0].update(target)
        (root / ".preview" / "app.json").write_text(json.dumps(base))
        return root

    def test_the_scaffold_is_a_static_target(self):
        declaration = contracts.read_app(self.tree(), REPO)
        self.assertEqual([(t.name, t.boot, t.pins, t.surface.sign_in_path) for t in declaration.targets], [("site", None, (), None)])

    def test_a_reserved_variable_is_refused(self):
        for name in ("PREVIEW", "PREVIEW_REVISION", "PREVIEW_ORIGIN", "PREVIEW_TEST_VALUES", "FLY_APP_NAME", "PORT"):
            with self.assertRaisesRegex(contracts.Invalid, "set by the preview itself"):
                contracts.read_app(self.tree(environment={name: {"value": "1"}}), REPO)

    def test_a_path_out_of_the_tree_is_refused(self):
        for dockerfile in ("../Dockerfile", "/etc/passwd", ".preview/missing"):
            with self.assertRaises(contracts.Invalid):
                contracts.read_app(self.tree(dockerfile=dockerfile), REPO)

    def test_memory_is_clamped_to_the_owners_limit(self):
        self.assertEqual(contracts.read_app(self.tree(memory_mb=8192), REPO).targets[0].memory_mb, 2048)

    def test_an_application_target_reads_whole(self):
        root = self.tree(**APP_TARGET)
        (root / "infra").mkdir()
        (root / "infra" / "variables.tf").write_text(VARIABLES_TF)
        target = contracts.read_app(root, REPO).targets[0]
        self.assertEqual(target.boot, contracts.Boot("scripts/preview/prepare.sh", "scripts/preview/seed.sh", "scripts/preview/serve.sh"))
        self.assertEqual(target.pins, (contracts.Pin("CLICKHOUSE_VERSION", PurePosixPath("infra/variables.tf"), APP_TARGET["pins"][0]["pattern"]),))
        self.assertEqual(target.surface, contracts.ReviewSurface("/__preview/health", (contracts.Scenario("archived-site", "/settings/archived"),),
                                                                 None, "/__preview/sign-in"))
        self.assertEqual(target.environment, (("BETTER_AUTH_SECRET", contracts.Value("seed-only")), ("MAIL_FROM", contracts.Off()),
                                              ("STRIPE", contracts.TestKey("STRIPE_KEY"))))

    def test_a_pin_without_a_group_and_a_multi_line_stage_are_refused(self):
        root = self.tree(**{**APP_TARGET, "pins": [{"arg": "V", "file": ".preview/Dockerfile", "pattern": "FROM .*"}]})
        with self.assertRaisesRegex(contracts.Invalid, "needs a group"):
            contracts.read_app(root, REPO)
        for serve in ("serve\nrm -rf /", "", None):
            with self.assertRaisesRegex(contracts.Invalid, "one-line commands"):
                contracts.read_app(self.tree(boot={"prepare": None, "seed": None, "serve": serve}), REPO)

    def test_test_values_are_the_allowed_keys_prefixed_secrets(self):
        found = {"PREVIEW_TEST_STRIPE_KEY": "sk_test_1", "PREVIEW_TEST_OTHER": "x", "PREVIEW_FLY_TOKEN": "f", "github_token": "g"}
        self.assertEqual(contracts.test_values(found, REPO), {"STRIPE_KEY": "sk_test_1"})
        self.assertEqual(contracts.test_values({}, REPO), {})
        self.assertEqual(contracts.test_values({"PREVIEW_TEST_STRIPE_KEY": ""}, REPO), {})
        for value, why in (("sk_live_1", "looks like a live key"), ("rk_live_1", "looks like a live key"),
                           ("tly_live_1", "looks like a live key"), ("LIVE-1", "looks like a live key"), ("a\nb", "one line"), (3, "one line")):
            with self.assertRaisesRegex(contracts.Invalid, f"^PREVIEW_TEST_STRIPE_KEY .*{why}"):
                contracts.test_values({"PREVIEW_TEST_STRIPE_KEY": value}, REPO)

    def test_the_default_branch_runs_a_test_key_it_does_not_allow_yet_switched_off(self):
        tree = self.tree(environment={"STRIPE": {"test_key": "STRIPE_KEY"}, "MAIL": {"test_key": "MAIL_KEY"}})
        with self.assertRaisesRegex(contracts.Invalid, "MAIL names test key MAIL_KEY, which repository.json does not allow"):
            contracts.read_app(tree, REPO)
        self.assertEqual(contracts.read_app(tree, REPO, pending_keys=frozenset({"MAIL_KEY"})).targets[0].environment,
                         (("MAIL", contracts.Off()), ("STRIPE", contracts.TestKey("STRIPE_KEY"))))
        with self.assertRaisesRegex(contracts.Invalid, "MAIL names test key MAIL_KEY"):
            contracts.read_app(tree, REPO, pending_keys=frozenset({"MAIL_KEYS"}))
        (tree / ".preview" / "control").mkdir()
        (tree / ".preview" / "control" / "repository.json").write_text(json.dumps({"runtime_test_keys": ["STRIPE_KEY", "MAIL_KEY"]}))
        self.assertEqual(contracts.declared_keys(tree), frozenset({"STRIPE_KEY", "MAIL_KEY"}))
        self.assertEqual(contracts.test_values({"PREVIEW_TEST_STRIPE_KEY": "sk_test_1", "PREVIEW_TEST_MAIL_KEY": "m"}, REPO),
                         {"STRIPE_KEY": "sk_test_1"})
        released = []
        with unittest.mock.patch.object(ci.deploy, "extract", return_value=tree), \
                unittest.mock.patch.object(ci.deploy, "deploy", side_effect=lambda repo, plan, declaration, tree, run, fly, current, test_values:
                                           released.append((declaration.targets[0].environment, test_values)) or "released"):
            gh = unittest.mock.Mock()
            with unittest.mock.patch("sys.stdout", io.StringIO()):
                self.assertEqual(ci.release(gh, None, REPO, unittest.mock.Mock(request=SHOTS), None,
                                            {"PREVIEW_TEST_STRIPE_KEY": "sk_test_1", "PREVIEW_TEST_MAIL_KEY": "m"}), "released")
        self.assertEqual(released, [((("MAIL", contracts.Off()), ("STRIPE", contracts.TestKey("STRIPE_KEY"))), {"STRIPE_KEY": "sk_test_1"})])
        (tree / ".preview" / "control" / "repository.json").write_text(json.dumps({"runtime_test_keys": ["STRIPE_KEY"]}))
        with unittest.mock.patch.object(ci.deploy, "extract", return_value=tree):
            failed = ci.release(unittest.mock.Mock(), None, REPO, unittest.mock.Mock(request=SHOTS), None, {})
        self.assertEqual(failed.stage, "build")
        self.assertIn("MAIL names test key MAIL_KEY", failed.summary)

    def test_a_shot_on_an_undeclared_target_is_refused(self):
        request = preview_request.from_flags([["admin:/x"]], None, False)
        with self.assertRaisesRegex(contracts.Invalid, "target admin"):
            contracts.check_request(contracts.read_app(self.tree(), REPO), request, LIMITS)

    def test_job_handoffs_round_trip(self):
        self.assertEqual(contracts.plan_from_json(contracts.plan_json(PLAN)), PLAN)
        self.assertEqual(contracts.result_from_json(contracts.result_json(RELEASED)), RELEASED)
        skipped = contracts.Skipped("not-requested", "a refactor")
        self.assertEqual(contracts.result_from_json(contracts.result_json(skipped)), skipped)
        self.assertEqual(contracts.result_from_json('{"kind": "skipped", "reason": "fork"}'), contracts.Skipped("fork"))
        evidence = contracts.Evidence(REVISION, "https://x.fly.dev/", (contracts.Screenshot("/", "/", PurePosixPath("shot-1.png")),), ())
        self.assertEqual(contracts.evidence_from_json(contracts.evidence_json(evidence)), evidence)
        with self.assertRaises(contracts.Invalid):
            contracts.evidence_from_json(json.dumps({"revision": "r", "landing_url": "u", "named": [["n", "/", "../x.png"]],
                                                     "smoke": [], "failures": []}))

    def test_a_prefix_that_looks_like_another_repositorys_pull_request_is_refused(self):
        path = Path(tempfile.mkdtemp()) / "repository.json"
        data = json.loads((install.ASSETS / install.CONTROL / "repository.json").read_text())
        for name, ok in (("site", True), ("site-pr-123", False), ("site-prod", True)):
            path.write_text(json.dumps({**data, "name": name, "preview_org": "previews", "region": "nrt"}))
            if ok:
                self.assertEqual(contracts.read_repository(path, 1, "o/r", "").name, name)
            else:
                with self.assertRaisesRegex(contracts.Invalid, "may not hold -pr-"):
                    contracts.read_repository(path, 1, "o/r", "")

    def test_apps_are_named_from_the_owners_prefix_and_the_number_alone(self):
        self.assertEqual([REPO.app(5, "site", True), REPO.app(5, "website", False), REPO.images_app],
                         ["site-pr-5", "site-pr-5-website", "site-images"])
        self.assertEqual([REPO.owner_of(a) for a in ("site-pr-5", "site-pr-5-website", "site-images", "other-pr-5", "site-pr-05")],
                         [5, 5, None, None, None])


class Answer(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class FlyToken(unittest.TestCase):
    """The Fly token: the PREVIEW_FLY_TOKEN secret, else the gateway's answer to the run's GitHub Actions identity."""

    GATEWAY = dataclasses.replace(REPO, gateway="https://gateway.example.com")
    ENV = {"ACTIONS_ID_TOKEN_REQUEST_URL": "https://actions.example/idtoken?api-version=2.0", "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "rt"}

    def opener(self, answers):
        sent = []

        def open_(request, timeout):
            sent.append((request.get_method(), request.full_url, request.get_header("Authorization")))
            reply = answers[len(sent) - 1]
            if isinstance(reply, Exception):
                raise reply
            return Answer(json.dumps(reply).encode())
        return open_, sent

    def token(self, answers, env=None, repository=None):
        opener, sent = self.opener(answers)
        out = io.StringIO()
        with unittest.mock.patch("sys.stdout", out):
            try:
                return ci.fly_token(self.ENV if env is None else env, repository or self.GATEWAY, opener), sent, out.getvalue()
            except contracts.StageFailure as e:
                return e, sent, out.getvalue()

    def test_the_secret_wins_and_asks_nobody(self):
        token, sent, out = self.token([], env={**self.ENV, "FLY_API_TOKEN": "fo1_secret"})
        self.assertEqual((token, sent, out), ("fo1_secret", [], ""))

    def test_the_gateway_answers_the_runs_identity_for_its_own_origin_and_both_are_masked(self):
        token, sent, out = self.token([{"value": "oidc.jwt"}, {"token": "fo1_gateway"}])
        self.assertEqual(token, "fo1_gateway")
        self.assertEqual(sent, [("GET", "https://actions.example/idtoken?api-version=2.0&audience=https%3A%2F%2Fgateway.example.com", "Bearer rt"),
                                ("POST", "https://gateway.example.com/v1/fly/preview-token", "Bearer oidc.jwt")])
        self.assertEqual(out, "::add-mask::oidc.jwt\n::add-mask::fo1_gateway\n")

    def test_a_refusal_names_the_gateways_reason_and_never_a_token(self):
        refused = urllib.error.HTTPError("https://gateway.example.com/v1/fly/preview-token", 403, "Forbidden", {},
                                         io.BytesIO(b'{"error": "not_installed", "message": "The land App is not installed on cychien/site."}'))
        failure, _, _ = self.token([{"value": "oidc.jwt"}, refused])
        self.assertEqual((failure.stage, failure.summary), ("token", "the gateway refused the token: HTTP 403 not_installed: The land App is not installed on cychien/site."))
        failure, _, _ = self.token([OSError("connection refused")])
        self.assertEqual((failure.stage, failure.summary), ("token", "no token from the gateway: connection refused"))
        failure, _, _ = self.token([{"value": "oidc.jwt"}, {"token": ""}])
        self.assertEqual(failure.summary, "the gateway answered with no token")

    def test_a_refusal_that_echoes_a_credential_reaches_the_comment_without_it(self):
        echo = urllib.error.HTTPError("u", 401, "x", {}, io.BytesIO(b'{"error": "invalid_identity", "message": "bad oidc.jwt\\nfrom rt"}'))
        failure, _, _ = self.token([{"value": "oidc.jwt"}, echo])
        self.assertEqual(failure.summary, "the gateway refused the token: HTTP 401 invalid_identity: bad *** from ***")
        long = "j" * 500
        echo = urllib.error.HTTPError("u", 401, "x", {}, io.BytesIO(json.dumps({"error": "e", "message": "x" * 290 + long}).encode()))
        failure, _, _ = self.token([{"value": long}, echo])
        self.assertNotIn("j", failure.summary)

    def test_a_redirect_carries_no_bearer_anywhere(self):
        hits = []

        class Hop(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                hits.append((self.server.server_port, self.headers.get("Authorization")))
                if self.server is first:
                    self.send_response(302)
                    self.send_header("Location", f"http://127.0.0.1:{second.server_port}/elsewhere")
                    self.end_headers()
                else:
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b'{"value": "oidc.jwt"}')

            def log_message(self, *args):
                pass

        first, second = http.server.HTTPServer(("127.0.0.1", 0), Hop), http.server.HTTPServer(("127.0.0.1", 0), Hop)
        for server in (first, second):
            threading.Thread(target=server.serve_forever, daemon=True).start()
            self.addCleanup(server.shutdown)
        env = {"ACTIONS_ID_TOKEN_REQUEST_URL": f"http://127.0.0.1:{first.server_port}/t?v=2", "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "rt"}
        with self.assertRaises(contracts.StageFailure) as caught:
            ci.fly_token(env, self.GATEWAY)
        self.assertEqual(caught.exception.summary, "the gateway refused the token: HTTP 302")
        self.assertEqual(hits, [(first.server_port, "Bearer rt")])

    def test_with_no_gateway_or_no_id_token_there_is_no_token(self):
        for env, repository in (({}, self.GATEWAY), (self.ENV, REPO)):
            failure, sent, _ = self.token([], env=env, repository=repository)
            self.assertEqual((failure.stage, sent), ("token", []))
            self.assertIn("no PREVIEW_FLY_TOKEN secret", failure.summary)


class Prepare(unittest.TestCase):
    """What a push deploys: nothing for an old head, a fork, docs alone, or no token (AC3, AC12); a code change with no
    request fails the request stage."""

    def prepare(self, live=None, files=(("src/a.ts", None),), pull=PULL, fly_available=True):
        client, _ = gh({("GET", "pulls/5/files"): (200, [{"filename": f, **({"previous_filename": p} if p else {})} for f, p in files]),
                        ("GET", "pulls/5"): (200, live or pr())})
        return ci.prepare(client, pull, REPO, fly_available)

    def test_each_skip(self):
        self.assertEqual(self.prepare(live=pr(head=OTHER)), contracts.Skipped("obsolete"))
        self.assertEqual(self.prepare(live=pr(state="closed")), contracts.Skipped("obsolete"))
        self.assertEqual(self.prepare(pull=contracts.Pull(5, HEAD, 99, "opened")), contracts.Skipped("fork"))
        self.assertEqual(self.prepare(files=(("docs/a.md", None), ("README.md", None))), contracts.Skipped("docs"))
        self.assertEqual(self.prepare(fly_available=False), contracts.Skipped("missing-secret"))

    def test_a_rename_out_of_docs_is_code(self):
        self.assertIsInstance(self.prepare(files=(("docs/a.md", "src/a.md"),)), contracts.Plan)

    def test_a_code_change_needs_a_request(self):
        self.assertEqual(self.prepare(), PLAN)
        failed = self.prepare(live=pr(body="No block."))
        self.assertEqual((failed.stage, failed.summary), ("request", ci.NO_REQUEST))
        self.assertEqual(self.prepare(live=pr(body="<!-- land:preview-request v1 !!! -->")).stage, "request")

    def test_a_request_for_no_preview_is_a_skip_with_its_reason(self):
        none = preview_request.PreviewRequest(preview_request.NoPreview("a refactor; no page changes"))
        body = "Splits x.\n\n" + preview_request.block(none)
        self.assertEqual(self.prepare(live=pr(body=body)), contracts.Skipped("not-requested", "a refactor; no page changes"))
        self.assertEqual(self.prepare(live=pr(body=body), fly_available=False), contracts.Skipped("missing-secret"))
        self.assertEqual(self.prepare(live=pr(body=body), pull=contracts.Pull(5, HEAD, 99, "opened")), contracts.Skipped("fork"))

    def test_the_owners_waiver_label_skips_whatever_the_request_asks(self):
        for label in ("land:no-preview", "land:no-review"):
            with self.subTest(label=label):
                self.assertEqual(self.prepare(live=pr(labels=("bug", label))), contracts.Skipped("not-requested", f"the owner waived it ({label})"))
                self.assertEqual(self.prepare(live=pr(labels=(label,), body="x\n\n<!-- land:preview-request v1 !!! -->")),
                                 contracts.Skipped("not-requested", f"the owner waived it ({label})"))
                self.assertEqual(self.prepare(live=pr(labels=(label,)), fly_available=False), contracts.Skipped("missing-secret"))
        self.assertIsInstance(self.prepare(live=pr(labels=("land:stacked",))), contracts.Plan)

    def test_a_block_an_older_land_wrote_reads_as_no_preview(self):
        import base64
        encoded = base64.urlsafe_b64encode(b'{"evidence":{"no_shot":"no page changes"},"session":"reviewer"}').decode().rstrip("=")
        old = f"x\n\n<!-- land:preview-request v1 {encoded} -->"
        self.assertEqual(preview_request.from_body(old), preview_request.PreviewRequest(preview_request.NoPreview("no page changes")))
        self.assertEqual(preview_request.block(preview_request.from_body(old)), old.split("\n")[-1])


class Release(unittest.TestCase):
    """Build into the one image app, release by digest to the PR's own app, wait for health at the revision."""

    def setUp(self):
        self.tree = Path(tempfile.mkdtemp())
        (self.tree / ".preview").mkdir()
        (self.tree / ".preview" / "Dockerfile").write_text("FROM scratch\n")
        self.declaration = contracts.Declaration((contracts.TargetSpec(
            "site", PurePosixPath(".preview/Dockerfile"), PurePosixPath("."), 8080, 512, (), None, SURFACE,
            (("APP_ENV", contracts.Value("preview")), ("STRIPE", contracts.Off()))),))
        waited = unittest.mock.patch.object(deploy.health, "wait_ready")
        self.waited = waited.start()
        self.addCleanup(waited.stop)

    def test_build_then_release_by_digest(self):
        fly = FakeFly(apps={"site-images"})
        released = deploy.deploy(REPO, PLAN, self.declaration, self.tree, RUN, fly, lambda: True)
        self.assertEqual(released, RELEASED)
        build, release = [c for c in fly.calls if c[0] == "deploy"]
        self.assertTrue({"--build-only", "--push", "--remote-only"} <= set(build))
        self.assertEqual(build[build.index("--app") + 1], "site-images")
        self.assertEqual(build[build.index("--image-label") + 1], f"pr-5-site-{HEAD[:12]}-77-1")
        self.assertEqual(release[release.index("--image") + 1], f"registry.fly.io/site-images@sha256:{'d' * 64}")
        self.assertEqual(release[release.index("--app") + 1], "site-pr-5")
        envs = [release[i + 1] for i, a in enumerate(release) if a == "--env"]
        self.assertEqual(envs, ["PREVIEW=1", f"PREVIEW_REVISION={REVISION}", "PREVIEW_ORIGIN=https://site-pr-5.fly.dev",
                                "PORT=8080", "APP_ENV=preview"])
        self.assertIn(("create", "site-pr-5"), fly.calls)
        self.assertEqual(self.waited.call_args[0][0], RELEASED.targets[0])

    def test_the_release_config_suspends_one_machine(self):
        config = deploy.release_config("site-pr-5", "nrt", self.declaration.targets[0])
        for line in ('app = "site-pr-5"', 'auto_stop_machines = "suspend"', "min_machines_running = 0", "internal_port = 8080",
                     'memory = "512mb"', 'policy = "never"'):
            self.assertIn(line, config)
        self.assertNotIn("[experimental]", config)

    def app(self):
        (self.tree / "infra").mkdir(exist_ok=True)
        (self.tree / "infra" / "variables.tf").write_text(VARIABLES_TF)
        return contracts.TargetSpec(
            "app", PurePosixPath(".preview/Dockerfile"), PurePosixPath("."), 8080, 2048,
            (contracts.Pin("CLICKHOUSE_VERSION", PurePosixPath("infra/variables.tf"), APP_TARGET["pins"][0]["pattern"]),),
            contracts.Boot("scripts/preview/prepare.sh", "scripts/preview/seed.sh", "scripts/preview/serve.sh"), APP_SURFACE,
            (("MAIL_FROM", contracts.Off()), ("STRIPE", contracts.TestKey("STRIPE_KEY"))))

    def test_an_app_builds_with_its_pins_and_releases_with_its_test_keys(self):
        fly = FakeFly(apps={"site-images"})
        deploy.deploy(REPO, PLAN, contracts.Declaration((self.app(),)), self.tree, RUN, fly, lambda: True,
                      test_values={"STRIPE_KEY": "sk_test_9"})
        build, release = [c for c in fly.calls if c[0] == "deploy"]
        self.assertEqual(build[build.index("--build-arg") + 1], "CLICKHOUSE_VERSION=25.8.4.13")
        envs = [release[i + 1] for i, a in enumerate(release) if a == "--env"]
        self.assertEqual(envs, ["PREVIEW=1", f"PREVIEW_REVISION={REVISION}", "PREVIEW_ORIGIN=https://site-pr-5.fly.dev",
                                "PORT=8080", "STRIPE=sk_test_9"])

    def test_a_test_key_with_no_value_runs_its_service_off_and_is_named(self):
        target = self.app()
        self.assertFalse([pair for pair in deploy.environment(target, "https://x.fly.dev", REVISION, {}) if pair.startswith("STRIPE=")])
        self.assertIn("STRIPE=sk_test_1", deploy.environment(target, "https://x.fly.dev", REVISION, {"STRIPE_KEY": "sk_test_1"}))
        self.assertEqual(deploy.waiting(contracts.Declaration((target,)), {}), ("STRIPE_KEY",))
        self.assertEqual(deploy.waiting(contracts.Declaration((target,)), {"STRIPE_KEY": "sk_test_1"}), ())
        waiting = contracts.Released(REVISION, RELEASED.targets, ("STRIPE_KEY",))
        self.assertEqual(contracts.result_from_json(contracts.result_json(waiting)), waiting)
        self.assertEqual(contracts.result_from_json(contracts.result_json(RELEASED)).waiting, ())

    def test_a_pin_that_finds_no_version_fails_build(self):
        (self.tree / "infra").mkdir(exist_ok=True)
        for text in ("nothing here\n", 'variable "clickhouse_version" {\n  default = "25.8; rm -rf /"\n}\n'):
            target = self.app()
            (self.tree / "infra" / "variables.tf").write_text(text)
            with self.assertRaisesRegex(contracts.StageFailure, "CLICKHOUSE_VERSION's pattern finds no version in infra/variables.tf"):
                deploy.pin_args(self.tree, target)

    def test_an_apps_release_config_runs_its_boot_stages(self):
        config = deploy.release_config("site-pr-5", "nrt", self.app())
        self.assertIn('entrypoint = ["/bin/sh", "-c"]', config)
        self.assertIn("run prepare scripts/preview/prepare.sh; run seed scripts/preview/seed.sh; run serve scripts/preview/serve.sh",
                      config)

    def run_boot(self, boot):
        done = subprocess.run(["/bin/sh", "-c", deploy.boot_script(boot)], capture_output=True, text=True,
                              env={"PATH": "/usr/bin:/bin", "PREVIEW_REVISION": REVISION}, timeout=30)
        return done.returncode, done.stdout

    def test_the_boot_stages_run_in_order_and_a_failure_names_its_stage(self):
        self.assertEqual(self.run_boot(contracts.Boot("echo prepared", "echo 'seeded it'", "echo served")),
                         (0, "prepared\nseeded it\nserved\n"))
        self.assertEqual(self.run_boot(contracts.Boot("echo prepared", "echo seeding; exit 3", "echo served")),
                         (3, f"prepared\nseeding\npreview-boot: {REVISION} seed failed with exit 3\n"))
        self.assertEqual(self.run_boot(contracts.Boot(None, None, "exit 7")), (7, f"preview-boot: {REVISION} serve failed with exit 7\n"))

    def test_a_failed_stage_is_read_from_this_revisions_log(self):
        logs = (f"2026-12-08T01:00:00Z app[1] nrt [info]preview-boot: {HEAD}/76-1 prepare failed with exit 1\n"
                f"2026-12-08T01:02:00Z app[2] nrt [info]preview-boot: {REVISION} seed failed with exit 3\n")
        self.assertEqual(deploy.failed_stage(logs, REVISION), "the seed stage failed with exit 3; the run's log has the app's output")
        self.assertIsNone(deploy.failed_stage(logs, f"{HEAD}/78-1"))

    def test_a_release_fly_refuses_reports_the_boot_stage_its_output_names(self):
        fly = FakeFly(apps={"site-images"}, failing={"release"}, logs=f"preview-boot: {REVISION} prepare failed with exit 1\n")
        with self.assertRaisesRegex(contracts.StageFailure, "^boot: target site: the prepare stage failed with exit 1"):
            deploy.deploy(REPO, PLAN, self.declaration, self.tree, RUN, fly, lambda: True)
        fly = FakeFly(apps={"site-images"}, failing={"release"}, logs="Error: out of capacity\n")
        with self.assertRaisesRegex(contracts.StageFailure, "^deploy: target site: Fly did not start the release"):
            deploy.deploy(REPO, PLAN, self.declaration, self.tree, RUN, fly, lambda: True)
        self.assertEqual(fly.calls[-1], ("logs", "--app", "site-pr-5", "--no-tail"))

    def test_the_health_wait_reads_the_apps_log_and_shows_it_on_a_failed_stage(self):
        self.waited.side_effect = lambda live, deadline, failed: failed()
        logs = f"preview-boot: {REVISION} seed failed with exit 3\n"
        fly = FakeFly(apps={"site-images"}, logs=logs)
        deploy.deploy(REPO, PLAN, self.declaration, self.tree, RUN, fly, lambda: True)
        self.assertEqual(fly.calls[-1], ("logs", "--app", "site-pr-5", "--no-tail"))
        self.assertEqual(fly.shown, [logs])

    def test_a_head_that_moved_touches_no_app_of_the_pr(self):
        fly = FakeFly(apps={"site-images"})
        with self.assertRaises(deploy.Obsolete):
            deploy.deploy(REPO, PLAN, self.declaration, self.tree, RUN, fly, lambda: False)
        self.assertNotIn(("create", "site-pr-5"), fly.calls)
        self.assertEqual([c for c in fly.calls if c[0] == "deploy" and "--image" in c], [])

    def test_a_failed_build_names_its_stage(self):
        with self.assertRaises(contracts.StageFailure) as caught:
            deploy.deploy(REPO, PLAN, self.declaration, self.tree, RUN, FakeFly(failing={"build"}), lambda: True)
        self.assertEqual(caught.exception.stage, "build")

    def test_extract_refuses_an_entry_out_of_the_tree(self):
        for name, kind in (("../escape", tarfile.REGTYPE), ("link", tarfile.SYMTYPE)):
            data = io.BytesIO()
            with tarfile.open(fileobj=data, mode="w") as tar:
                info = tarfile.TarInfo(f"top/{name}")
                info.type = kind
                if kind == tarfile.SYMTYPE:
                    info.linkname = "/etc/passwd"
                tar.addfile(info, io.BytesIO(b""))
            with self.assertRaises(contracts.StageFailure):
                deploy.extract(data.getvalue(), Path(tempfile.mkdtemp()), strip_top=True)


class Health(unittest.TestCase):
    def wait(self, answers, deadline=100.0):
        answers, now = list(answers), [0.0]

        def probe(url):
            return answers.pop(0)

        def sleep(seconds):
            now[0] += seconds
        health.wait_ready(RELEASED.targets[0], deadline, probe=probe, clock=lambda: now[0], sleep=sleep)
        return answers

    def test_starting_and_an_older_revision_are_waited_out(self):
        self.assertEqual(self.wait([(0, ""), (502, ""), (200, "old/1-1"), (200, REVISION), (200, "unused")]), [(200, "unused")])

    def test_an_error_answer_fails_boot_at_once(self):
        with self.assertRaisesRegex(contracts.StageFailure, "answered HTTP 404"):
            self.wait([(404, "")])

    def test_the_deadline_fails_boot_with_the_last_answer(self):
        with self.assertRaisesRegex(contracts.StageFailure, "not ready in time; it answered HTTP 503"):
            self.wait([(503, "")] * 10, deadline=5.0)

    def test_a_failed_boot_stage_ends_the_wait_before_the_deadline(self):
        answers, now, asked = [(502, "")] * 100, [0.0], []

        def failed():
            asked.append(now[0])
            return "the seed stage failed with exit 3" if now[0] >= 20 else None

        def sleep(seconds):
            now[0] += seconds
        with self.assertRaisesRegex(contracts.StageFailure, "^boot: target site: the seed stage failed with exit 3$"):
            health.wait_ready(RELEASED.targets[0], 300.0, probe=lambda url: answers.pop(0), clock=lambda: now[0], sleep=sleep,
                              failed=failed)
        self.assertEqual(asked, [10.0, 20.0])


class RecordRelease(unittest.TestCase):
    """The Deployment land/policy reads: exact head, transient, payload v1, one status per outcome."""

    def record(self, result, found=()):
        client, send = gh({("GET", "deployments?"): (200, list(found)), ("POST", "deployments/"): (201, {"id": 3}),
                           ("POST", "deployments"): (201, {"id": 3})})
        post.record_release(client, PULL, result, RUN, "https://site-pr-5.fly.dev/pricing")
        return send

    def test_a_release_is_a_success_with_the_landing_url(self):
        (_, _, created), (_, path, status) = self.record(RELEASED).written()
        self.assertEqual({k: created[k] for k in ("ref", "task", "environment", "transient_environment", "production_environment")},
                         {"ref": HEAD, "task": "land-preview", "environment": "land-preview/pr-5", "transient_environment": True,
                          "production_environment": False})
        self.assertEqual(created["payload"], {"version": 1, "pull_request": 5, "head": HEAD, "run_id": 77, "run_attempt": 1,
                                              "skipped": None, "targets": [{"name": "site", "url": "https://site-pr-5.fly.dev"}]})
        self.assertEqual((path, status["state"], status["environment_url"]), ("deployments/3/statuses", "success",
                                                                              "https://site-pr-5.fly.dev/pricing"))

    def test_a_retry_resumes_its_own_deployment(self):
        mine = {"id": 8, "creator": {"login": "github-actions[bot]"}, "payload": {"run_id": 77, "run_attempt": 1}}
        writes = self.record(contracts.Failure("boot", "it answered HTTP 500"), found=[mine]).written()
        self.assertEqual([(p, b["state"], b["description"]) for _, p, b in writes],
                         [("deployments/8/statuses", "failure", "boot: it answered HTTP 500")])
        self.assertNotIn("environment_url", writes[0][2])

    def test_skips(self):
        for reason in ("fork", "missing-secret"):
            writes = self.record(contracts.Skipped(reason)).written()
            self.assertEqual((writes[0][2]["payload"]["skipped"], writes[1][2]["state"]), (reason, "inactive"))
        for reason in ("docs", "obsolete", "not-requested"):
            self.assertEqual(self.record(contracts.Skipped(reason)).calls, [])


def artifact(folder, names, extra=()):
    folder.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(folder / "screenshots.zip", "w") as z:
        for name in names:
            z.writestr(name, PNG)
        for name, data in extra:
            z.writestr(name, data)
    return folder


class Publish(unittest.TestCase):
    """The boot job: screenshots under refs/pr-assets/, the sticky comment, and the check's exit code (AC9, AC15, AC16)."""

    EVIDENCE = contracts.Evidence(REVISION, "https://site-pr-5.fly.dev/pricing",
                                  (contracts.Screenshot("/pricing", "/pricing", PurePosixPath("shot-1.png")),),
                                  (contracts.Screenshot("site /", "/", PurePosixPath("smoke-1.png")),))

    def publish(self, outcome, live=None, comments=(), names=("shot-1.png", "smoke-1.png"), extra=()):
        routes = {("GET", "pulls/5"): (200, live or pr()), ("GET", "git/ref/"): (404, {}),
                  ("POST", "git/blobs"): (201, {"sha": "blob"}), ("POST", "git/trees"): (201, {"sha": "tree"}),
                  ("POST", "git/commits"): (201, {"sha": "c0ffee"}), ("POST", "git/refs"): (201, {}),
                  ("GET", "issues/5/comments"): (200, list(comments)), ("POST", "issues/5/comments"): (201, {}),
                  ("PATCH", "issues/comments/"): (200, {})}
        client, send = gh(routes)
        folder = artifact(Path(tempfile.mkdtemp()) / "a", names, extra)
        code = post.publish(client, REPO, PULL, outcome, RUN, folder)
        return code, send

    def body(self, send):
        return next(b["body"] for m, p, b in send.written() if p.startswith("issues/"))

    def test_a_reviewed_preview_links_and_shows_its_shots(self):
        code, send = self.publish(contracts.Reviewed(RELEASED, self.EVIDENCE))
        self.assertEqual(code, 0)
        ref = next(b for m, p, b in send.written() if p == "git/refs")
        self.assertEqual(ref, {"ref": f"refs/pr-assets/5/{HEAD}/77-1", "sha": "c0ffee"})
        commit = next(b for m, p, b in send.written() if p == "git/commits")
        self.assertEqual(commit["parents"], [])
        body = self.body(send)
        self.assertTrue(body.startswith(post.COMMENT_MARK))
        self.assertIn("[Open the preview](https://site-pr-5.fly.dev/pricing)", body)
        self.assertIn("![/pricing](https://github.com/cychien/site/raw/c0ffee/shot-1.png)", body)

    def test_a_failed_page_fails_the_check_and_says_why(self):
        evidence = contracts.Evidence(REVISION, "https://site-pr-5.fly.dev/pricing", (), self.EVIDENCE.smoke,
                                      ("/pricing: nothing on the page matches #plans",))
        code, send = self.publish(contracts.Reviewed(RELEASED, evidence), names=("smoke-1.png",))
        self.assertEqual(code, 1)
        self.assertIn("- /pricing: nothing on the page matches \\#plans", self.body(send))

    def test_a_failure_shows_its_stage_and_no_link(self):
        code, send = self.publish(contracts.Failure("boot", "target site: / answered HTTP 500"))
        body = self.body(send)
        self.assertEqual(code, 1)
        self.assertIn("failed at **boot**", body)
        self.assertNotIn(post.LINK_MARK, body)

    def test_a_skip_passes_with_a_note(self):
        for reason in ("fork", "missing-secret", "docs"):
            code, send = self.publish(contracts.Skipped(reason))
            self.assertEqual((code, self.body(send).split("\n")[-1]), (0, post.SKIP_NOTES[reason]))

    def test_no_preview_passes_with_the_pull_requests_reason_and_stores_nothing(self):
        code, send = self.publish(contracts.Skipped("not-requested", "a *refactor*; no page changes"))
        self.assertEqual((code, self.body(send).split("\n")[-1]), (0, "No preview: a \\*refactor\\*; no page changes"))
        self.assertEqual([p for m, p, b in send.written() if p.startswith("git/")], [])

    def test_a_failure_names_make_preview_for_a_setup_that_fell_behind_and_a_missing_request_does_not(self):
        evidence = contracts.Evidence(REVISION, "https://site-pr-5.fly.dev/", (), (), ("/: an uncaught TypeError",))
        self.assertIn(post.STALE_SETUP, post.comment("cychien/site", PULL, contracts.Reviewed(RELEASED, evidence), RUN, None))
        for stage in ("build", "deploy", "boot", "browser", "publish"):
            with self.subTest(stage=stage):
                self.assertTrue(post.comment("cychien/site", PULL, contracts.Failure(stage, "x"), RUN, None).endswith("\n\n" + post.STALE_SETUP))
        self.assertNotIn("/make-preview", post.comment("cychien/site", PULL, contracts.Failure("request", ci.NO_REQUEST), RUN, None))

    def test_the_comment_names_each_secret_a_switched_off_service_waits_for(self):
        waiting = contracts.Released(REVISION, RELEASED.targets, ("MAIL_KEY", "STRIPE_KEY"))
        body = post.comment("cychien/site", PULL, contracts.Reviewed(waiting, self.EVIDENCE), RUN, None)
        self.assertIn("Switched off until the repository has its secret: `PREVIEW_TEST_MAIL_KEY`, `PREVIEW_TEST_STRIPE_KEY`. Set it "
                      "from `.env.preview` with `gh secret set -f .env.preview`; the next push uses it.", body)
        self.assertNotIn("Switched off", post.comment("cychien/site", PULL, contracts.Reviewed(RELEASED, self.EVIDENCE), RUN, None))

    def test_a_token_failure_names_the_gateways_reason_not_a_stale_setup(self):
        body = post.comment("cychien/site", PULL, contracts.Failure("token", "the gateway refused the token: HTTP 403 not_installed"), RUN, None)
        self.assertIn("failed at **token**: the gateway refused the token: HTTP 403 not\\_installed", body)
        self.assertNotIn(post.STALE_SETUP, body)

    def test_a_moved_head_writes_nothing(self):
        code, send = self.publish(contracts.Reviewed(RELEASED, self.EVIDENCE), live=pr(head=OTHER))
        self.assertEqual(send.written(), [])

    def test_the_comment_is_edited_in_place(self):
        mine = {"id": 4, "user": {"login": "github-actions[bot]"}, "body": post.COMMENT_MARK + "\nold"}
        spoof = {"id": 5, "user": {"login": "someone"}, "body": post.COMMENT_MARK + "\nfake"}
        _, send = self.publish(contracts.Failure("build", "x"), comments=[spoof, mine])
        self.assertEqual([(m, p) for m, p, b in send.written()], [("PATCH", "issues/comments/4")])

    def test_an_archive_with_an_unnamed_file_fails_publish(self):
        code, send = self.publish(contracts.Reviewed(RELEASED, self.EVIDENCE), extra=(("evil.html", b"<script>"),))
        self.assertEqual(code, 1)
        self.assertIn("failed at **publish**", self.body(send))
        self.assertEqual([p for m, p, b in send.written() if p.startswith("git/")], [])

    def test_a_non_png_is_refused(self):
        folder = Path(tempfile.mkdtemp())
        with zipfile.ZipFile(folder / "s.zip", "w") as z:
            z.writestr("shot-1.png", b"<svg/>")
        with self.assertRaisesRegex(post.GitHubError, "not a PNG"):
            post.read_artifact(folder, contracts.Evidence("r", "u", (contracts.Screenshot("/", "/", PurePosixPath("shot-1.png")),), ()))

    def test_a_landing_path_cannot_end_the_link(self):
        evidence = contracts.Evidence(REVISION, "https://site-pr-5.fly.dev/a)[x](https://evil", (), ())
        body = post.comment("cychien/site", PULL, contracts.Reviewed(RELEASED, evidence), RUN, None)
        self.assertIn("[Open the preview](https://site-pr-5.fly.dev/a%29%5Bx%5D%28https://evil)", body)

    def test_a_screenshot_ref_that_holds_another_tree_is_refused(self):
        client, send = gh({("POST", "git/blobs"): (201, {"sha": "blob"}), ("POST", "git/trees"): (201, {"sha": "tree"}),
                           ("GET", "git/ref/"): (200, {"object": {"sha": "planted"}}),
                           ("GET", "git/commits/planted"): (200, {"tree": {"sha": "other"}})})
        with self.assertRaisesRegex(post.GitHubError, "already holds other screenshots"):
            post.store_images(client, PULL, RUN, {"shot-1.png": PNG})
        client, send = gh({("POST", "git/blobs"): (201, {"sha": "blob"}), ("POST", "git/trees"): (201, {"sha": "tree"}),
                           ("GET", "git/ref/"): (200, {"object": {"sha": "mine"}}),
                           ("GET", "git/commits/mine"): (200, {"tree": {"sha": "tree"}})})
        self.assertEqual(post.store_images(client, PULL, RUN, {"shot-1.png": PNG}), "mine")
        self.assertNotIn("git/commits", [p for m, p, b in send.written()])

    def test_a_character_reference_in_a_path_stays_literal(self):
        self.assertEqual(post.url("https://x.fly.dev/x&amp;y?a=1&b=2"), "https://x.fly.dev/x&amp;amp;y?a=1&amp;b=2")

    def test_markdown_in_a_summary_is_escaped(self):
        body = post.comment("cychien/site", PULL, contracts.Failure("boot", "[click](https://evil) <img>"), RUN, None)
        self.assertIn("\\[click\\]\\(https://evil\\) \\<img\\>", body)

    def test_publication_needs_the_browser_at_the_same_revision(self):
        self.assertEqual(ci.publication(RELEASED, None, False).stage, "browser")
        stale = contracts.Evidence("old/1-1", "u", (), ())
        self.assertIn("not " + REVISION, ci.publication(RELEASED, stale, True).summary)
        self.assertEqual(ci.publication(contracts.Skipped("fork"), None, False), contracts.Skipped("fork"))


class Cleanup(unittest.TestCase):
    """The close destroys exactly the PR's apps; the sweep dispatches only closed PRs (AC4)."""

    APPS = {"site-pr-5", "site-pr-5-website", "site-pr-51", "site-images", "other-pr-5"}

    def test_open_touches_nothing(self):
        client, _ = gh({("GET", "pulls/5"): (200, pr())})
        fly = FakeFly(self.APPS)
        self.assertFalse(cleanup.destroy(client, fly, REPO, 5))
        self.assertEqual(fly.calls, [])

    def test_closed_destroys_only_its_own_apps(self):
        client, _ = gh({("GET", "pulls/5"): (200, pr(state="closed"))})
        fly = FakeFly(self.APPS)
        self.assertTrue(cleanup.destroy(client, fly, REPO, 5))
        self.assertEqual(sorted(fly.calls), [("destroy", "site-pr-5"), ("destroy", "site-pr-5-website")])
        self.assertEqual(fly.known, {"site-pr-51", "site-images", "other-pr-5"})

    def test_an_app_that_stays_raises(self):
        client, _ = gh({("GET", "pulls/5"): (200, pr(state="closed"))})
        fly = FakeFly(self.APPS)
        fly.destroy = lambda name: False
        with self.assertRaisesRegex(RuntimeError, "still lists site-pr-5"):
            cleanup.destroy(client, fly, REPO, 5)

    def test_sweep_dispatches_closed_pull_requests_only(self):
        client, _ = gh({("GET", "pulls/51"): (200, pr(state="closed")), ("GET", "pulls/5"): (200, pr()),
                        ("GET", "pulls/7"): (500, {})})
        dispatched = []
        swept = cleanup.sweep(client, FakeFly(self.APPS | {"site-pr-7"}), REPO, dispatched.append)
        self.assertEqual((swept, dispatched), ((51,), [51]))


class Browser(unittest.TestCase):
    def test_smoke_pages_then_named_shots_on_their_targets(self):
        website = contracts.Live("website", "https://site-pr-5-website.fly.dev", REVISION,
                                 contracts.ReviewSurface("/", (contracts.Scenario("plans", "/plans"),), "plans", None))
        released = contracts.Released(REVISION, (RELEASED.targets[0], website))
        request = preview_request.from_flags([["/a"], ["website:/b", "h1"]], None, False)
        smoke, named = shoot.visits(contracts.Plan(PULL, request, frozenset()), released)
        self.assertEqual([(v.target.name, v.path, str(v.png)) for v in smoke],
                         [("site", "/", "smoke-1.png"), ("website", "/", "smoke-2.png"), ("website", "/plans", "smoke-3.png")])
        self.assertEqual([(v.name, v.selector, v.full_page) for v in named], [("/a", None, True), ("website:/b", "h1", False)])
        self.assertEqual(released.landing_url(request), "https://site-pr-5.fly.dev/a")

    def test_the_reviewer_opens_an_app_through_its_sign_in_route(self):
        app = contracts.Live("app", "https://tallyo-pr-5.fly.dev", REVISION, APP_SURFACE)
        released = contracts.Released(REVISION, (app,))
        sign_in = "https://tallyo-pr-5.fly.dev/__preview/sign-in?next="
        request = preview_request.from_flags([["/sites/demo/pages?status=archived&q=a b"]], None, False)
        smoke, named = shoot.visits(contracts.Plan(PULL, request, frozenset()), released)
        self.assertEqual([v.url for v in smoke], [f"{sign_in}/", f"{sign_in}/settings/archived"])
        self.assertEqual([v.url for v in named], [f"{sign_in}/sites/demo/pages%3Fstatus%3Darchived%26q%3Da%20b"])
        self.assertEqual(released.landing_url(request), named[0].url)
        self.assertEqual(released.landing_url(preview_request.from_flags([], "a backfill", False)), f"{sign_in}/")

    def test_a_signed_out_request_photographs_the_page_itself(self):
        app = contracts.Live("app", "https://tallyo-pr-5.fly.dev", REVISION, APP_SURFACE)
        released = contracts.Released(REVISION, (app,))
        request = preview_request.from_flags([["/sign-in"]], None, True)
        smoke, named = shoot.visits(contracts.Plan(PULL, request, frozenset()), released)
        self.assertEqual([v.url for v in named], ["https://tallyo-pr-5.fly.dev/sign-in"])
        self.assertTrue(smoke[0].url.startswith("https://tallyo-pr-5.fly.dev/__preview/sign-in?next="))
        self.assertEqual(released.landing_url(request), "https://tallyo-pr-5.fly.dev/sign-in")

    def test_the_sign_in_must_send_the_reviewer_on_to_the_asked_page(self):
        origin, sign_in = "https://tallyo-pr-5.fly.dev", "https://tallyo-pr-5.fly.dev/__preview/sign-in?next=/x"
        path = "/sites/demo/pages?status=archived&q=a b#top"
        self.assertEqual([shoot.signed_in(chain, origin, path) for chain in (
            [sign_in, f"{origin}/sites/demo/pages?status=archived&q=a%20b"],
            [sign_in, f"{origin}/sites/demo/pages?status=archived&q=a%20b", f"{origin}/sites/demo/pages/archived"],
            [sign_in],
            [sign_in, f"{origin}/sign-in"],
            [sign_in, "https://evil.example/sites/demo/pages?status=archived&q=a%20b"])], [True, True, False, False, False])
        self.assertFalse(shoot.signed_in([sign_in, f"{origin}/x?tag=one&status=archived"], origin, "/x?tag=one%26status%3Darchived"))

    def test_a_named_shot_must_end_on_its_own_page(self):
        app = contracts.Live("app", "https://tallyo-pr-5.fly.dev", REVISION, APP_SURFACE)
        released = contracts.Released(REVISION, (app,))
        smoke, named = shoot.visits(contracts.Plan(PULL, preview_request.from_flags([["/settings?q=hello world"]], None, False),
                                                   frozenset()), released)
        self.assertEqual(([v.stays for v in smoke], [v.stays for v in named]), ([False, False], [True]))
        self.assertTrue(shoot.same_page("https://tallyo-pr-5.fly.dev/settings?q=hello%20world#top", app.origin, "/settings?q=hello world"))
        self.assertFalse(shoot.same_page("https://tallyo-pr-5.fly.dev/sign-in", app.origin, "/settings?q=hello world"))

    def test_a_request_the_page_cancelled_is_not_a_broken_one(self):
        origin = "https://tallyo-pr-5.fly.dev"
        self.assertEqual([shoot.broken_request(origin, url, kind, failure) for url, kind, failure in (
            (f"{origin}/_parlor/sync/token", "fetch", "net::ERR_ABORTED"),
            (f"{origin}/_parlor/sync/token", "fetch", "net::ERR_CONNECTION_RESET"),
            (f"{origin}/settings", "document", "net::ERR_EMPTY_RESPONSE"),
            (f"{origin}/logo.png", "image", "net::ERR_CONNECTION_RESET"),
            ("https://crisp.chat/l.js", "fetch", "net::ERR_BLOCKED_BY_CLIENT"))], [False, True, True, False, False])

    def test_each_kept_test_value_is_masked(self):
        out = io.StringIO()
        with unittest.mock.patch("sys.stdout", out):
            ci.mask({"STRIPE_KEY": "sk_test_1", "MAIL_KEY": "a%0Ab%25"})
        self.assertEqual(out.getvalue(), "::add-mask::sk_test_1\n::add-mask::a%250Ab%2525\n")

    def test_the_repository_secrets_are_read_once_and_leave_nothing_behind(self):
        path = Path(tempfile.mkdtemp()) / "preview-secrets.json"
        large = "x" * 45_000
        path.write_text(json.dumps({"PREVIEW_TEST_STRIPE_KEY": "sk_test_1", "A": large, "B": large, "C": large}, indent=2))
        env = {"PREVIEW_SECRETS_FILE": str(path)}
        with unittest.mock.patch.dict("os.environ", {"PREVIEW_SECRETS_FILE": str(path)}):
            self.assertEqual(ci.repository_secrets(env)["PREVIEW_TEST_STRIPE_KEY"], "sk_test_1")
            self.assertNotIn("PREVIEW_SECRETS_FILE", os.environ)
        self.assertEqual((env, path.exists()), ({}, False))
        for text in ("", "not json", "[1]"):
            path.write_text(text)
            self.assertEqual(ci.repository_secrets({"PREVIEW_SECRETS_FILE": str(path)}), {})
            self.assertFalse(path.exists())
        self.assertEqual(ci.repository_secrets({"PREVIEW_SECRETS_FILE": str(path)}), {})
        self.assertEqual(ci.repository_secrets({}), {})

    def test_the_fly_step_writes_the_secrets_through_a_heredoc_no_json_line_can_end(self):
        workflow = (install.ASSETS / install.WORKFLOW).read_text()
        script = workflow.split("run: |\n", 1)[1].split("\n\n", 1)[0]
        lines = [line.strip() for line in script.splitlines()]
        self.assertEqual(lines[0], """(umask 077 && cat > "$PREVIEW_SECRETS_FILE") <<'PREVIEW_SECRETS_END'""")
        self.assertEqual(lines[2:], ["PREVIEW_SECRETS_END", 'rm -f -- "$0"', 'exec python3 "$CONTROL/ci.py" fly'])
        rendered = json.dumps({"PREVIEW_SECRETS_END": "PREVIEW_SECRETS_END\nx", "k": "a\nPREVIEW_SECRETS_END"}, indent=2)
        self.assertNotIn("PREVIEW_SECRETS_END", [line.strip() for line in rendered.splitlines()])

    def test_two_threads_never_interleave_their_guarded_output(self):
        import threading
        import time
        lines = []

        def slow(line):
            lines.append(line)
            time.sleep(0.01)
        threads = [threading.Thread(target=untrusted, args=(f"log {n}", slow)) for n in range(4)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        for block in (lines[i:i + 3] for i in range(0, 12, 3)):
            self.assertTrue(block[0].startswith("::stop-commands::"))
            self.assertEqual(block[2], f"::{block[0].split('::')[2]}::")

    def test_flyctl_output_cannot_issue_workflow_commands(self):
        lines = []
        untrusted("::add-mask::x\n::set-output name=a::b", lines.append)
        self.assertTrue(lines[0].startswith("::stop-commands::"))
        self.assertEqual(lines[-1], f"::{lines[0].split('::')[2]}::")


class GitRepo(unittest.TestCase):
    """A clone whose origin is a local bare repository standing in for github.com/cychien/site."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        env = {"GIT_CONFIG_GLOBAL": str(self.tmp / "gitconfig"), "GIT_CONFIG_NOSYSTEM": "1", "GIT_AUTHOR_NAME": "t",
               "GIT_AUTHOR_EMAIL": "t@example.com", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com"}
        (self.tmp / "gitconfig").write_text("")
        patcher = unittest.mock.patch.dict("os.environ", env)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.origin, self.root = self.tmp / "origin.git", self.tmp / "site"
        self.git(self.tmp, "init", "-q", "--bare", "-b", "main", str(self.origin))
        self.git(self.tmp, "init", "-q", "-b", "main", str(self.root))
        self.git(self.root, "remote", "add", "origin", "https://github.com/cychien/site.git")
        self.git(self.root, "config", f"url.{self.origin}.insteadOf", "https://github.com/cychien/site.git")
        self.commit({"README.md": "site\n"})
        self.install = install.Install(self.root)

    def git(self, cwd, *args):
        return subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True, text=True).stdout

    def commit(self, files, branch="main"):
        for rel, body in files.items():
            (self.root / rel).parent.mkdir(parents=True, exist_ok=True)
            (self.root / rel).write_text(body)
        self.git(self.root, "add", "-A")
        self.git(self.root, "commit", "-qm", "change")
        self.git(self.origin, "fetch", "-q", str(self.root), f"+{branch}:{branch}")
        self.git(self.root, "fetch", "-q", "origin")
        self.git(self.root, "remote", "set-head", "origin", "main")

    def args(self, **values):
        return argparse.Namespace(**{"name": None, "org": None, "region": None, "key": [], "origin": [], "gateway": None, **values})

    def gate(self, workflow=None):
        self.commit({".github/land.json": json.dumps({"version": 1, "mode": "gated"}),
                     ".github/workflows/land-policy.yml": workflow if workflow is not None else setup.render_workflow()})


class Status(GitRepo):
    def status(self):
        return install.status(self.install, list_secrets=lambda repo: {"PREVIEW_FLY_TOKEN"})

    def test_names_land_next_and_the_owners_push_of_the_workflow(self):
        install.vendor(self.install, self.args(name="site", org="previews", region="nrt"))
        self.assertEqual(self.status(), (
            "the previews are not on main yet: commit them on a branch, run `make-preview prove`, and open the pull request with "
            "`land next`; when the branch adds or changes .github/workflows/land-preview.yml, the owner pushes it first with "
            "`! git push -u origin <branch>`, since the bot may not push a workflow",))

    def test_lists_what_is_missing_then_nothing_once_installed(self):
        self.gate()
        self.assertIn("run `make-preview vendor`", self.status()[0])
        install.vendor(self.install, self.args(name="site", org="previews", region="nrt"))
        self.assertEqual([line.split(":")[0] for line in self.status()], ["the previews are not on main yet"])
        self.commit({})
        self.assertEqual(self.status(), ())

    def test_a_land_policy_from_before_previews_asks_for_setup(self):
        self.gate(workflow=setup.render_workflow().replace(install.PREVIEWS_POLICY_MARK, "def read_something_else("))
        install.vendor(self.install, self.args(name="site", org="previews", region="nrt"))
        self.commit({})
        self.assertEqual(self.status(), ("land's setup on main predates previews: its policy will not wait for preview/boot, and "
                                         "on a public repository GitHub will not run the preview workflow; the owner runs "
                                         "`skit land setup` here once",))
        self.assertIn(install.PREVIEWS_POLICY_MARK, setup.render_workflow())

    def test_placeholders_are_named(self):
        self.gate()
        install.vendor(self.install, self.args())
        self.assertIn("has no name, preview_org, region yet", self.status()[0])

    def test_each_allowed_test_key_without_its_secret_is_named_with_the_env_file(self):
        self.gate()
        install.vendor(self.install, self.args(name="site", org="previews", region="nrt", key=["STRIPE_KEY", "MAIL_KEY"]))
        self.commit({})
        self.assertEqual(self.status(), (
            "the repository has no PREVIEW_TEST_MAIL_KEY, PREVIEW_TEST_STRIPE_KEY secret, so those services run switched off: the "
            "owner fills .env.preview from .env.preview.example and runs `gh secret set -f .env.preview`",))
        known = {"PREVIEW_FLY_TOKEN", "PREVIEW_TEST_MAIL_KEY", "PREVIEW_TEST_STRIPE_KEY"}
        self.assertEqual(install.status(self.install, list_secrets=lambda repo: known), ())

    def test_a_fly_token_comes_from_the_gateway_or_the_secret(self):
        self.gate()
        install.vendor(self.install, self.args(name="site", org="previews", region="nrt"))
        self.commit({})
        self.assertEqual(install.status(self.install, list_secrets=lambda repo: set()), (
            "no Fly token: repository.json names no gateway and the repository has no PREVIEW_FLY_TOKEN secret; connect this "
            "machine to the gateway (`guard.py gateway connect`) and run `make-preview vendor`",))
        install.vendor(self.install, self.args(gateway="https://gateway.example.com/"))
        self.commit({})
        self.assertEqual(install.status(self.install, list_secrets=lambda repo: set()), ())
        self.assertEqual(json.loads((self.root / install.CONTROL / "repository.json").read_text())["gateway"], "https://gateway.example.com")

    def test_vendor_writes_the_example_env_file_and_ignores_the_real_one(self):
        install.vendor(self.install, self.args(name="site", org="previews", region="nrt"))
        self.assertFalse((self.root / ".env.preview.example").exists())
        (self.root / ".gitignore").write_text("node_modules")
        install.vendor(self.install, self.args(key=["STRIPE_KEY"]))
        example = (self.root / ".env.preview.example").read_text()
        self.assertEqual(example, install.ENV_HEADER + "\n\n# STRIPE_KEY: <where the owner gets a test-mode value>\nPREVIEW_TEST_STRIPE_KEY=\n")
        self.assertEqual((self.root / ".gitignore").read_text(), "node_modules\n.env.preview\n")
        (self.root / ".env.preview.example").write_text(example.replace("<where the owner gets a test-mode value>", "dashboard.stripe.com, test mode")
                                                        .replace("PREVIEW_TEST_STRIPE_KEY=", "PREVIEW_TEST_STRIPE_KEY=sk_test_leaked"))
        install.vendor(self.install, self.args(key=["STRIPE_KEY", "MAIL_KEY"]))
        self.assertEqual((self.root / ".env.preview.example").read_text(), install.ENV_HEADER + (
            "\n\n# MAIL_KEY: <where the owner gets a test-mode value>\nPREVIEW_TEST_MAIL_KEY=\n"
            "\n# STRIPE_KEY: dashboard.stripe.com, test mode\nPREVIEW_TEST_STRIPE_KEY=\n"))
        self.assertEqual((self.root / ".gitignore").read_text(), "node_modules\n.env.preview\n")
        self.git(self.root, "add", "-A")
        (self.root / ".env.preview").write_text("PREVIEW_TEST_STRIPE_KEY=sk_test_1\n")
        self.assertEqual(self.git(self.root, "status", "--porcelain", "--", ".env.preview"), "")

    def test_the_env_file_reads_as_gh_secret_set_reads_it(self):
        path = self.tmp / "env"
        path.write_text("# comment\n\nexport PREVIEW_TEST_A=\"a b\"\nPREVIEW_TEST_B='x=y $HOME #1'\nPREVIEW_TEST_C=\n"
                        "PREVIEW_TEST_D=sk_test_1 # from the dashboard\nPREVIEW_TEST_E=a#b\nPREVIEW_TEST_F='sk_test_2' # dashboard\n"
                        "PREVIEW_TEST_G=\"sk_test_3\" # dashboard\nnot a pair\n")
        self.assertEqual(install.read_env_file(path), {"PREVIEW_TEST_A": "a b", "PREVIEW_TEST_B": "x=y $HOME #1", "PREVIEW_TEST_C": "",
                                                       "PREVIEW_TEST_D": "sk_test_1", "PREVIEW_TEST_E": "a#b",
                                                       "PREVIEW_TEST_F": "sk_test_2", "PREVIEW_TEST_G": "sk_test_3"})
        self.assertEqual(install.read_env_file(self.tmp / "missing"), {})
        for line in ("PREVIEW_TEST_A=sk_$HOME", 'PREVIEW_TEST_A="sk_${X}"', 'PREVIEW_TEST_A="a\\nb"'):
            path.write_text(line + "\n")
            with self.assertRaisesRegex(install.Refused, "env line 1: PREVIEW_TEST_A holds a \\$ or a backslash"):
                install.read_env_file(path)

class Vendor(GitRepo):
    def test_writes_once_and_keeps_the_owners_files(self):
        (self.root / "AGENTS.md").write_text("# Site\n\nOwn rules.\n")
        first = install.vendor(self.install, self.args(name="site", org="previews", region="nrt", key=["B", "A"]))
        self.assertIn(Path(".preview/control/conventions.py"), first)
        self.assertIn(Path(".preview/Caddyfile"), first)
        (self.root / ".preview" / "app.json").write_text('{"mine": true}')
        self.assertEqual(install.vendor(self.install, self.args()), ())
        self.assertEqual((self.root / ".preview" / "app.json").read_text(), '{"mine": true}')
        config = json.loads((self.root / ".preview" / "control" / "repository.json").read_text())
        self.assertEqual((config["name"], config["runtime_test_keys"]), ("site", ["A", "B"]))
        agents = (self.root / "AGENTS.md").read_text()
        self.assertTrue(agents.startswith("# Site\n\nOwn rules.\n\n" + install.RULE_START))
        self.assertEqual(agents.count(install.RULE_START), 1)

    def test_an_edited_control_script_is_written_back(self):
        install.vendor(self.install, self.args(name="site", org="previews", region="nrt"))
        (self.root / ".preview" / "control" / "deploy.py").write_text("tampered")
        self.assertEqual(install.vendor(self.install, self.args()), (Path(".preview/control/deploy.py"),))

    def test_the_rule_is_replaced_in_place(self):
        old = f"# Site\n\n{install.RULE_START}\nold rule\n{install.RULE_END}\n\n## After\n"
        self.assertEqual(install.with_rule(old), f"# Site\n\n{install.RULE_START}\n{install.RULE}\n{install.RULE_END}\n\n## After\n")


FAKE_BROWSER = """
import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[5])
import contracts, preview_request
plan, released = contracts.plan_from_json(sys.argv[6]), contracts.result_from_json(sys.argv[7])
Path(sys.argv[8], "plan.json").write_text(json.dumps({"session": plan.request.session}))
named = tuple(contracts.Screenshot(s.path, s.path, contracts.PurePosixPath(f"shot-{i}.png"))
              for i, s in enumerate(preview_request.shots_of(plan.request), 1))
print(contracts.evidence_json(contracts.Evidence(released.revision, released.landing_url(plan.request), named, ())))
"""


class Prove(GitRepo):
    """prove runs the repository's own vendored code on the staged tree, hands the browser the request it was given,
    destroys what it created, and records the tree only when it passed."""

    def setUp(self):
        super().setUp()
        self.gate()
        install.vendor(self.install, self.args(name="site", org="previews", region="nrt"))
        self.git(self.root, "add", "-A")
        waited = unittest.mock.patch.object(health, "wait_ready")
        waited.start()
        self.addCleanup(waited.stop)
        script = self.tmp / "browser.py"
        script.write_text(FAKE_BROWSER)
        self.browser = [sys.executable, str(script)]
        home = unittest.mock.patch.dict("os.environ", {"MAKE_PREVIEW_HOME": str(self.tmp / "home")})
        home.start()
        self.addCleanup(home.stop)
        self.lock_file = self.tmp / "home" / "locks" / "previews.lock"

    def hold(self, holder: str):
        self.lock_file.parent.mkdir(parents=True, exist_ok=True)
        held = self.lock_file.open("a+")
        self.addCleanup(held.close)
        fcntl.flock(held, fcntl.LOCK_EX)
        held.write(holder + "\n")
        held.flush()
        return held

    def in_thread(self, said: list, fly) -> tuple[threading.Thread, dict, threading.Event]:
        outcome, spoke = {}, threading.Event()

        def say(line):
            said.append(line)
            spoke.set()

        def run():
            try:
                outcome["proof"] = install.prove(self.install, [["/"]], self.tmp / "shots", say, fly=fly,
                                                 browser=self.browser)
            except install.Refused as e:
                outcome["refused"] = str(e)
        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        return thread, outcome, spoke

    def test_a_second_prove_on_the_organization_waits_for_the_first_then_proves(self):
        held = self.hold("/work/tallyo (pid 4242, the tree 0123456789ab, since 10:00:00)")
        fly, said = FakeFly({"site-images"}), []
        thread, outcome, spoke = self.in_thread(said, fly)
        self.assertTrue(spoke.wait(30))
        self.assertTrue(thread.is_alive())
        self.assertEqual(said, ["waiting for the prove of /work/tallyo (pid 4242, the tree 0123456789ab, since 10:00:00) on "
                                "the Fly organization previews, which has one remote builder"])
        self.assertEqual(fly.calls, [])
        fcntl.flock(held, fcntl.LOCK_UN)
        thread.join(30)
        self.assertEqual(outcome["proof"].failures, ())
        self.assertEqual(said[1], "that prove ended; proving now")

    def test_the_command_says_it_waits_while_it_waits_even_into_a_pipe(self):
        self.hold("/work/tallyo (pid 4242, the tree 0123456789ab, since 10:00:00)")
        waiting = subprocess.Popen([sys.executable, str(Path(install.__file__)), "prove"], cwd=self.root, text=True,
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                   env={**os.environ, "FLY_API_TOKEN": "fly-token", "FLYCTL": "false"})
        self.addCleanup(waiting.wait)
        self.addCleanup(waiting.kill)
        self.addCleanup(waiting.stdout.close)
        deadline = threading.Timer(30, waiting.kill)
        deadline.start()
        self.addCleanup(deadline.cancel)
        self.assertEqual(waiting.stdout.readline(), "waiting for the prove of /work/tallyo (pid 4242, the tree 0123456789ab, "
                                                    "since 10:00:00) on the Fly organization previews, which has one remote builder\n")
        self.assertIsNone(waiting.poll())

    def test_a_prove_names_itself_while_it_holds_the_turn_and_clears_it_after(self):
        lock_file = self.lock_file

        class Peeking(FakeFly):
            def apps(self, org):
                self.holder = lock_file.read_text()
                return super().apps(org)
        fly = Peeking({"site-images"})
        install.prove(self.install, [["/"]], self.tmp / "shots", lambda line: None, fly=fly, browser=self.browser)
        tree = self.git(self.root, "write-tree").strip()
        self.assertRegex(fly.holder, rf"^{self.root} \(pid [0-9]+, the tree {tree[:12]}, since [0-9]{{2}}:[0-9]{{2}}:[0-9]{{2}}\)\n$")
        self.assertEqual(lock_file.read_text(), "")

    def test_a_killed_prove_leaves_no_turn_behind(self):
        self.lock_file.parent.mkdir(parents=True)
        holder = subprocess.Popen([sys.executable, "-c", "import fcntl, sys, time\nf = open(sys.argv[1], 'a+')\n"
                                   "fcntl.flock(f, fcntl.LOCK_EX)\nprint('held', flush=True)\ntime.sleep(60)",
                                   str(self.lock_file)], stdout=subprocess.PIPE, text=True)
        self.assertEqual(holder.stdout.readline(), "held\n")
        holder.kill()
        holder.wait()
        holder.stdout.close()
        said = []
        install.prove(self.install, [["/"]], self.tmp / "shots", said.append, fly=FakeFly({"site-images"}), browser=self.browser)
        self.assertFalse([line for line in said if line.startswith("waiting")])

    def test_a_failed_proof_frees_the_turn(self):
        with self.assertRaisesRegex(install.Refused, "failed at build"):
            install.prove(self.install, [["/"]], self.tmp / "shots", lambda line: None,
                          fly=FakeFly({"site-images"}, failing={"build"}), browser=self.browser)
        with self.lock_file.open("a+") as free:
            fcntl.flock(free, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_a_refusal_before_any_fly_call_never_waits_for_the_turn(self):
        self.hold("/work/tallyo (pid 4242, the tree 0123456789ab, since 10:00:00)")
        (self.root / install.WORKFLOW).write_text("drifted")
        said = []
        thread, outcome, _ = self.in_thread(said, FakeFly({"site-images"}))
        thread.join(30)
        self.assertFalse(thread.is_alive())
        self.assertIn("not the current copy", outcome["refused"])
        self.assertEqual(said, [])

    def declare_stripe(self):
        config = self.root / install.CONTROL / "repository.json"
        config.write_text(json.dumps({**json.loads(config.read_text()), "runtime_test_keys": ["STRIPE_KEY"]}))
        app = self.root / ".preview" / "app.json"
        declared = json.loads(app.read_text())
        declared["targets"][0]["environment"] = {"STRIPE": {"test_key": "STRIPE_KEY"}}
        app.write_text(json.dumps(declared))
        self.git(self.root, "add", "-A")

    def test_a_live_value_in_env_preview_is_refused_without_waiting_for_the_turn(self):
        self.hold("/work/tallyo (pid 4242, the tree 0123456789ab, since 10:00:00)")
        self.declare_stripe()
        (self.root / ".env.preview").write_text("PREVIEW_TEST_STRIPE_KEY=sk_live_1\n")
        said, fly = [], FakeFly({"site-images"})
        thread, outcome, _ = self.in_thread(said, fly)
        thread.join(30)
        self.assertFalse(thread.is_alive())
        self.assertEqual(outcome["refused"], ".env.preview: PREVIEW_TEST_STRIPE_KEY looks like a live key; a preview takes a "
                                             "test-mode key or none")
        self.assertEqual((said, fly.calls), ([], []))

    def test_a_waiter_names_itself_before_it_says_it_proves(self):
        held = self.hold("/work/killed (pid 1, the tree 0123456789ab, since 09:00:00)")
        lock_file, seen, spoke = self.lock_file, [], threading.Event()

        def say(line):
            spoke.set()
            if line == "that prove ended; proving now":
                seen.append(lock_file.read_text())
        thread = threading.Thread(target=lambda: install.prove(self.install, [["/"]], self.tmp / "shots", say,
                                                               fly=FakeFly({"site-images"}), browser=self.browser), daemon=True)
        thread.start()
        self.assertTrue(spoke.wait(30))
        fcntl.flock(held, fcntl.LOCK_UN)
        thread.join(30)
        self.assertRegex(seen[0], rf"^{self.root} \(pid [0-9]+,")

    def test_a_waiter_that_cannot_say_it_proves_clears_its_name(self):
        held = self.hold("/work/tallyo (pid 4242, the tree 0123456789ab, since 10:00:00)")
        spoke, outcome = threading.Event(), {}

        def say(line):
            spoke.set()
            if line == "that prove ended; proving now":
                raise BrokenPipeError

        def run():
            try:
                install.prove(self.install, [["/"]], self.tmp / "shots", say, fly=FakeFly({"site-images"}), browser=self.browser)
            except BrokenPipeError:
                outcome["broken"] = True
        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        self.assertTrue(spoke.wait(30))
        fcntl.flock(held, fcntl.LOCK_UN)
        thread.join(30)
        self.assertEqual((outcome, self.lock_file.read_text()), ({"broken": True}, ""))

    def test_a_passing_proof_photographs_the_staged_tree_and_destroys_its_apps(self):
        fly, said = FakeFly({"site-images"}), []
        proof = install.prove(self.install, [["/"], ["/pricing", "#plans"]], self.tmp / "shots", said.append, fly=fly,
                              browser=self.browser)
        tree = self.git(self.root, "write-tree").strip()
        self.assertEqual((proof.staged_tree, proof.failures), (tree, ()))
        self.assertEqual([p.name for p in proof.screenshots], ["shot-1.png", "shot-2.png"])
        app = [c[1] for c in fly.calls if c[0] == "create"][-1]
        self.assertRegex(app, r"^site-pr-9[0-9]{8}$")
        self.assertIn(("destroy", app), fly.calls)

    def test_a_proof_with_no_shot_still_deploys_and_photographs_the_smoke_pages(self):
        fly = FakeFly({"site-images"})
        proof = install.prove(self.install, [], self.tmp / "shots", lambda line: None, fly=fly, browser=self.browser)
        self.assertEqual(proof.failures, ())
        self.assertTrue(any(c[0] == "create" for c in fly.calls))
        self.assertTrue(any(c[:1] == ("deploy",) for c in fly.calls))

    def test_a_failed_release_still_destroys(self):
        fly = FakeFly({"site-images"}, failing={"build"})
        with self.assertRaisesRegex(install.Refused, "failed at build"):
            install.prove(self.install, [["/"]], self.tmp / "shots", lambda line: None,
                          fly=fly, browser=self.browser)
        destroyed = [name for kind, name in (c[:2] for c in fly.calls) if kind == "destroy"]
        self.assertEqual(len(destroyed), 1)
        self.assertRegex(destroyed[0], r"^site-pr-9[0-9]{8}$")

    def test_an_app_left_on_fly_fails_the_proof(self):
        fly = FakeFly({"site-images"})
        fly.destroy = lambda name: False
        with self.assertRaisesRegex(install.Refused, r"left site-pr-9[0-9]{8} on Fly"):
            install.prove(self.install, [["/"]], self.tmp / "shots", lambda line: None, fly=fly, browser=self.browser)

    def test_a_staged_copy_that_differs_is_refused(self):
        workflow = self.root / install.WORKFLOW
        good = workflow.read_text()
        workflow.write_text("broken")
        self.git(self.root, "add", "-A")
        workflow.write_text(good)
        with self.assertRaisesRegex(install.Refused, "land-preview.yml"):
            install.prove(self.install, [["/"]], self.tmp / "shots", fly=FakeFly())

    def test_a_number_whose_app_exists_is_never_used(self):
        fly = FakeFly({"site-images", "site-pr-900000007"}, failing={"build"})
        numbers = iter([7, 8])
        with unittest.mock.patch.object(install.secrets, "randbelow", lambda n: next(numbers)):
            with self.assertRaises(install.Refused):
                install.prove(self.install, [["/"]], self.tmp / "shots", lambda line: None, fly=fly, browser=self.browser)
        self.assertEqual([c for c in fly.calls if c[0] == "destroy"], [("destroy", "site-pr-900000008")])
        self.assertIn("site-pr-900000007", fly.known)

    def test_an_unstaged_repository_config_is_refused(self):
        config = self.root / install.CONTROL / "repository.json"
        config.write_text(config.read_text().replace('"site"', '"web"'))
        with self.assertRaisesRegex(install.Refused, "differs from its staged copy"):
            install.prove(self.install, [["/"]], self.tmp / "shots", fly=FakeFly())

    def test_a_stale_vendored_file_is_refused(self):
        (self.root / ".preview" / "control" / "deploy.py").write_text("tampered")
        with self.assertRaisesRegex(install.Refused, "not the current copy"):
            install.prove(self.install, [["/"]], self.tmp / "shots", fly=FakeFly())

    def test_a_test_key_runs_with_its_env_preview_value_or_switched_off(self):
        self.declare_stripe()
        said = []
        install.prove(self.install, [["/"]], self.tmp / "shots", said.append, fly=FakeFly({"site-images"}), browser=self.browser, env={})
        self.assertIn("switched off for want of a value in .env.preview: PREVIEW_TEST_STRIPE_KEY", said)
        (self.root / ".env.preview").write_text("# test mode\nexport PREVIEW_TEST_STRIPE_KEY='sk_test_1'\n")
        fly, said = FakeFly({"site-images"}), []
        install.prove(self.install, [["/"]], self.tmp / "shots", said.append, fly=fly, browser=self.browser, env={})
        self.assertFalse([line for line in said if "switched off" in line])
        self.assertIn("STRIPE=sk_test_1", [arg for call in fly.calls for arg in call])

    def test_a_signed_out_proof_photographs_signed_out(self):
        fly = FakeFly({"site-images"})
        install.prove(self.install, [["/sign-in"]], self.tmp / "shots", lambda line: None, fly=fly, browser=self.browser,
                      signed_out=True)
        self.assertEqual(json.loads((self.tmp / "shots" / "plan.json").read_text())["session"], "signed-out")


if __name__ == "__main__":
    unittest.main()
