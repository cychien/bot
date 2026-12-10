"""land preview enable installs the branch make-preview proved, the secrets its previews need, and preview/boot, through
setup's machinery; land setup itself puts the gate on alone."""
import base64
import dataclasses
import hashlib
import io
import json
import os
import pathlib
import subprocess
import sys
import types
import unittest
import unittest.mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from test_land import CONFIGURED, FakeGh, as_github_returns, found  # noqa: E402
from test_make_preview import GitRepo, install  # noqa: E402

import land  # noqa: E402
from land_lib import model, policy, preview, preview_agent, setup, setup_previews, siblings  # noqa: E402

WORKFLOW = (install.ASSETS / install.WORKFLOW).read_bytes()


def blob_sha(data: bytes) -> str:
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def carrying(entries=None, secrets=("PREVIEW_FLY_TOKEN",), value=lambda name: f"value of {name}"):
    files = entries or {policy.PREVIEW_WORKFLOW_PATH: WORKFLOW, ".preview/app.json": b'{"targets": []}\n', "old.txt": None}
    return setup_previews.Previews(
        "previews", tuple(setup_previews.Entry(path, "100644", blob_sha(data) if data is not None else None) for path, data in files.items()),
        tuple((blob_sha(data), data) for data in files.values() if data is not None), "previews", tuple(secrets), value)


class CarryingGh(FakeGh):
    """FakeGh that stores blobs and secrets."""

    def __init__(self, f, **kwargs):
        super().__init__(f, **kwargs)
        self.secrets = []

    def call(self, method, path, body=None, accept=None, version=None):
        if path.endswith("git/blobs"):
            self.calls.append((method, path, body))
            return 201, {"sha": blob_sha(base64.b64decode(body["content"]))}
        return super().call(method, path, body, accept, version)

    def secret(self, repo, name, value):
        self.calls.append(("SECRET", name, None))
        self.secrets.append((name, value))


