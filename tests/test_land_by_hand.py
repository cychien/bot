"""Land in a repository the user merges by hand: the `merge_by_hand` list, the class and plan of such a pull request,
the user's own hands on GitHub, and `next`, `setup`, and the runner over it."""
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import types
import unittest
import unittest.mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from test_land import (H, P, REF, SITE, FakeGitHub, GitRepos, check_run, checks, fake_send, head_commit, local,  # noqa: E402
                       pr_node, snap, suite, thread)
from land_lib import by_hand, github, model, runner, steward, workspace  # noqa: E402

import land  # noqa: E402

HAND = model.RepoConfig(model.RepoMode.BY_HAND)
REVIEWED = model.RepoConfig(model.RepoMode.BY_HAND, reviewers=("alice",))


class Home(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = pathlib.Path(tmp.name)
        patcher = unittest.mock.patch.dict(os.environ, {"LAND_HOME": str(self.home)})
        patcher.start()
        self.addCleanup(patcher.stop)

    def listing(self, *entries, raw=None):
        (self.home / "config.json").write_text(raw if raw is not None else json.dumps({"merge_by_hand": list(entries)}))


class List(Home):
    def test_an_owner_glob_or_a_repository_lists_it_case_insensitively_with_the_first_entrys_reviewers(self):
        self.listing("ACME/*", {"repo": "cychien/si?e", "reviewers": ["alice", " bob "]}, {"repo": "cychien/*", "reviewers": ["carol"]})
        self.assertEqual(by_hand.config(model.Repo("acme", "api")), HAND)
        self.assertEqual(by_hand.config(SITE), model.RepoConfig(model.RepoMode.BY_HAND, reviewers=("alice", "bob")))
        self.assertIsNone(by_hand.config(model.Repo("acme-labs", "api")))
        self.assertIsNone(by_hand.config(None))

    def test_no_config_or_no_list_lists_nothing(self):
        self.assertIsNone(by_hand.config(SITE))
        self.listing(raw=json.dumps({"enter": ["ship"]}))
        self.assertIsNone(by_hand.config(SITE))

    def test_a_list_land_cannot_read_is_an_error_never_an_empty_list(self):
        for raw in ("{not json", json.dumps({"merge_by_hand": "acme/*"}), json.dumps({"merge_by_hand": ["acme"]}),
                    json.dumps({"merge_by_hand": ["acme/api/x"]}), json.dumps({"merge_by_hand": [{"repo": "a/b", "team": "x"}]}),
                    json.dumps({"merge_by_hand": [{"repo": "a/b", "reviewers": "alice"}]}), json.dumps({"merge_by_hand": [7]})):
            self.listing(raw=raw)
            with self.assertRaises(model.ConfigError, msg=raw):
                by_hand.config(SITE)


class Classify(unittest.TestCase):
    def cls(self, config=HAND, **changes):
        return steward.classify(snap(**{"armed": False, "checks": checks()[:1], **changes}), config).cls

    def test_a_green_pull_request_waits_for_a_person_and_is_never_unarmed_or_behind(self):
        self.assertEqual(self.cls(), model.PRClass.HELD)
        self.assertEqual(self.cls(behind=True), model.PRClass.HELD)
        self.assertEqual(self.cls(checks=checks(test="pending")[:1]), model.PRClass.PENDING)

    def test_red_ci_a_conflict_and_a_colleagues_comment_still_need_a_fix(self):
        self.assertEqual(self.cls(checks=checks(test="failed")[:1]), model.PRClass.CI_RED)
        self.assertEqual(self.cls(conflicting=True), model.PRClass.CONFLICT)
        self.assertEqual(self.cls(threads=(thread(),)), model.PRClass.REVIEW)

    def test_it_is_parked_only_at_the_head_it_was_parked_at(self):
        self.assertEqual(self.cls(journal=(model.Parked(H),)), model.PRClass.PARKED)
        self.assertEqual(self.cls(journal=(model.Parked(P),)), model.PRClass.HELD)


class Plan(unittest.TestCase):
    def plan(self, s, config=HAND, m=None):
        return steward.plan(local(config=config), s, steward.classify(s, config), steward.Request(), m or model.Mode(),
                            workspace.Track(True, True, False, ()))

    def test_a_green_pull_request_is_never_armed_and_lets_the_turn_end_with_its_watch(self):
        p = self.plan(snap(armed=False, checks=checks()[:1]))
        self.assertEqual(p.actions, ())
        self.assertEqual((p.instruction.turn_may_end, p.instruction.why),
                         (True, "every check passed; cychien/site merges by hand, so it waits for a person to review and merge it"))

    def test_only_the_listed_reviewers_are_asked_never_the_owner(self):
        self.assertEqual(self.plan(snap(armed=False, checks=checks()[:1]), REVIEWED).actions, (model.RequestReview(("alice",)),))
        self.assertEqual(steward.reviewers_of(HAND, SITE), ())

    def test_a_waiver_and_a_base_that_is_another_branch_change_nothing(self):
        m = model.Mode(pr=REF, bypass=model.Bypass("no review needed this time", REF))
        p = self.plan(snap(armed=False, checks=checks()[:1], base="feat-w"), m=m)
        self.assertEqual((p.actions, p.instruction.turn_may_end), ((), True))


class Checks(unittest.TestCase):
    def test_every_check_the_head_reports_counts_and_a_red_report_outweighs_a_green_one(self):
        found = github.parse_checks(head_commit([check_run("lint", conclusion="FAILURE", job=1), check_run("lint", job=2), check_run("test"),
                                                 {"__typename": "StatusContext", "context": "ci/circle", "state": "PENDING", "targetUrl": "u"}],
                                                [suite()]), None)
        self.assertEqual(found, (model.Check("lint", model.CheckState.FAILED, "https://x/job/1", 1),
                                 model.Check("test", model.CheckState.PASSED, "https://x/job/70", 70),
                                 model.Check("ci/circle", model.CheckState.PENDING, "u")))
        self.assertEqual(github.parse_checks(head_commit([], []), None), ())


def gh_token(token="gho_secret", code=0):
    seen = []

    def run(argv, env=None, **kwargs):
        seen.append((argv, env))
        if argv[:3] == ["gh", "auth", "token"]:
            return subprocess.CompletedProcess(argv, code, token if not code else "", "not logged in" if code else "")
        return subprocess.CompletedProcess(argv, 0, "", "")

    return run, seen


class Hands(Home):
    def hands(self, answers=(), token="gho_secret", code=0):
        run, seen = gh_token(token, code)
        send, calls = fake_send(list(answers))
        return github.UserHands(SITE, run=run, send=send), seen, calls

    def test_the_api_goes_as_the_user_with_ghs_token(self):
        hands, seen, calls = self.hands([(200, {"login": "cychien"})])
        self.assertEqual(hands.login, "cychien")
        self.assertEqual(seen[0][0], ["gh", "auth", "token", "--hostname", "github.com"])
        self.assertEqual(calls, [("GET", "https://api.github.com/user", None, "Bearer gho_secret")])

    def test_a_user_gh_has_not_logged_in_is_told_to(self):
        hands, _, _ = self.hands(code=1)
        with self.assertRaisesRegex(github.GitHubError, "gh auth login"):
            hands.login

    def test_the_push_is_the_users_own_to_origin_with_their_hooks_and_never_the_default_branch(self):
        hands, seen, _ = self.hands()
        hands.push("/w", "feat-x", H, "main")
        argv, env = seen[0]
        self.assertEqual(argv, ["git", "-C", "/w", "push", "--quiet", "origin", f"{H}:refs/heads/feat-x"])
        self.assertEqual((env["GIT_TERMINAL_PROMPT"], "GIT_CONFIG_COUNT" in env), ("0", False))
        with self.assertRaisesRegex(github.GitHubError, "never pushes main"):
            hands.push("/w", "main", H, "main")

    def test_it_never_arms_or_stacks_and_asks_github_nothing_to_refuse(self):
        hands, _, calls = self.hands()
        with self.assertRaisesRegex(github.GitHubError, "merges by hand"):
            hands.arm(12, H, True)
        with self.assertRaisesRegex(github.GitHubError, "merges by hand"):
            hands.link_stack(11, 12)
        self.assertEqual(calls, [])

    def test_a_round_is_kept_on_this_machine_and_an_answer_in_words_is_a_plain_comment(self):
        hands, _, calls = self.hands([(201, {})])
        r = model.FixReceipt(1, "ci", H, ("lint",), ("fix: lint",), ())
        self.assertTrue(hands.journal(snap(), model.Round(r, P), "Fix round 1 of 2"))
        self.assertTrue(hands.journal(snap(), model.Replied(("IC_1",)), "> rename it\n\nRenamed."))
        self.assertEqual(calls, [("POST", "https://api.github.com/repos/cychien/site/issues/12/comments", {"body": "> rename it\n\nRenamed."},
                                  "Bearer gho_secret")])
        self.assertEqual(hands._kept(12), (model.Round(r, P), model.Replied(("IC_1",))))
        self.assertFalse(hands.journal(snap(journal=(model.Round(r, P),)), model.Round(r, P), "again"))
        self.assertTrue((self.home / "by-hand" / "cychien" / "site" / "12.jsonl").exists())

    def test_the_snapshot_counts_the_rounds_kept_here(self):
        node = {**pr_node(), "author": {"login": "cychien", "__typename": "User"}}
        hands, _, _ = self.hands([(200, {"data": {"repository": {"pullRequest": node}}}), (200, {"login": "cychien"})])
        r = model.FixReceipt(2, "ci", P, ("lint",), ("fix: lint",), ())
        path = self.home / "by-hand" / "cychien" / "site" / "12.jsonl"
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps(github.journal_text(model.Round(r, H))) + "\n")
        got = hands.snapshot(12, None)
        self.assertEqual((got.author, got.journal[-1], steward.rounds_used(got)), ("cychien", model.Round(r, H), 2))

    def test_parking_writes_nothing_on_the_pull_request_but_the_review_request(self):
        hands, _, calls = self.hands([(201, {})])
        self.assertIsNone(hands.park(snap(), model.Park(("lint",), (), ("alice",))))
        self.assertEqual([c[:2] for c in calls], [("POST", "https://api.github.com/repos/cychien/site/pulls/12/requested_reviewers")])
        self.assertEqual(hands._kept(12), (model.Parked(H),))

    def test_the_hands_are_the_users_for_a_repository_merged_by_hand(self):
        self.assertIs(github.hands_for(HAND), github.UserHands)
        self.assertIs(github.hands_for(model.RepoConfig(model.RepoMode.GATED)), github.Bot)


