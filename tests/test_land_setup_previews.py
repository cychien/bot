"""land setup installs the branch make-preview proved, the secrets its previews need, and preview/boot, in one command."""
import base64
import dataclasses
import hashlib
import io
import json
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
from land_lib import model, policy, setup, setup_previews, siblings  # noqa: E402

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
                                             "setup again",))

    def test_an_origin_behind_github_refuses(self):
        self.proved()
        gathered = self.gather(self.found(head="f" * 40))
        self.assertIn("but GitHub's main is at ffffffffffff: run setup again", gathered.refusals[0])

    def test_without_a_proved_branch_only_the_gate_is_set_up_and_make_preview_is_named(self):
        gathered = self.gather()
        self.assertIsNone(gathered.previews)
        self.assertIn("run /make-preview in this repository", gathered.notes[0])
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
        self.assertEqual(setup_previews.missing_secrets(self.found(secrets=None), unlisted.previews), ())
        with self.assertRaisesRegex(setup_previews.SecretError, "flyctl could not create a token of previews"):
            gathered.previews.value("PREVIEW_FLY_TOKEN")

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
        self.assertEqual(commit["message"], "ci(land): install the land/policy gate and previews")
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
        self.assertIn("Once the setup pull request merges, setup waits for it and then changes preview/boot as a required check.",
                      setup.report(f, want, changes, setup.audit(f, want)))
        gh = CarryingGh(f)
        setup.apply(gh, f, want, changes, say=lambda line: None)
        opened = next(body for method, path, body in gh.calls if path.endswith("/pulls") and method == "POST")
        self.assertEqual(opened["title"], "ci(land): update the land gate and previews")
        self.assertIn("It also carries `previews`, the branch `make-preview prove` passed on", opened["body"])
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


class Command(unittest.TestCase):
    """cmd_setup: --skip-preview, and the rounds that wait for the setup pull request."""

    args = dict(repo="cychien/land-sandbox", design=None, content=None, check=None, reviewer=None, apply=True, skip_preview=False)

    def test_skip_preview_adds_no_boot_and_keeps_what_the_repository_has(self):
        present = found(workflows=found().workflows + ((policy.PREVIEW_WORKFLOW_PATH, WORKFLOW.decode()),), config_text=CONFIGURED.to_text())
        args = types.SimpleNamespace(**{**self.args, "skip_preview": True})
        with unittest.mock.patch("sys.stdout", io.StringIO()) as out, \
                unittest.mock.patch.object(setup_previews, "gather", side_effect=AssertionError("gathered")):
            want, _, checked = land._setup_plan(args, present.repo, present)
            self.assertNotIn("preview/boot", want.config.checks)
            self.assertIn("run setup without --skip-preview to require it", out.getvalue())
            kept = dataclasses.replace(present, config_text=setup.with_boot_check(CONFIGURED).to_text())
            want, _, _ = land._setup_plan(args, kept.repo, kept)
        self.assertIn("preview/boot", want.config.checks)
        self.assertIn("preview/boot", json.dumps(want.ruleset))
        self.assertIsNone(want.previews)

    def test_it_waits_for_the_setup_pull_request_then_finishes_with_the_ruleset(self):
        previews = carrying()
        config = setup.with_boot_check(CONFIGURED)
        before = Carry().gated(setup.desired(config))
        pr = setup.SetupPR(3, "https://github.com/x/pull/3", "PR_x", (), armed=True)
        merged = dataclasses.replace(before, config_text=config.to_text(), setup_pr=None,
                                     workflows=before.workflows + ((policy.PREVIEW_WORKFLOW_PATH, WORKFLOW.decode()),))
        landed = dataclasses.replace(previews, branch=None, entries=(), contents=())
        gathered = iter([setup_previews.Gathered(previews), setup_previews.Gathered(landed)])
        applied, waited, carried = [], [], []

        def gather(args, repo, f, carry):
            carried.append(carry)
            return next(gathered)
        with unittest.mock.patch.object(setup, "Gh"), \
                unittest.mock.patch.object(setup, "read", side_effect=[before, merged]), \
                unittest.mock.patch.object(land, "_previews", side_effect=gather), \
                unittest.mock.patch.object(setup, "apply", side_effect=lambda gh, f, want, changes, say: applied.append([c.what for c in changes]) or pr), \
                unittest.mock.patch.object(setup, "wait_for_merge", side_effect=lambda gh, repo, n: waited.append(n) or "merged"), \
                unittest.mock.patch.object(land, "_join_runner", return_value=None), \
                unittest.mock.patch("sys.stdout", io.StringIO()) as out:
            self.assertEqual(land.cmd_setup(types.SimpleNamespace(**self.args)), land.EXIT_OK)
        self.assertEqual(applied, [["events", "setup-pr"], ["events", "ruleset"]])
        self.assertEqual((waited, carried), ([3], [True, False]))
        self.assertIn("Waiting for https://github.com/x/pull/3 to merge", out.getvalue())

    def test_a_setup_pull_request_that_does_not_merge_stops_the_wait_with_why(self):
        before = Carry().gated(setup.desired(setup.with_boot_check(CONFIGURED)))
        pr = setup.SetupPR(3, "https://github.com/x/pull/3", "PR_x", (), armed=True)
        for outcome, said, code in (("failed: test", "did not merge: failed: test", land.EXIT_ACT),
                                    ("closed", "it was closed without merging", land.EXIT_ACT)):
            with unittest.mock.patch.object(setup, "Gh"), \
                    unittest.mock.patch.object(setup, "read", side_effect=[before]), \
                    unittest.mock.patch.object(land, "_previews", return_value=setup_previews.Gathered(carrying())), \
                    unittest.mock.patch.object(setup, "apply", return_value=pr), \
                    unittest.mock.patch.object(setup, "wait_for_merge", return_value=outcome), \
                    unittest.mock.patch("sys.stdout", io.StringIO()) as out:
                self.assertEqual(land.cmd_setup(types.SimpleNamespace(**self.args)), code)
            self.assertIn(said, out.getvalue())


    def test_at_a_terminal_each_round_asks_again(self):
        before = Carry().gated(setup.desired(setup.with_boot_check(CONFIGURED)))
        pr = setup.SetupPR(3, "https://github.com/x/pull/3", "PR_x", (), armed=True)
        asked = []
        with unittest.mock.patch.object(setup, "Gh"), \
                unittest.mock.patch.object(setup, "read", side_effect=[before, before]), \
                unittest.mock.patch.object(land, "_previews", return_value=setup_previews.Gathered(carrying())), \
                unittest.mock.patch.object(setup, "apply", return_value=pr), \
                unittest.mock.patch.object(setup, "wait_for_merge", return_value="merged"), \
                unittest.mock.patch("sys.stdin", types.SimpleNamespace(isatty=lambda: True)), \
                unittest.mock.patch("builtins.input", side_effect=lambda prompt: asked.append(prompt) or ("y" if len(asked) == 1 else "n")), \
                unittest.mock.patch("sys.stdout", io.StringIO()):
            self.assertEqual(land.cmd_setup(types.SimpleNamespace(**{**self.args, "apply": False})), land.EXIT_ACT)
        self.assertEqual(len(asked), 2)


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