class Gather(GitRepo):
    """setup_previews.gather over a real clone whose origin stands in for GitHub."""

    def proved(self, files=None):
        install.vendor(self.install, self.args(name="site", org="previews", region="nrt"))
        self.git(self.root, "checkout", "-q", "-b", "previews")
        for rel, body in (files or {}).items():
            (self.root / rel).write_text(body)
        self.git(self.root, "add", "-A")
        self.git(self.root, "commit", "-qm", "previews")
        tree = self.git(self.root, "rev-parse", "HEAD^{tree}").strip()
        (install.common_dir(self.root) / install.PROOF).write_text(json.dumps({"tree": tree}))
        self.git(self.root, "checkout", "-q", "main")

    def on_main(self, files):
        self.commit(files)

    def found(self, **changes):
        head = self.git(self.root, "rev-parse", "origin/main").strip()
        return found(**{"repo": model.Repo("cychien", "site"), "head": head, "secrets": frozenset({"PREVIEW_FLY_TOKEN"}), **changes})

    def gather(self, f=None, env=None, run=None):
        return setup_previews.gather(self.root, f or self.found(), install, env or {}, run or self.no_command)

    def no_command(self, argv, **kwargs):
        raise AssertionError(f"ran {argv}")

    def test_the_proved_branch_lands_as_a_merge_onto_the_moved_default_branch_makes_it(self):
        self.proved()
        self.on_main({"README.md": "moved on\n"})
        gathered = self.gather()
        self.assertEqual((gathered.refusals, gathered.notes), ((), ()))
        previews = gathered.previews
        paths = {e.path for e in previews.entries}
        self.assertEqual(previews.branch, "previews")
        self.assertIn(policy.PREVIEW_WORKFLOW_PATH, paths)
        self.assertIn(".preview/control/repository.json", paths)
        self.assertNotIn("README.md", paths)
        for e in previews.entries:
            self.assertEqual(blob_sha(previews.content(e.sha)), e.sha)
        self.assertEqual((previews.org, previews.secrets), ("previews", ("PREVIEW_FLY_TOKEN",)))

    def test_a_branch_whose_changes_the_default_branch_holds_carries_nothing_even_after_a_squash(self):
        self.proved()
        self.git(self.root, "checkout", "-q", "previews", "--", ".")
        self.on_main({})
        gathered = self.gather(self.found(workflows=((policy.PREVIEW_WORKFLOW_PATH, WORKFLOW.decode()),)))
        self.assertEqual(gathered.refusals, ())
        self.assertEqual((gathered.previews.branch, gathered.previews.entries), (None, ()))
        self.assertEqual(gathered.previews.secrets, ("PREVIEW_FLY_TOKEN",))

    def test_the_secrets_follow_the_merged_repository_json_and_a_later_round_carries_nothing(self):
        install.vendor(self.install, self.args(name="site", org="previews", region="nrt"))
        self.on_main({})
        self.git(self.root, "checkout", "-q", "-b", "previews")
        self.commit({"app.txt": "the app's side\n"}, branch="previews")
        tree = self.git(self.root, "rev-parse", "HEAD^{tree}").strip()
        (install.common_dir(self.root) / install.PROOF).write_text(json.dumps({"tree": tree}))
        self.git(self.root, "checkout", "-q", "main")
        path = self.root / ".preview/control/repository.json"
        self.on_main({".preview/control/repository.json": json.dumps({**json.loads(path.read_text()), "preview_org": "moved-org"})})
        gathered = self.gather(self.found(workflows=((policy.PREVIEW_WORKFLOW_PATH, WORKFLOW.decode()),)))
        self.assertEqual(gathered.refusals, ())
        self.assertEqual([e.path for e in gathered.previews.entries], ["app.txt"])
        self.assertEqual(gathered.previews.org, "moved-org")
        later = setup_previews.gather(self.root, self.found(), install, {}, self.no_command, carry=False)
        self.assertEqual((later.previews, later.notes), (None, ()))

    def test_a_conflict_with_the_default_branch_refuses_with_what_to_do(self):
        self.proved({"README.md": "the branch's words\n"})
        self.on_main({"README.md": "main's words\n"})
        gathered = self.gather()
        self.assertIsNone(gathered.previews)
        self.assertEqual(gathered.refusals, ("previews conflicts with main at README.md: merge main into it, prove it again, and run "
                                             "`skit land preview enable` again",))

    def test_an_origin_behind_github_refuses(self):
        self.proved()
        gathered = self.gather(self.found(head="f" * 40))
        self.assertIn("but GitHub's main is at ffffffffffff: run it again", gathered.refusals[0])

    def test_without_a_proved_branch_only_the_gate_is_set_up_and_make_preview_is_named(self):
        gathered = self.gather()
        self.assertIsNone(gathered.previews)
        self.assertEqual(gathered.notes, ("no proved branch: `skit land preview enable` starts an agent that makes one",))
        self.proved()
        self.git(self.root, "checkout", "-q", "previews")
        self.commit({"x.txt": "after the proof\n"}, branch="previews")
        self.git(self.root, "checkout", "-q", "main")
        self.assertIn("is no branch's head: commit it, or prove the branch again", self.gather().notes[0])
        self.assertEqual(setup_previews.gather(self.root, self.found(), None, {}).notes, ())

    def test_a_missing_token_needs_a_flyctl_login_before_anything_changes(self):
        self.proved()
        logged_out = lambda argv, **kwargs: subprocess.CompletedProcess(argv, 1, "", "")
        gathered = self.gather(self.found(secrets=frozenset()), run=logged_out)
        self.assertEqual(gathered.refusals, ("flyctl is not logged in: run `fly auth login`, or set PREVIEW_FLY_TOKEN",))
        self.assertEqual(self.gather(self.found(secrets=frozenset()), env={"PREVIEW_FLY_TOKEN": "FlyV1 x"}).refusals, ())
        unlisted = self.gather(self.found(secrets=None))
        self.assertIn("GitHub would not list the repository's Actions secrets", unlisted.notes[0])
        self.assertEqual(setup_previews.secrets_to_store(self.found(secrets=None), unlisted.previews), ())
        with self.assertRaisesRegex(setup_previews.SecretError, "flyctl could not create a token of previews"):
            gathered.previews.value("PREVIEW_FLY_TOKEN")

    def test_test_values_the_owner_entered_are_stored_again_and_checked(self):
        self.proved()
        held = self.found(secrets=frozenset({"PREVIEW_FLY_TOKEN", "PREVIEW_TEST_VALUES"}))
        path = self.root / ".preview/control/repository.json"
        self.git(self.root, "checkout", "-q", "previews")
        self.commit({".preview/control/repository.json": json.dumps({**json.loads(path.read_text()), "runtime_test_keys": ["STRIPE_KEY"]})},
                    branch="previews")
        tree = self.git(self.root, "rev-parse", "HEAD^{tree}").strip()
        (install.common_dir(self.root) / install.PROOF).write_text(json.dumps({"tree": tree}))
        self.git(self.root, "checkout", "-q", "main")
        kept = setup_previews.gather(self.root, held, install, {}, self.no_command)
        self.assertEqual(setup_previews.secrets_to_store(held, kept.previews), ())
        entered = setup_previews.gather(self.root, held, install, {"PREVIEW_TEST_VALUES": '{"STRIPE_KEY": "sk_live_x"}'},
                                        self.no_command, store=frozenset({"PREVIEW_TEST_VALUES"}))
        self.assertEqual(setup_previews.secrets_to_store(held, entered.previews), ("PREVIEW_TEST_VALUES",))
        self.assertIn("STRIPE_KEY looks like a live key", entered.refusals[0])

    def test_entered_values_are_checked_against_the_branch_that_declares_them_never_main_before_the_agent(self):
        install.vendor(self.install, self.args(name="site", org="previews", region="nrt", key=["A_KEY"]))
        self.on_main({})
        values = {"PREVIEW_TEST_VALUES": '{"A_KEY": "a", "B_KEY": "b"}'}
        on = self.found(workflows=((policy.PREVIEW_WORKFLOW_PATH, WORKFLOW.decode()),))
        before = setup_previews.gather(self.root, on, install, values, self.no_command, store=frozenset({"PREVIEW_TEST_VALUES"}))
        self.assertEqual((before.refusals, before.previews.branch), ((), None))
        unentered = setup_previews.gather(self.root, on, install, values, self.no_command)
        self.assertIn("B_KEY", unentered.refusals[0])
        path = self.root / ".preview/control/repository.json"
        self.git(self.root, "checkout", "-q", "-b", "previews")
        self.commit({".preview/control/repository.json": json.dumps({**json.loads(path.read_text()), "runtime_test_keys": ["A_KEY", "B_KEY"]})},
                    branch="previews")
        tree = self.git(self.root, "rev-parse", "HEAD^{tree}").strip()
        (install.common_dir(self.root) / install.PROOF).write_text(json.dumps({"tree": tree}))
        self.git(self.root, "checkout", "-q", "main")
        waiting = setup_previews.gather(self.root, self.found(), install, values, self.no_command, store=frozenset({"PREVIEW_TEST_VALUES"}))
        self.assertEqual((waiting.refusals, waiting.previews.branch), ((), "previews"))
        self.assertEqual(waiting.previews.commit, self.git(self.root, "rev-parse", "previews").strip())
        live = setup_previews.gather(self.root, self.found(), install, {"PREVIEW_TEST_VALUES": '{"A_KEY": "sk_live_x"}'}, self.no_command,
                                     store=frozenset({"PREVIEW_TEST_VALUES"}))
        self.assertIn("looks like a live key", live.refusals[0])

    def test_a_commit_the_checkout_lacks_is_named_not_read_as_a_conflict(self):
        self.proved()
        with self.assertRaisesRegex(setup_previews.GitError, "^ffffffffffff is not in this checkout: fetch origin"):
            setup_previews.carried(self.root, "main", "f" * 40, "previews", self.git(self.root, "rev-parse", "previews").strip())

    def test_land_finds_make_preview_beside_it_and_ignores_one_older_than_it(self):
        found_module = siblings.make_preview()
        for name in siblings.MAKE_PREVIEW_API:
            self.assertTrue(callable(getattr(found_module, name)), name)
        with unittest.mock.patch.dict(sys.modules, {"make_preview_install": types.SimpleNamespace(proved_branch=None)}):
            self.assertIsNone(siblings.make_preview())