class Hand(FakeGitHub):
    login = "cychien"

    def arm(self, number, head, merge_if_clean):
        raise AssertionError("a by-hand pull request is never armed")

    def snapshot(self, number, required):
        assert required is None
        return snap(head=self.head, branch=self.branch, author="cychien", armed=False, checks=checks()[:1])


class Next(GitRepos):
    def test_next_opens_the_pull_request_as_the_user_and_hands_it_to_a_person_although_the_repo_is_gated(self):
        (self.tmp / "land").mkdir()
        (self.tmp / "land" / "config.json").write_text(json.dumps({"merge_by_hand": ["cychien/site"]}))
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        head = self.commit("src/app.py", "x\n", "feat(app): add x")
        fake = Hand(SITE)
        result = steward.advance(str(self.work), steward.Request(title="feat(app): add x", body="## Scope\n\nx\n"), ("claude", "s1"),
                                 make_bot=lambda repo: fake)
        self.assertEqual(fake.calls, [("push", "feat-x", head), ("open", "feat-x", "main", "feat(app): add x")])
        self.assertEqual((type(result.plan.instruction), result.plan.instruction.turn_may_end), (model.Wait, True))
        self.assertEqual(workspace.read_local(str(self.work), fetch_default=False).config, HAND)

    def test_a_repository_with_no_gate_lands_by_hand_with_no_list(self):
        self.git(self.work, "rm", "--quiet", ".github/land.json")
        self.git(self.work, "commit", "--quiet", "-m", "chore: drop the gate")
        self.git(self.work, "push", "--quiet", "origin", "main")
        self.git(self.work, "switch", "--quiet", "-c", "feat-x")
        head = self.commit("src/app.py", "x\n", "feat(app): add x")
        self.assertEqual(workspace.read_local(str(self.work)).config, HAND)
        fake = Hand(SITE)
        result = steward.advance(str(self.work), steward.Request(title="feat(app): add x", body="## Scope\n\nx\n"), ("claude", "s1"),
                                 make_bot=lambda repo: fake)
        self.assertEqual(fake.calls, [("push", "feat-x", head), ("open", "feat-x", "main", "feat(app): add x")])
        self.assertEqual(result.plan.instruction.turn_may_end, True)

    def test_a_broken_list_stops_next_instead_of_reading_the_repo_as_gated(self):
        (self.tmp / "land").mkdir()
        (self.tmp / "land" / "config.json").write_text("{")
        with self.assertRaises(model.ConfigError):
            workspace.read_local(str(self.work), fetch_default=False)


class Refusals(Home):
    def test_setup_and_the_runner_refuse_a_listed_repository(self):
        self.listing("cychien/*")
        args = types.SimpleNamespace(repo="cychien/site", design=None, content=None, check=None, reviewer=None, preview=None, apply=True)
        with unittest.mock.patch.object(land.setup, "Gh", side_effect=AssertionError("setup must not reach GitHub")), \
                unittest.mock.patch("sys.stdout") as out:
            self.assertEqual(land.cmd_setup(args), land.EXIT_USAGE)
        self.assertIn("cychien/site is on merge_by_hand", "".join(c.args[0] for c in out.write.call_args_list))
        with self.assertRaisesRegex(ValueError, "merges by hand"):
            runner.install_config("https://relay.example", ["cychien/site=/w/site"])


if __name__ == "__main__":
    unittest.main()