GATED = dict(config_text=setup.with_boot_check(CONFIGURED).to_text(), direct_push=False)


class Carry(unittest.TestCase):
    """setup.diff and apply with the previews in hand."""

    def gated(self, want, **changes):
        live = setup.desired(CONFIGURED)
        return found(**{"config_text": CONFIGURED.to_text(), "workflows": found().workflows + live.files[:2], "actions": want.actions,
                        "ruleset": as_github_returns(live.ruleset), "direct_push": False, "labels": want.labels,
                        "secrets": frozenset({"PREVIEW_FLY_TOKEN"}), **changes})

    def test_a_new_repository_gets_gate_and_previews_in_one_commit_then_the_token_then_a_ruleset_requiring_boot(self):
        f = found(secrets=frozenset())
        previews, config = carrying(), setup.with_boot_check(CONFIGURED)
        self.assertFalse(setup.boot_waits(f, config, previews))
        want = setup.desired(config, previews, setup.boot_waits(f, config, previews))
        self.assertEqual(setup.audit(f, want).refusals, ())
        changes = setup.diff(f, want)
        self.assertEqual([c.what for c in changes], ["actions", "events", "label", "label", "label", "files", "ruleset", "secrets"])
        self.assertIn("the previews from previews (3 files)", changes[5].summary)
        self.assertIn(".github/workflows/land-preview.yml", changes[1].summary)
        self.assertEqual(changes[7], setup.Change("secrets", "store PREVIEW_FLY_TOKEN: a new token of the Fly organization previews "
                                                             "from your flyctl login, or PREVIEW_FLY_TOKEN"))
        self.assertEqual(setup.follows(f, want), ())
        gh = CarryingGh(f)
        setup.apply(gh, f, want, changes, say=lambda line: None)
        kinds = [path.split("/")[-1] if method != "SECRET" else "secret" for method, path, _ in gh.calls if method in ("POST", "SECRET", "PATCH")]
        self.assertEqual(kinds[kinds.index("blobs"):kinds.index("main") + 1],
                         ["blobs", "blobs", "trees", "commits", "main"])
        self.assertEqual(kinds[-2:], ["rulesets", "secret"])
        tree = next(body for method, path, body in gh.calls if path.endswith("git/trees"))["tree"]
        self.assertEqual([(e["path"], e.get("sha")) for e in tree[:3]], [(e.path, e.sha) for e in previews.entries])
        self.assertEqual([e["path"] for e in tree[3:]], [path for path, _ in want.files])
        commit = next(body for method, path, body in gh.calls if path.endswith("git/commits") and method == "POST")
        self.assertEqual(commit["message"], "ci(land): install the land/policy gate")
        self.assertEqual(gh.secrets, [("PREVIEW_FLY_TOKEN", "value of PREVIEW_FLY_TOKEN")])
        rules = next(body for method, path, body in gh.calls if path.endswith("/rulesets") and method == "POST")["rules"]
        checks = next(r for r in rules if r["type"] == "required_status_checks")["parameters"]["required_status_checks"]
        self.assertIn({"context": "preview/boot", "integration_id": 15368}, checks)

    def test_a_gated_repository_gets_them_in_its_setup_pull_request_and_boot_follows_the_merge(self):
        previews, config = carrying(), setup.with_boot_check(CONFIGURED)
        want = setup.desired(config, previews, True)
        f = self.gated(want)
        self.assertTrue(setup.boot_waits(f, config, previews))
        self.assertEqual(setup.audit(f, want).refusals, ())
        self.assertNotIn("preview/boot", json.dumps(want.ruleset))
        self.assertEqual(setup.follows(f, want), ("preview/boot as a required check",))
        changes = setup.diff(f, want)
        self.assertEqual([c.what for c in changes], ["events", "setup-pr"])
        self.assertEqual(changes[1].summary, "open a pull request from land/setup with .github/land.json and the previews from "
                                             "previews (3 files), auto-merge armed")
        self.assertIn("The command waits for its pull request to merge, then changes preview/boot as a required check.",
                      setup.report(f, want, changes, setup.audit(f, want)))
        gh = CarryingGh(f)
        setup.apply(gh, f, want, changes, say=lambda line: None)
        opened = next(body for method, path, body in gh.calls if path.endswith("/pulls") and method == "POST")
        self.assertEqual(opened["title"], "ci(preview): install the previews from previews")
        self.assertIn("The owner ran `skit land preview enable`, which installs `previews`", opened["body"])
        commit = next(body for method, path, body in gh.calls if path.endswith("git/commits") and method == "POST")
        self.assertEqual(commit["message"], "ci(preview): install the previews from previews")
        self.assertIn("<!-- land:preview-request v1 ", opened["body"])
        self.assertEqual(gh.secrets, [])
        tree = tuple((path, mode, sha) for path, (mode, sha) in setup.expected_tree(f, want).items())
        self.assertIn((".preview/app.json", "100644", previews.entries[1].sha), tree)
        pr = setup.SetupPR(3, "https://github.com/x/pull/3", "PR_x", tuple(want.files), armed=True, tree=tree, parent=f.head)
        self.assertEqual([c.what for c in setup.diff(dataclasses.replace(f, setup_pr=pr), want)], ["events"])
        behind = dataclasses.replace(f, setup_pr=dataclasses.replace(pr, tree=tuple(t for t in tree if t[0] != ".preview/app.json")))
        changes = setup.diff(behind, want)
        self.assertEqual([c.summary for c in changes if c.what == "setup-pr"],
                         ["update https://github.com/x/pull/3 with .github/land.json and the previews from previews (3 files)"])
        gh = CarryingGh(behind)
        self.assertEqual(setup.apply(gh, behind, want, changes, say=lambda line: None), behind.setup_pr)
        self.assertTrue(any(path.endswith("git/commits") and method == "POST" for method, path, _ in gh.calls))
        skipped = setup.desired(config)
        self.assertEqual([c.what for c in setup.diff(dataclasses.replace(f, setup_pr=pr), skipped) if c.what == "setup-pr"], ["setup-pr"])

    def test_the_audit_reads_the_workflows_as_the_carried_previews_leave_them(self):
        config = setup.with_boot_check(CONFIGURED)
        f = self.gated(setup.desired(config))
        forger = b"name: x\non: pull_request\npermissions:\n  checks: write\njobs:\n  a:\n    runs-on: x\n"
        refusals = setup.audit(f, setup.desired(config, carrying({policy.PREVIEW_WORKFLOW_PATH: WORKFLOW, ".github/workflows/x.yml": forger}), True)).refusals
        self.assertTrue(any(r.startswith(".github/workflows/x.yml") for r in refusals), refusals)
        present = dataclasses.replace(f, workflows=f.workflows + ((policy.PREVIEW_WORKFLOW_PATH, WORKFLOW.decode()),))
        dropped = setup.audit(present, setup.desired(config, carrying({policy.PREVIEW_WORKFLOW_PATH: None, "a.txt": b"a"}))).refusals
        self.assertIn("`preview/boot` is required, but .github/workflows/land-preview.yml is not on main", " ".join(dropped))
        forging = (".github/workflows/x.yml", forger.decode().replace("on: pull_request", "on: pull_request_target"))
        on_main = dataclasses.replace(f, workflows=f.workflows + (forging,))
        deleted = setup.audit(on_main, setup.desired(config, carrying({policy.PREVIEW_WORKFLOW_PATH: WORKFLOW, ".github/workflows/x.yml": None}), True))
        self.assertTrue(any(r.startswith(".github/workflows/x.yml") for r in deleted.refusals), deleted.refusals)
        broken = setup.audit(f, setup.desired(config, carrying({policy.PREVIEW_WORKFLOW_PATH: b"name: x\njobs: [\n"}), True)).refusals
        self.assertTrue(any(r.startswith("cannot read .github/workflows/land-preview.yml") for r in broken), broken)

    def test_boot_waits_only_for_a_pull_request_and_never_drops_a_required_boot(self):
        config, previews = setup.with_boot_check(CONFIGURED), carrying()
        f = self.gated(setup.desired(config))
        self.assertTrue(setup.boot_waits(f, config, previews))
        pr = setup.SetupPR(3, "https://github.com/x/pull/3", "PR_x", (), armed=True)
        self.assertTrue(setup.boot_waits(dataclasses.replace(f, direct_push=True, setup_pr=pr), config, previews))
        self.assertFalse(setup.boot_waits(dataclasses.replace(f, direct_push=True), config, previews))
        required = dataclasses.replace(f, ruleset=as_github_returns(setup.ruleset(config)))
        self.assertFalse(setup.boot_waits(required, config, previews))
        disabled = dataclasses.replace(f, ruleset={**as_github_returns(setup.ruleset(config)), "enforcement": "disabled"})
        self.assertTrue(setup.boot_waits(disabled, config, previews))

    def test_once_merged_the_ruleset_requires_boot_and_a_repository_with_its_secret_stores_none(self):
        config = setup.with_boot_check(CONFIGURED)
        landed = dataclasses.replace(carrying(), branch=None, entries=(), contents=())
        merged = found(**{**GATED, "workflows": found().workflows + setup.desired(config).files[:2] + ((policy.PREVIEW_WORKFLOW_PATH, WORKFLOW.decode()),),
                          "ruleset": as_github_returns(setup.desired(CONFIGURED).ruleset), "labels": setup.LABELS,
                          "actions": setup.ACTIONS, "secrets": frozenset({"PREVIEW_FLY_TOKEN"})})
        self.assertFalse(setup.boot_waits(merged, config, landed))
        want = setup.desired(config, landed)
        self.assertEqual([c.what for c in setup.diff(merged, want)], ["events", "ruleset"])
        self.assertEqual(setup.diff(merged, want)[1].summary, "update ruleset land: required checks: land/policy (GitHub Actions), "
                                                              "test -> land/policy (GitHub Actions), preview/boot (GitHub Actions), test")


SETUP_ARGS = dict(repo="cychien/land-sandbox", design=None, content=None, check=None, reviewer=None, apply=True, previews=False,
                  key=None, org=None, name=None, region=None)


def gated_found(**changes):
    return Carry().gated(setup.desired(CONFIGURED), **changes)


def plan_of(previews_by_round):
    """A plan for land._converge that builds what preview enable builds, from the previews each round gathers."""
    def plan(f, round_):
        config = setup.with_boot_check(model.RepoConfig.from_text(f.config_text))
        previews = previews_by_round[round_]
        want = setup.desired(config, previews, setup.boot_waits(f, config, previews))
        return want, setup.diff(f, want), setup.audit(f, want)
    return plan


class Setup(unittest.TestCase):
    """land setup puts the gate on alone: it never gathers previews, and requires preview/boot while the workflow is on."""

    def test_setup_carries_nothing_and_requires_boot_only_while_the_workflow_is_on(self):
        present = found(workflows=found().workflows + ((policy.PREVIEW_WORKFLOW_PATH, WORKFLOW.decode()),), config_text=CONFIGURED.to_text())
        args = types.SimpleNamespace(**SETUP_ARGS)
        with unittest.mock.patch("sys.stdout", io.StringIO()), \
                unittest.mock.patch.object(setup_previews, "gather", side_effect=AssertionError("gathered")):
            want, changes, _ = land._setup_plan(args, present.repo, present)
            off, _, _ = land._setup_plan(args, present.repo, found(config_text=CONFIGURED.to_text()))
        self.assertIsNone(want.previews)
        self.assertIn("preview/boot", want.config.checks)
        self.assertIn("preview/boot", json.dumps(want.ruleset))
        self.assertNotIn("secrets", [c.what for c in changes])
        self.assertNotIn("preview/boot", off.config.checks)

    def test_previews_runs_enable_after_the_gate_merged_and_never_when_the_gate_stopped(self):
        for converged, called in ((land.EXIT_OK, ["enable"]), (land.EXIT_ACT, [])):
            enabled = []
            with unittest.mock.patch.object(setup, "Gh"), \
                    unittest.mock.patch.object(land, "_converge", return_value=(converged, False)) as converge, \
                    unittest.mock.patch.object(land, "_join_runner", return_value=None), \
                    unittest.mock.patch.object(land, "_preview_install", side_effect=lambda args, repo, verb, gh: enabled.append(verb) or 0), \
                    unittest.mock.patch("sys.stdout", io.StringIO()):
                land.cmd_setup(types.SimpleNamespace(**{**SETUP_ARGS, "previews": True}))
            self.assertEqual(enabled, called)
            self.assertIs(converge.call_args.kwargs["wait"], True)


class Converge(unittest.TestCase):
    """land._converge: the rounds setup and preview enable share."""

    def converge(self, reads, plan, apply_returns, outcomes, apply=True, agreed=False, answers=(), wait=False):
        applied, waited, asked = [], [], []
        answers = iter(answers)
        with unittest.mock.patch.object(setup, "read", side_effect=reads), \
                unittest.mock.patch.object(setup, "apply", side_effect=lambda gh, f, want, changes, say: applied.append([c.what for c in changes]) or apply_returns), \
                unittest.mock.patch.object(setup, "wait_for_merge", side_effect=lambda gh, repo, n: waited.append(n) or next(outcomes)), \
                unittest.mock.patch("sys.stdin", types.SimpleNamespace(isatty=lambda: True)), \
                unittest.mock.patch("builtins.input", side_effect=lambda prompt: asked.append(prompt) or next(answers)), \
                unittest.mock.patch("sys.stdout", io.StringIO()) as out:
            code, _ = land._converge(unittest.mock.Mock(), model.Repo("cychien", "site"), plan, apply, "skit land preview enable", agreed,
                                     wait=wait)
        return code, applied, waited, asked, out.getvalue()

    def test_it_waits_for_the_pull_request_then_finishes_with_the_ruleset(self):
        before = gated_found()
        pr = setup.SetupPR(3, "https://github.com/x/pull/3", "PR_x", (), armed=True)
        merged = dataclasses.replace(before, config_text=setup.with_boot_check(CONFIGURED).to_text(),
                                     workflows=before.workflows + ((policy.PREVIEW_WORKFLOW_PATH, WORKFLOW.decode()),))
        landed = dataclasses.replace(carrying(), branch=None, entries=(), contents=())
        code, applied, waited, asked, out = self.converge([before, merged], plan_of([carrying(), landed]), pr, iter(["merged"]))
        self.assertEqual(code, land.EXIT_OK)
        self.assertEqual(applied, [["events", "setup-pr"], ["events", "ruleset"]])
        self.assertEqual((waited, asked), ([3], []))
        self.assertIn("Waiting for https://github.com/x/pull/3 to merge (Ctrl-C stops waiting and leaves it armed; run "
                      "`skit land preview enable` again once it merges)", out)

    def test_with_wait_it_waits_for_its_pull_request_even_when_nothing_follows_the_merge(self):
        required = setup.with_boot_check(CONFIGURED)
        on = dataclasses.replace(gated_found(), config_text=required.to_text(), ruleset=as_github_returns(setup.ruleset(required)),
                                 workflows=gated_found().workflows + ((policy.PREVIEW_WORKFLOW_PATH, WORKFLOW.decode()),))
        on = dataclasses.replace(on, event_policy={**setup._preview_events_policy(), "id": 4})
        landed = dataclasses.replace(carrying(), branch=None, entries=(), contents=())
        pr = setup.SetupPR(3, "https://github.com/x/pull/3", "PR_x", (), armed=True)
        code, applied, waited, _, _ = self.converge([on], plan_of([carrying()]), pr, iter([]))
        self.assertEqual((code, applied, waited), (land.EXIT_OK, [["setup-pr"]], []))
        code, applied, waited, _, out = self.converge([on, on], plan_of([carrying(), landed]), pr, iter(["merged"]), wait=True)
        self.assertEqual((code, applied, waited), (land.EXIT_OK, [["setup-pr"]], [3]))
        self.assertIn("https://github.com/x/pull/3 merged.", out)
        armed = dataclasses.replace(on, setup_pr=dataclasses.replace(pr, tree=tuple(
            (path, mode, sha) for path, (mode, sha) in setup.expected_tree(on, setup.desired(required, carrying())).items()), parent=on.head))
        code, applied, waited, _, _ = self.converge([armed, on], plan_of([carrying(), landed]), pr, iter(["failed: test"]), wait=True)
        self.assertEqual((code, waited), (land.EXIT_ACT, [3]))
        code, applied, waited, asked, _ = self.converge([armed, on], plan_of([carrying(), landed]), pr, iter(["merged"]), apply=False,
                                                        wait=True)
        self.assertEqual((code, applied, waited, asked), (land.EXIT_OK, [], [3], []))

    def test_a_pull_request_that_does_not_merge_stops_the_wait_with_why(self):
        pr = setup.SetupPR(3, "https://github.com/x/pull/3", "PR_x", (), armed=True)
        for outcome, said in (("failed: test", "did not merge: failed: test"), ("closed", "it was closed without merging")):
            code, _, _, _, out = self.converge([gated_found()], plan_of([carrying()]), pr, iter([outcome]))
            self.assertEqual(code, land.EXIT_ACT)
            self.assertIn(said, out)

    def test_at_a_terminal_each_round_asks_again_unless_the_owner_agreed_before_the_agent(self):
        pr = setup.SetupPR(3, "https://github.com/x/pull/3", "PR_x", (), armed=True)
        code, applied, _, asked, _ = self.converge([gated_found(), gated_found()], plan_of([carrying(), carrying()]), pr,
                                                   iter(["merged"]), apply=False, answers=["y", "n"])
        self.assertEqual((code, len(asked), len(applied)), (land.EXIT_ACT, 2, 1))
        merged = dataclasses.replace(gated_found(), workflows=gated_found().workflows + ((policy.PREVIEW_WORKFLOW_PATH, WORKFLOW.decode()),))
        landed = dataclasses.replace(carrying(), branch=None, entries=(), contents=())
        code, applied, _, asked, _ = self.converge([gated_found(), merged], plan_of([carrying(), landed]), pr, iter(["merged"]),
                                                   apply=False, agreed=True)
        self.assertEqual((code, asked, len(applied)), (land.EXIT_OK, [], 2))


PROVED = types.SimpleNamespace(name="land-previews/20261210-150000", commit="c" * 40)


class Enable(unittest.TestCase):
    """land.py preview enable and update: what they refuse, when an agent starts, and what reaches it."""

    def run_enable(self, f, verb="enable", gathered=None, proved=PROVED, agent=None, apply=True, tty=False, typed=(),
                   keys=None, declared=(), env=None, org=None, orgs=None, generated=None):
        calls = types.SimpleNamespace(agent=[], converge=[], gather=[], planned=None)
        make_preview = types.SimpleNamespace(proved_branch=lambda root: proved, generated=lambda: generated or {},
                                             new_test_values_problem=install.new_test_values_problem)
        typed = iter(typed)
        rounds = iter(gathered if isinstance(gathered, list) else [gathered or setup_previews.Gathered(None)] * 2)

        def gather(root, f, mp, env, carry=True, store=frozenset()):
            calls.gather.append((dict(env).get("PREVIEW_TEST_VALUES"), store))
            return next(rounds)

        def converge(gh, repo, plan, apply, command, agreed=False, wait=False):
            calls.converge.append((agreed, wait))
            calls.planned = plan(f, 0)
            return land.EXIT_OK, False

        def agent_run(root, repo, default, verb, answers, test_values):
            calls.agent.append((verb, answers, test_values))
            return agent or preview_agent.Outcome(PROVED.name, pathlib.Path("/w"), pathlib.Path("/w.log"), 0, "done")
        args = types.SimpleNamespace(repo=None, apply=apply, key=keys, org=org, name=None, region=None, verb_preview=verb)
        with unittest.mock.patch.object(setup, "read", return_value=f), \
                unittest.mock.patch.object(land, "repo_of", return_value=model.Repo("cychien", "site")), \
                unittest.mock.patch.object(setup_previews, "checkout_of", return_value=pathlib.Path("/checkout")), \
                unittest.mock.patch.object(siblings, "make_preview", return_value=make_preview), \
                unittest.mock.patch.object(setup_previews, "gather", side_effect=gather), \
                unittest.mock.patch.object(preview, "declared_keys", return_value=tuple(declared)), \
                unittest.mock.patch.object(preview, "fly_orgs", return_value=orgs if orgs is not None else {"preview-230": "preview", "personal": "Me"}), \
                unittest.mock.patch.object(preview, "read", return_value=preview.State(True, True, frozenset(), (), (), ())), \
                unittest.mock.patch.object(preview_agent, "run", side_effect=agent_run), \
                unittest.mock.patch.object(land, "_converge", side_effect=converge), \
                unittest.mock.patch.object(land, "_secret_input", side_effect=lambda prompt: next(typed)), \
                unittest.mock.patch.dict("os.environ", env or {}, clear=False), \
                unittest.mock.patch("sys.stdin", types.SimpleNamespace(isatty=lambda: tty)), \
                unittest.mock.patch("builtins.input", return_value="y"), \
                unittest.mock.patch("sys.stdout", io.StringIO()) as out:
            if env is None:
                os.environ.pop("PREVIEW_TEST_VALUES", None)
            code = land.cmd_preview(args)
        return code, calls, out.getvalue()

    def test_it_refuses_before_anything_starts_without_a_current_gate(self):
        code, calls, out = self.run_enable(found(config_text=None))
        self.assertEqual((code, calls.agent, calls.converge), (land.EXIT_ACT, [], []))
        self.assertIn("has no land gate yet: `skit land setup --previews` sets it up with previews", out)
        code, calls, out = self.run_enable(found(config_text=CONFIGURED.to_text()))
        self.assertEqual((code, calls.agent, calls.gather), (land.EXIT_ACT, [], []))
        self.assertIn("the land gate on cychien/site is not current: `skit land setup --previews` updates it, then turns previews on", out)
        code, calls, out = self.run_enable(gated_found(), verb="update")
        self.assertEqual((code, calls.agent), (land.EXIT_ACT, []))
        self.assertIn("previews are off on cychien/site: `skit land preview enable` turns them on", out)

    def test_a_proved_branch_waiting_installs_with_no_agent_and_asks_as_setup_does(self):
        code, calls, out = self.run_enable(gated_found(), gathered=setup_previews.Gathered(carrying()))
        self.assertEqual((code, calls.agent, calls.converge), (land.EXIT_OK, [], [(False, True)]))
        self.assertIn("previews is proved and waits in this checkout, so no agent runs", out)
        self.assertIn("\nland preview enable for cychien/land-sandbox (default branch main)\n", out)
        self.assertIn("the previews from previews (3 files)", out)

    def test_with_no_branch_waiting_the_agent_starts_with_the_owners_answers_then_its_branch_installs_unasked(self):
        code, calls, out = self.run_enable(gated_found())
        self.assertEqual(code, land.EXIT_OK)
        self.assertEqual(calls.agent, [("enable", preview_agent.Answers("land-sandbox", "preview-230", "the region closest to the app's "
                                                                         "production", ()), None)])
        self.assertEqual(calls.converge, [(True, True)])
        self.assertIn("The agent proved land-previews/20261210-150000 at cccccccccccc.", out)

    def test_an_agent_that_proves_nothing_changes_nothing_and_says_where_it_worked(self):
        failed = preview_agent.Outcome(PROVED.name, pathlib.Path("/w"), pathlib.Path("/w.log"), 1, "the seed failed")
        code, calls, out = self.run_enable(gated_found(), agent=failed)
        self.assertEqual((code, calls.converge), (land.EXIT_ACT, []))
        self.assertIn("the agent ended without a proved commit on land-previews/20261210-150000 (exit 1). Its last message:\n"
                      "the seed failed\nIts worktree is /w, its whole output /w.log; nothing on GitHub changed.", out)
        code, calls, out = self.run_enable(gated_found(), proved=types.SimpleNamespace(name="other", commit="d" * 40))
        self.assertEqual((code, calls.converge), (land.EXIT_ACT, []))

    def test_without_a_terminal_or_apply_nothing_starts(self):
        code, calls, out = self.run_enable(gated_found(), apply=False)
        self.assertEqual((code, calls.agent, calls.converge), (land.EXIT_ACT, [], []))
        self.assertIn("Nothing changed. Answer y, or pass --apply, to start it.", out)

    def test_an_ambiguous_fly_organization_needs_org(self):
        code, calls, out = self.run_enable(gated_found(), orgs={"a-preview": "x", "b-preview": "y"})
        self.assertEqual((code, calls.agent), (land.EXIT_USAGE, []))
        self.assertIn("name the Fly organization that holds previews with --org", out)

    def test_keys_are_typed_hidden_checked_and_reach_the_agent_and_the_secret_only(self):
        code, calls, out = self.run_enable(gated_found(), keys=["STRIPE_KEY"], tty=True, typed=["sk_test_1"])
        self.assertEqual(code, land.EXIT_OK)
        self.assertEqual(calls.agent[0][1].keys, ("STRIPE_KEY",))
        self.assertEqual(calls.agent[0][2], '{"STRIPE_KEY": "sk_test_1"}')
        self.assertEqual(calls.gather, [('{"STRIPE_KEY": "sk_test_1"}', frozenset({"PREVIEW_TEST_VALUES"}))] * 2)
        self.assertNotIn("sk_test_1", out)
        code, calls, out = self.run_enable(gated_found(), keys=["STRIPE_KEY"], tty=True, typed=["sk_live_1"])
        self.assertEqual((code, calls.agent), (land.EXIT_USAGE, []))
        self.assertIn("STRIPE_KEY looks like a live key", out)
        self.assertNotIn("sk_live_1", out)
        code, calls, out = self.run_enable(gated_found(), keys=["STRIPE_KEY"], tty=False)
        self.assertEqual((code, calls.agent), (land.EXIT_USAGE, []))
        self.assertIn("run it at a terminal, or set PREVIEW_TEST_VALUES to their JSON", out)
        code, calls, out = self.run_enable(gated_found(), keys=["stripe-key"])
        self.assertEqual(code, land.EXIT_USAGE)

    def test_a_branch_proved_after_the_agreed_one_installs_neither(self):
        def proof(branch, commit):
            return setup_previews.Gathered(dataclasses.replace(carrying(), branch=branch, commit=commit))
        _, calls, _ = self.run_enable(gated_found(), gathered=[setup_previews.Gathered(None), proof("other", "d" * 40)])
        self.assertEqual(calls.converge, [(True, True)])
        self.assertEqual(calls.planned[2].refusals[-1], "other at dddddddddddd was proved in this checkout after "
                                                       "land-previews/20261210-150000 at cccccccccccc, so this command installs "
                                                       "neither: run it again to install the newer proof")
        _, calls, _ = self.run_enable(gated_found(), gathered=[setup_previews.Gathered(None), proof(PROVED.name, "e" * 40)])
        self.assertIn("installs neither", calls.planned[2].refusals[-1])
        _, calls, _ = self.run_enable(gated_found(), gathered=[setup_previews.Gathered(None), proof(PROVED.name, PROVED.commit)])
        self.assertEqual(calls.planned[2].refusals, ())
        _, calls, _ = self.run_enable(gated_found(), gathered=[proof("previews", "f" * 40)] * 2)
        self.assertEqual((calls.agent, calls.planned[2].refusals), ([], ()))

    def test_a_new_key_waits_for_the_default_branchs_control_to_take_it(self):
        on = dataclasses.replace(self.previews_on(), tree=((".preview/control/contracts.py", "100644", blob_sha(b"older\n")),))
        stale = {".preview/control/contracts.py": b"newer\n"}
        code, calls, out = self.run_enable(on, verb="update", declared=("A_KEY",), keys=["B_KEY"], tty=True, typed=["a", "b"],
                                           generated=stale)
        self.assertEqual((code, calls.agent), (land.EXIT_ACT, []))
        self.assertIn("preview update: main's .preview/control/ is older than this make-preview and refuses a pull request that "
                      "adds a test key: run `skit land preview update` without --key first, then add B_KEY", out)
        code, calls, _ = self.run_enable(on, verb="update", declared=("A_KEY",), keys=["A_KEY"], tty=True, typed=["a"], generated=stale)
        self.assertEqual((code, len(calls.agent)), (land.EXIT_OK, 1))

    def previews_on(self):
        on = dataclasses.replace(gated_found(), workflows=gated_found().workflows + ((policy.PREVIEW_WORKFLOW_PATH, WORKFLOW.decode()),),
                                 config_text=setup.with_boot_check(CONFIGURED).to_text(), ruleset=as_github_returns(setup.ruleset(setup.with_boot_check(CONFIGURED))))
        return dataclasses.replace(on, event_policy={**setup._preview_events_policy(), "id": 4})

    def test_update_asks_for_every_declared_key_again(self):
        on = self.previews_on()
        code, calls, out = self.run_enable(on, verb="update", declared=("A_KEY",), keys=["B_KEY"], tty=True, typed=["a", "b"])
        self.assertEqual(code, land.EXIT_OK, out)
        self.assertEqual((calls.agent[0][0], calls.agent[0][1].keys, calls.agent[0][2]),
                         ("update", ("A_KEY", "B_KEY"), '{"A_KEY": "a", "B_KEY": "b"}'))


class Wait(unittest.TestCase):
    def gh(self, pulls, runs):
        pulls, runs = iter(pulls), iter(runs)
        gh = unittest.mock.Mock()
        gh.ok.side_effect = lambda method, path: next(pulls) if "/pulls/" in path else {"check_runs": next(runs)}
        return gh

    def test_it_returns_on_merge_close_a_failed_check_or_the_limit(self):
        repo = model.Repo("o", "r")
        open_pr = {"state": "open", "merged": False, "head": {"sha": "a" * 40}}
        slept = []
        gh = self.gh([open_pr, {**open_pr, "merged": True}], [[{"id": 1, "name": "test", "conclusion": None}]])
        self.assertEqual(setup.wait_for_merge(gh, repo, 3, sleep=slept.append, clock=lambda: 0), "merged")
        self.assertEqual(slept, [15])
        self.assertEqual(setup.wait_for_merge(self.gh([{**open_pr, "state": "closed"}], []), repo, 3, sleep=slept.append), "closed")
        failed = [{"id": 1, "name": "test", "conclusion": "cancelled"}, {"id": 2, "name": "land/policy", "conclusion": "failure"},
                  {"id": 3, "name": "lint", "conclusion": "failure"}, {"id": 4, "name": "lint", "conclusion": "success"}]
        self.assertEqual(setup.wait_for_merge(self.gh([open_pr], [failed]), repo, 3, sleep=slept.append), "failed: land/policy")
        clock = iter([0, 1800])
        self.assertEqual(setup.wait_for_merge(self.gh([open_pr], [[]]), repo, 3, sleep=slept.append, clock=lambda: next(clock)), "timeout")


if __name__ == "__main__":
    unittest.main()
