"""The local runner: its config, slots, LaunchAgent, the inbox client, and one item's work from lease to ack."""
import contextlib
import http.server
import io
import json
import threading
import time
import types
import os
import pathlib
import plistlib
import subprocess
import sys
import tempfile
import unittest
import unittest.mock

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "skills" / "shared" / "land" / "scripts"))

import land  # noqa: E402
from land_lib import commands, hooks, mode, model, paths, runner, service, steward  # noqa: E402

SITE = model.Repo("cychien", "site")
PR = model.PRRef(SITE, 12)
RELAY = "https://land-relay.example.workers.dev"


REAL_PLAN = land.project_sprite.plan


class Home(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patch = unittest.mock.patch.dict(os.environ, {"LAND_HOME": f"{self.tmp.name}/land", "LAND_RUNNER_HOME": f"{self.tmp.name}/runner"})
        patch.start()
        self.addCleanup(patch.stop)
        sprite = unittest.mock.patch.object(land.project_sprite, "plan", return_value=(None, None))
        self.sprite_plan = sprite.start()
        self.addCleanup(sprite.stop)


class JoinedBySetup(Home):
    def checkout(self, url="https://github.com/cychien/tallyo.git"):
        where = pathlib.Path(self.tmp.name) / "tallyo"
        subprocess.run(["git", "init", "-q", str(where)], check=True)
        subprocess.run(["git", "-C", str(where), "remote", "add", "origin", url], check=True)
        return where

    def test_setup_adds_its_repository_to_an_installed_runner_once_and_the_runner_reads_it_without_a_restart(self):
        tallyo, where = model.Repo("cychien", "tallyo"), self.checkout()
        self.assertIsNone(runner.add_repo(tallyo, str(where)))
        runner.save(runner.Config(RELAY, {"cychien/site": "/w/site"}))
        started = runner.load()
        with unittest.mock.patch("os.getcwd", return_value=str(where)):
            self.assertEqual(land._join_runner(tallyo), f"runner: lands cychien/tallyo from {runner.config_path()} now, cloning {where.resolve()}")
            self.assertIsNone(land._join_runner(tallyo))
            self.assertIsNone(land._join_runner(model.Repo("cychien", "site")))
        self.assertEqual(runner.load().repos, {"cychien/site": "/w/site", "cychien/tallyo": str(where.resolve())})
        seen = []
        with unittest.mock.patch.object(runner.workspace, "out", side_effect=lambda *a, **k: seen.append(a) or "https://github.com/cychien/tallyo.git"), \
                unittest.mock.patch.object(runner.workspace, "git", side_effect=lambda *a, **k: seen.append(a)), \
                unittest.mock.patch.object(runner, "clean"):
            runner.clone(started, tallyo, 0)
        self.assertEqual(seen[0], (str(where.resolve()), "remote", "get-url", "origin"))

    def test_a_bot_sprite_with_no_runner_yet_gets_one_from_the_relay_the_gateway_named(self):
        tallyo, where = model.Repo("cychien", "tallyo"), self.checkout()
        with unittest.mock.patch("os.getcwd", return_value=str(where)):
            self.assertIsNone(land._join_runner(tallyo))
            self.assertFalse(runner.config_path().exists())
            self.assertEqual(land._join_runner(tallyo, "https://land-relay.example.workers.dev/"),
                             f"runner: lands cychien/tallyo from {runner.config_path()} now, cloning {where.resolve()}")
        self.assertEqual((runner.load().relay, runner.load().repos), ("https://land-relay.example.workers.dev", {"cychien/tallyo": str(where.resolve())}))

    def test_a_worktree_is_named_and_left_out(self):
        where = self.checkout()
        subprocess.run(["git", "-C", str(where), "commit", "-q", "--allow-empty", "-m", "x"], check=True,
                       env={**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@e", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@e"})
        tree = pathlib.Path(self.tmp.name) / "wt"
        subprocess.run(["git", "-C", str(where), "worktree", "add", "-q", str(tree)], check=True)
        runner.save(runner.Config(RELAY, {"cychien/site": "/w/site"}))
        with unittest.mock.patch("os.getcwd", return_value=str(tree)):
            self.assertIn("is a linked worktree", land._join_runner(model.Repo("cychien", "tallyo")))
        self.assertEqual(runner.load().repos, {"cychien/site": "/w/site"})


class SetupOnce(Home):
    def test_apply_with_no_config_yet_applies_the_proposal_as_shown(self):
        sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
        from test_land import found as found_state
        applied = []
        args = types.SimpleNamespace(repo="cychien/land-sandbox", design=None, content=None, check=None, reviewer=None, as_app=False, deploy=None)
        with unittest.mock.patch.object(land.setup, "Gh"), unittest.mock.patch.object(land.setup, "read", return_value=found_state()), \
                unittest.mock.patch.object(land.setup, "apply", side_effect=lambda gh, f, want, changes, say: applied.append(want.config)), \
                unittest.mock.patch("sys.stdout", io.StringIO()) as out:
            self.assertEqual(land.cmd_setup(types.SimpleNamespace(**vars(args), apply=False)), land.EXIT_ACT)
            self.assertEqual(applied, [])
            self.assertIn("Nothing changed. Answer y when setup asks, or pass --apply", out.getvalue())
            self.assertEqual(land.cmd_setup(types.SimpleNamespace(**vars(args), apply=True)), land.EXIT_OK)
        self.assertEqual([c.mode for c in applied], [model.RepoMode.GATED])
        self.assertEqual(applied[0].design, ("design/**",))


    def test_at_a_terminal_it_asks_and_applies_only_on_yes(self):
        sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
        from test_land import found as found_state
        args = types.SimpleNamespace(repo="cychien/land-sandbox", design=None, content=None, check=None, reviewer=None, as_app=False, deploy=None, apply=False)
        for answer, applies, code in (("y", 1, land.EXIT_OK), ("YES", 1, land.EXIT_OK), ("", 0, land.EXIT_ACT), ("n", 0, land.EXIT_ACT)):
            applied, asked = [], []
            with unittest.mock.patch.object(land.setup, "Gh"), unittest.mock.patch.object(land.setup, "read", return_value=found_state()), \
                    unittest.mock.patch.object(land.setup, "apply", side_effect=lambda *a, **k: applied.append(1)), \
                    unittest.mock.patch("sys.stdin", types.SimpleNamespace(isatty=lambda: True)), \
                    unittest.mock.patch("builtins.input", side_effect=lambda prompt: asked.append(prompt) or answer), \
                    unittest.mock.patch("sys.stdout", io.StringIO()):
                self.assertEqual(land.cmd_setup(args), code, answer)
            self.assertEqual((len(applied), len(asked)), (applies, 1), answer)
            self.assertRegex(asked[0], r"Apply these \d+ changes\? \[y/N\] $")


class ProjectSprite(Home):
    SANDBOX = model.Repo("cychien", "Land_Sandbox")

    def answers(self, code, stderr=""):
        calls = []

        def run(argv, **kw):
            calls.append(argv)
            return subprocess.CompletedProcess(argv, code, "", stderr)
        return calls, run

    def test_the_plan_creates_a_missing_sprite_named_after_the_repository_and_nothing_for_one_that_is_there(self):
        script = land.project_sprite.provisioner()
        self.assertEqual(script, pathlib.Path(__file__).resolve().parents[1] / "services" / "sprites" / "project.py")
        calls, run = self.answers(3)
        change, note = REAL_PLAN(self.SANDBOX, run)
        self.assertEqual((change.what, change.summary, note), ("sprite", "create the project Sprite project-land-sandbox holding "
                                                               "cychien/Land_Sandbox, with a bot token the gateway issues", None))
        self.assertEqual(calls, [[sys.executable, str(script), "exists", "land-sandbox"]])
        self.assertEqual(REAL_PLAN(self.SANDBOX, self.answers(0)[1]), (None, None))
        self.assertEqual(REAL_PLAN(self.SANDBOX, self.answers(1, "x\nproject exists: reading project-land-sandbox failed (exit 255)\n")[1]),
                         (None, "could not read whether project-land-sandbox exists (project exists: reading project-land-sandbox "
                                "failed (exit 255)); run setup again"))
        calls, run = self.answers(0)
        self.assertTrue(land.project_sprite.create(self.SANDBOX, run))
        self.assertEqual(calls, [[sys.executable, str(script), "new", "land-sandbox", "--repo", "https://github.com/cychien/Land_Sandbox.git"]])
        self.assertFalse(land.project_sprite.create(self.SANDBOX, self.answers(1)[1]))

    def test_setup_lists_the_sprite_last_makes_it_after_the_gate_and_stops_when_it_fails(self):
        sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
        from test_land import found as found_state
        change = land.setup.Change("sprite", "create the project Sprite project-land-sandbox holding cychien/land-sandbox")
        self.sprite_plan.return_value = (change, None)
        args = types.SimpleNamespace(repo="cychien/land-sandbox", design=None, content=None, check=None, reviewer=None, as_app=False, deploy=None, apply=True)
        for made, code, said in ((True, land.EXIT_OK, "Applied"), (False, land.EXIT_USAGE, "stopped: the project Sprite is not ready")):
            order = []
            with unittest.mock.patch.object(land.setup, "Gh"), unittest.mock.patch.object(land.setup, "read", return_value=found_state()), \
                    unittest.mock.patch.object(land.setup, "apply", side_effect=lambda gh, f, want, changes, say: order.append(changes[-1])), \
                    unittest.mock.patch.object(land.project_sprite, "create", side_effect=lambda repo: order.append(repo) or made), \
                    unittest.mock.patch("sys.stdout", io.StringIO()) as out:
                self.assertEqual(land.cmd_setup(args), code)
            self.assertEqual(order, [change, model.Repo("cychien", "land-sandbox")])
            self.assertIn("  - sprite: create the project Sprite project-land-sandbox holding cychien/land-sandbox", out.getvalue())
            self.assertIn(said, out.getvalue())

    def test_a_note_says_why_setup_makes_no_sprite(self):
        sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
        from test_land import found as found_state
        self.sprite_plan.return_value = (None, "no project Sprite: this skills checkout has no services/sprites/project.py")
        args = types.SimpleNamespace(repo="cychien/land-sandbox", design=None, content=None, check=None, reviewer=None, as_app=False, deploy=None, apply=False)
        with unittest.mock.patch.object(land.setup, "Gh"), unittest.mock.patch.object(land.setup, "read", return_value=found_state()), \
                unittest.mock.patch("sys.stdout", io.StringIO()) as out:
            land.cmd_setup(args)
        self.assertIn("  - no project Sprite: this skills checkout has no services/sprites/project.py", out.getvalue())


class Config(Home):
    def test_runner_json_is_checked_in_one_place_and_round_trips(self):
        good = runner.decode({"relay": RELAY + "/", "repos": {"cychien/site": "/w/site"}})
        self.assertEqual(good, runner.Config(RELAY, {"cychien/site": "/w/site"}))
        runner.save(good)
        self.assertEqual(runner.load(), good)
        for bad, why in (({"relay": "ftp://x", "repos": {"a/b": "/w"}}, "relay must be"),
                         ({"relay": "http://127.0.0.1.evil.example", "repos": {"a/b": "/w"}}, "relay must be"),
                         ({"relay": "http://127.0.0.1@evil.example/x", "repos": {"a/b": "/w"}}, "relay must be"),
                         ({"relay": RELAY, "repos": {"a/b": "/w"}, "agent": ["codex", "exec", "{prompt}"]}, "agent must be"),
                         ({"relay": RELAY, "repos": {"a/b": "/w"}, "agent": ["claude", "-p", "{prompt}"]}, "agent must be"),
                         ({"relay": RELAY, "repos": {}}, "repos must map"),
                         ({"relay": RELAY, "repos": {"a/b": "/w"}, "agent": ["claude", "-p"]}, "agent must be"),
                         ({"relay": RELAY, "repos": {"a/b": "/w"}, "slots": 0}, "slots must be"),
                         ([], "not a JSON object")):
            with self.assertRaisesRegex(ValueError, why):
                runner.decode(bad)


class SlotsAndService(unittest.TestCase):
    def test_slots_hold_one_item_per_stack_and_no_more_than_their_size(self):
        slots = runner.Slots(2)
        self.assertEqual((slots.take("a/stack/9"), slots.take("a/stack/9"), slots.take("a#5"), slots.take("b#1")), (0, None, 1, None))
        slots.give_back("a/stack/9")
        self.assertEqual((slots.free(), slots.take("b#1")), (1, 0))

    def test_the_launch_agent_runs_land_with_the_installing_python_and_the_login_shells_path(self):
        content = plistlib.loads(service.plist("/opt/homebrew/bin:/usr/bin", python="/usr/local/bin/python3"))
        self.assertEqual(content["ProgramArguments"], ["/usr/local/bin/python3", str(runner.LAND_SCRIPT), "runner", "run"])
        self.assertEqual((content["Label"], content["RunAtLoad"], content["KeepAlive"], content["EnvironmentVariables"]["PATH"]),
                         (service.LABEL, True, True, "/opt/homebrew/bin:/usr/bin"))
        if sys.platform == "darwin":
            with tempfile.NamedTemporaryFile(suffix=".plist") as f:
                f.write(service.plist("/usr/bin"))
                f.flush()
                self.assertEqual(subprocess.run(["plutil", "-lint", f.name], capture_output=True).returncode, 0)

    def test_the_login_path_comes_from_the_users_shell(self):
        seen = []

        def run(argv, **kwargs):
            seen.append(argv)
            return subprocess.CompletedProcess(argv, 0, "/opt/homebrew/bin:/usr/bin", "")

        with unittest.mock.patch.dict(os.environ, {"SHELL": "/bin/zsh"}):
            self.assertEqual(service.login_path(run), "/opt/homebrew/bin:/usr/bin")
        self.assertEqual(seen, [["/bin/zsh", "-lc", 'printf %s "$PATH"']])


class FakeInbox:
    def __init__(self, items=(), empty_answers=False):
        self.items, self.done, self.asked = list(items), [], []
        self.empty_answers = empty_answers

    def take(self, wait_s, limit, repos=()):
        self.asked.append((wait_s, limit, repos))
        if not self.items:
            if self.empty_answers:
                return []
            raise ConnectionError("asleep")
        batch, self.items = self.items[:limit], self.items[limit:]
        return batch

    def ack(self, item):
        self.done.append(("ack", item.pr.number))
        return True

    def release(self, item, not_before):
        self.done.append(("release", item.pr.number, not_before))
        return True

    def renew(self, item):
        return True


class Process:
    def __init__(self, output):
        self.stdout, self.returncode = io.StringIO(output), 0

    def poll(self):
        return 0

    def terminate(self):
        self.returncode = -15

    def wait(self, timeout=None):
        return self.returncode


def plan(instruction):
    return steward.Result(model.Plan((), instruction), [])


WAIT = model.Wait("sentinel", "fp", "required checks are still running", False)
FIX = model.Fix(1, "ci", ("test",), "Failing on 1111: test")


def at(number=12, head="a" * 40):
    return model.Snapshot(ref=model.PRRef(SITE, number), state=model.PRState.OPEN, title="t", body="b", branch=f"feat-{number}", base="main",
                          author="cychien-land[bot]", head=head, receipts=(), conflicting=False, behind=False, armed=True,
                          labels=frozenset(), files=(), checks=(), threads=(), feedback=(), reviews=(), review_requested=frozenset(),
                          journal=())


def stuck(instruction=FIX, number=12, head="a" * 40):
    return steward.Result(model.Plan((), instruction), [], at(number, head))


class Work(Home):
    def runner(self, plans, output="done", inbox=None, events=None):
        calls = []

        def advance(cwd, request, caller, say=None):
            calls.append((request.pr, request.restack, caller))
            return plans.pop(0)

        spawned = []
        r = runner.Runner(runner.Config(RELAY, {"cychien/site": "/w"}), inbox or FakeInbox(), log=lambda line: None, advance=advance,
                          spawn=lambda argv, **kw: spawned.append((argv, kw["cwd"])) or Process(output), clock=lambda: 1000.0,
                          sleep=lambda s: None, stack_of=lambda pr: ("cychien/site/stack/9", (model.PRRef(SITE, 11), PR)),
                          event=(events.append if events is not None else (lambda event: None)))
        return r, calls, spawned

    def item(self, reasons=("ci",)):
        return runner.Item("cychien%2Fsite%2312@" + "a" * 32, PR, reasons)

    def test_an_item_next_settles_alone_is_acked_with_no_agent(self):
        r, calls, spawned = self.runner([plan(WAIT)])
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            r.work(self.item(("restack",)))
        self.assertEqual((r.inbox.done, spawned, calls), ([("ack", 12)], [], [(PR, True, None)]))

    def test_a_fix_starts_one_agent_under_a_runner_marker_and_the_item_is_acked_once_next_asks_nothing(self):
        r, calls, spawned = self.runner([plan(FIX), plan(WAIT)])
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            r.work(self.item())
        argv, cwd = spawned[0]
        session = argv[3]
        self.assertEqual((argv[:3], cwd), (["claude", "-p", "--session-id"], "/clones/site-0"))
        self.assertIn(f"python3 {runner.LAND_SCRIPT} --session claude:{session} next cychien/site#12", argv[4])
        self.assertTrue(argv[4].startswith("/auto Land https://github.com/cychien/site/pull/12."))
        marker = mode.load("claude", session)
        self.assertEqual((marker.origin, marker.scope, marker.pr, marker.bypass), (mode.RUNNER, ("cychien/site#11", "cychien/site#12"), PR, None))
        self.assertEqual(calls[1], (PR, False, ("claude", session)))
        self.assertEqual(r.inbox.done, [("ack", 12)])

    def test_a_merged_item_tells_each_chat_session_still_landing_it_and_starts_no_agent(self):
        mode.bind("claude", "waiting", PR, model.PRClass.PENDING)
        mode.bind("claude", "finished", PR, model.PRClass.PENDING)
        mode.finish("claude", "finished", model.Outcome.MERGED, PR)
        mode.bind("claude", "other", model.PRRef(SITE, 13), model.PRClass.PENDING)
        mode.start_runner("claude", "fixer", PR, (PR,))
        events = []
        r, calls, spawned = self.runner([], events=events)
        r.work(self.item(("ci", "merged")))
        self.assertEqual(events, [{"id": "merged:cychien/site#12:waiting", "kind": "merged", "pr": "cychien/site#12", "session": "waiting",
                                   "text": "cychien/site#12 merged: https://github.com/cychien/site/pull/12. Carry on with what waited on it."}])
        self.assertEqual((r.inbox.done, calls, spawned), ([("ack", 12)], [], []))

    def test_still_asked_after_the_agent_or_a_usage_limit_hands_the_item_back_for_later(self):
        r, _, _ = self.runner([plan(FIX), plan(FIX)])
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            r.work(self.item())
        self.assertEqual(r.inbox.done, [("release", 12, 1000.0 + runner.BUSY_S)])
        r, _, _ = self.runner([plan(FIX)], output="You've hit your usage limit.")
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            r.work(self.item())
        self.assertEqual(r.inbox.done, [("release", 12, 1000.0 + runner.LIMITED_S)])

    def test_a_stack_already_worked_hands_the_item_back_and_a_failure_never_acks(self):
        r, _, _ = self.runner([])
        r.slots.take("cychien/site/stack/9")
        r.work(self.item())
        self.assertEqual(r.inbox.done, [("release", 12, 1000.0 + runner.BUSY_S)])
        r, _, _ = self.runner([])
        with unittest.mock.patch.object(runner, "clone", side_effect=steward.StewardError("runner.json maps no checkout for cychien/site")):
            r.work(self.item())
        self.assertEqual(r.inbox.done, [("release", 12, 1000.0 + runner.BUSY_S)])

    def test_the_owner_stopping_the_agent_ends_it_and_closes_the_item(self):
        r, _, _ = self.runner([plan(FIX)])

        class Running(Process):
            def poll(self):
                return None if self.returncode == 0 else self.returncode

        def spawn(argv, **kw):
            runner.stop_path(PR).parent.mkdir(parents=True, exist_ok=True)
            runner.stop_path(PR).touch()
            return Running("")

        r.spawn = spawn
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            r.work(self.item())
        self.assertEqual((r.inbox.done, runner.stop_path(PR).exists()), ([("ack", 12)], False))

    def test_a_dead_connection_is_polled_again_with_backoff_up_to_thirty_seconds(self):
        naps = []
        r, _, _ = self.runner([])
        r.sleep = naps.append
        r.serve(rounds=7)
        self.assertEqual(naps, [1.0, 2.0, 4.0, 8.0, 16.0, 30.0, 30.0])


class ReviewFixes(Work):
    def test_a_renew_the_relay_cannot_answer_leaves_the_agent_running_and_only_a_lost_lease_ends_it(self):
        clock = [1000.0]
        answers = iter([None, None, False])

        class Box(FakeInbox):
            def renew(self, item):
                self.done.append("renew")
                return next(answers)

        class Running(Process):
            def __init__(self):
                super().__init__("")
                self.ended = False

            def poll(self):
                return None if not self.ended else 0

            def terminate(self):
                self.ended = True

        process = Running()
        r, _, _ = self.runner([plan(FIX)], inbox=Box())
        r.clock = lambda: clock[0]
        r.sleep = lambda s: clock.__setitem__(0, clock[0] + 60)
        r.spawn = lambda argv, **kw: process
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            r.work(self.item())
        self.assertEqual((r.inbox.done.count("renew"), process.ended, r.slots.free()), (3, True, 2))
        self.assertNotIn(("release", 12, unittest.mock.ANY), r.inbox.done)

    def test_two_agents_that_left_one_ask_as_it_was_close_the_item_and_only_a_new_ask_starts_another(self):
        r, _, spawned = self.runner([stuck(), stuck(), stuck(), stuck(), stuck()])
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            for _ in range(3):
                r.work(self.item())
        self.assertEqual(len(spawned), 2)
        self.assertEqual(r.inbox.done, [("release", 12, 1000.0 + runner.BUSY_S), ("ack", 12), ("ack", 12)])
        review = model.Fix(1, "review", (), "The owner asked: rename the flag")
        r, _, spawned = self.runner([stuck(review), stuck(WAIT)])
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            r.work(self.item())
        self.assertEqual((len(spawned), r.inbox.done), (1, [("ack", 12)]))

    def test_a_limit_a_lost_lease_a_stop_or_an_agent_that_cannot_start_spends_no_try(self):
        r, _, spawned = self.runner([stuck() for _ in range(3)], output="You've hit your usage credit limit")
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            for _ in range(3):
                r.work(self.item())
        self.assertEqual((len(spawned), set(r.inbox.done)), (3, {("release", 12, 1000.0 + runner.LIMITED_S)}))
        r, _, _ = self.runner([stuck(), stuck(), stuck(WAIT)])
        r.spawn = lambda argv, **kw: (_ for _ in ()).throw(FileNotFoundError(2, "No such file or directory", "claude"))
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            for _ in range(2):
                r.work(self.item())
            r.spawn = lambda argv, **kw: Process("done")
            r.work(self.item())
        self.assertEqual(r.inbox.done, [("release", 12, 1000.0 + runner.LIMITED_S)] * 2 + [("ack", 12)])
        self.assertEqual(runner.tries(runner.ask(stuck())), 0)

    def test_tries_are_kept_for_the_layer_next_worked_and_survive_a_second_runner(self):
        lower = stuck(number=11)
        r, _, _ = self.runner([lower, lower])
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            r.work(self.item())
        self.assertEqual((runner.tries(runner.ask(lower)), runner.tries(runner.ask(stuck()))), (1, 0))
        self.assertEqual(runner.add_try(runner.ask(lower)), 2)
        self.assertEqual(json.loads((runner.home() / "tries.json").read_text())["cychien/site#11"]["count"], 2)

    def test_a_stop_the_relay_did_not_take_holds_for_the_next_handout_and_an_old_one_is_dropped(self):
        now = 1_000_000.0

        class Down(FakeInbox):
            def ack(self, item):
                raise ConnectionError("asleep")

        class Running(Process):
            def poll(self):
                return None if self.returncode == 0 else self.returncode

        def spawn(argv, **kw):
            runner.stop_path(PR).parent.mkdir(parents=True, exist_ok=True)
            runner.stop_path(PR).touch()
            os.utime(runner.stop_path(PR), (now, now))
            return Running("")

        r, _, _ = self.runner([stuck()], inbox=Down())
        r.clock, r.spawn = (lambda: now), spawn
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            r.work(self.item())
        self.assertTrue(runner.stop_path(PR).exists())
        r, _, spawned = self.runner([stuck()])
        r.clock = lambda: now + 900
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            r.work(self.item())
        self.assertEqual((spawned, r.inbox.done, runner.stop_path(PR).exists()), ([], [("ack", 12)], False))
        runner.stop_path(PR).touch()
        os.utime(runner.stop_path(PR), (now - runner.STOP_S - 10,) * 2)
        r, _, spawned = self.runner([stuck(), stuck(WAIT)])
        r.clock = lambda: now
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            r.work(self.item())
        self.assertEqual((len(spawned), r.inbox.done, runner.stop_path(PR).exists()), (1, [("ack", 12)], False))

    def test_any_failure_hands_the_item_back_at_once_and_frees_its_slot(self):
        for error in (KeyError("x"), model.ConfigError("bad land.json"), RuntimeError("boom")):
            r, _, _ = self.runner([])
            r.advance = lambda *a, **k: (_ for _ in ()).throw(error)
            with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
                r.work(self.item())
            self.assertEqual((r.inbox.done, r.slots.free()), ([("release", 12, 1000.0 + runner.BUSY_S)], 2))
        r, _, _ = self.runner([])
        r.stack_of = lambda pr: (_ for _ in ()).throw(OSError("gateway down"))
        r.work(self.item())
        self.assertEqual(r.inbox.done, [("release", 12, 1000.0 + runner.BUSY_S)])

    def test_only_the_clis_own_limit_message_counts_as_a_usage_limit(self):
        for line in ("Claude: You've hit your 5-hour limit · resets 5:20pm", "Usage limit reached for today",
                     "You've hit your usage credit limit", "You've hit your monthly spend limit.", "You\u2019ve reached your Fable limit",
                     "You're out of usage credits"):
            self.assertTrue(runner.LIMIT.search(line), line)
        self.assertFalse(runner.LIMIT.search("guard keeps a usage limit registry; I checked it and pushed the fix"))


class Install(Home):
    def test_a_runner_serves_at_most_as_many_repositories_as_one_take_can_name(self):
        repos = {f"o/r{n}": "/w" for n in range(runner.REPOS_LIMIT)}
        self.assertEqual(len(runner.decode({"relay": RELAY, "repos": repos}).repos), runner.REPOS_LIMIT)
        with self.assertRaisesRegex(ValueError, f"repos maps 51 repositories; one runner serves at most {runner.REPOS_LIMIT}"):
            runner.decode({"relay": RELAY, "repos": {**repos, "o/extra": "/w"}})

    def test_setup_never_adds_a_repository_past_the_cap(self):
        repos = {f"o/r{n}": "/w" for n in range(runner.REPOS_LIMIT)}
        runner.save(runner.Config(RELAY, repos))
        before = runner.config_path().read_bytes()
        with tempfile.TemporaryDirectory() as tmp:
            subprocess.run(["git", "init", "-q", tmp], check=True)
            with self.assertRaisesRegex(ValueError, "one runner serves at most"):
                runner.add_repo(model.Repo("o", "extra"), tmp)
        self.assertEqual(runner.config_path().read_bytes(), before)

    def test_a_clone_finds_its_checkout_whatever_the_case_of_its_name(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = pathlib.Path(tmp) / "source"
            subprocess.run(["git", "init", "-q", "-b", "main", str(source)], check=True)
            subprocess.run(["git", "-C", str(source), "-c", "user.name=x", "-c", "user.email=x@e", "commit", "-q", "--allow-empty", "-m", "x"], check=True)
            subprocess.run(["git", "-C", str(source), "remote", "add", "origin", str(source)], check=True)
            runner.save(runner.Config(RELAY, {"Cychien/Site": str(source)}))
            with unittest.mock.patch.object(runner, "home", return_value=pathlib.Path(tmp) / "runner-home"):
                where = runner.clone(runner.load(), SITE, 0)
            self.assertTrue((pathlib.Path(where) / ".git").exists())

    def test_install_names_what_is_wrong_and_keeps_a_hand_set_agent(self):
        with tempfile.TemporaryDirectory() as tmp:
            main, linked = pathlib.Path(tmp) / "main", pathlib.Path(tmp) / "linked"
            subprocess.run(["git", "init", "-q", str(main)], check=True)
            subprocess.run(["git", "-C", str(main), "-c", "user.name=x", "-c", "user.email=x@e", "commit", "-q", "--allow-empty", "-m", "x"], check=True)
            subprocess.run(["git", "-C", str(main), "worktree", "add", "-q", str(linked)], check=True)
            for pairs, why in ((["a/b"], "give it as"), ([f"a/b={tmp}/nowhere"], "not a git checkout"), ([f"a/b={linked}"], "linked worktree")):
                with self.assertRaisesRegex(ValueError, why):
                    runner.install_config(RELAY, pairs)
            with self.assertRaisesRegex(ValueError, "--relay"):
                runner.install_config(None, [f"a/b={main}"])
            agent = ("claude", "-p", "--model", "claude-sonnet-5-5", "--session-id", "{session}", "{prompt}")
            runner.save(runner.Config(RELAY, {"a/b": str(main)}, agent, 1))
            again = runner.install_config(RELAY, [f"c/d={main}"])
            self.assertEqual((again.repos, again.agent, again.slots), ({"c/d": str(main.resolve())}, agent, 1))

    def test_a_clone_starts_each_item_with_no_branch_and_no_change_of_the_last(self):
        with tempfile.TemporaryDirectory() as tmp:
            where = pathlib.Path(tmp)
            git = lambda *a: subprocess.run(["git", "-C", tmp, *a], check=True, capture_output=True, text=True).stdout.strip()
            git("init", "-q", "-b", "main")
            git("-c", "user.name=x", "-c", "user.email=x@e", "commit", "-q", "--allow-empty", "-m", "x")
            git("switch", "-q", "-c", "feat-x")
            (where / "left.txt").write_text("an agent's leftover\n")
            git("add", "left.txt")
            git("-c", "user.name=x", "-c", "user.email=x@e", "commit", "-q", "-m", "stopped work")
            (where / "dirty.txt").write_text("x\n")
            runner.clean(tmp)
            self.assertEqual((git("for-each-ref", "refs/heads"), git("status", "--porcelain")), ("", ""))

    def test_a_clone_is_cleaned_of_an_agents_worktrees_and_a_merge_it_left_half_done(self):
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as outside:
            where = pathlib.Path(tmp)
            git = lambda *a: subprocess.run(["git", "-C", tmp, "-c", "user.name=x", "-c", "user.email=x@e", *a], capture_output=True, text=True)
            git("init", "-q", "-b", "main")
            (where / "a.txt").write_text("base\n")
            git("add", "a.txt")
            git("commit", "-q", "-m", "base")
            git("switch", "-q", "-c", "feat-x")
            (where / "a.txt").write_text("ours\n")
            git("commit", "-qam", "ours")
            git("switch", "-q", "main")
            (where / "a.txt").write_text("theirs\n")
            git("commit", "-qam", "theirs")
            git("switch", "-q", "feat-x")
            self.assertNotEqual(git("merge", "main").returncode, 0)
            git("worktree", "add", "-q", "-b", "agent-side", str(where / ".claude" / "worktrees" / "side"))
            git("worktree", "add", "-q", "-b", "agent-out", f"{outside}/out")
            runner.clean(tmp)
            listed = git("worktree", "list", "--porcelain").stdout
            self.assertEqual((git("for-each-ref", "refs/heads").stdout, git("status", "--porcelain").stdout, listed.count("worktree ")),
                             ("", "", 1))


class Launchd(Home):
    def test_a_failed_install_says_truly_what_runs_after_it(self):
        target = pathlib.Path(self.tmp.name) / "agents" / f"{service.LABEL}.plist"
        target.parent.mkdir(parents=True)
        calls = []

        def run(codes):
            answers = iter(codes)

            def call(argv, **kw):
                calls.append(argv[1])
                return subprocess.CompletedProcess(argv, 0 if argv[1] == "bootout" else next(answers), "", "Input/output error")
            return call

        with unittest.mock.patch.object(service, "plist_path", return_value=target):
            self.assertIn("started", service.install(b"new", run([5, 5, 0]), sleep=lambda s: None))
            self.assertEqual((calls, target.read_bytes()), (["bootout", "bootstrap", "bootstrap", "bootstrap"], b"new"))
            with self.assertRaisesRegex(OSError, "Input/output error\\); the runner as it was is back"):
                service.install(b"newer", run([5] * service.BOOTSTRAP_TRIES + [0]), sleep=lambda s: None)
            self.assertEqual(target.read_bytes(), b"new")
            with self.assertRaisesRegex(OSError, "did not start again .*no runner runs until the next login or install"):
                service.install(b"newer", run([5] * 2 * service.BOOTSTRAP_TRIES), sleep=lambda s: None)
            target.unlink()
            with self.assertRaisesRegex(OSError, "nothing is installed"):
                service.install(b"first", run([5] * service.BOOTSTRAP_TRIES), sleep=lambda s: None)
            self.assertFalse(target.exists())

    def test_the_config_of_before_is_back_before_launchd_starts_the_old_runner_again(self):
        target = pathlib.Path(self.tmp.name) / "agents" / f"{service.LABEL}.plist"
        target.parent.mkdir(parents=True)
        target.write_bytes(b"old")
        order = []

        def run(argv, **kw):
            order.append(argv[1])
            return subprocess.CompletedProcess(argv, 0 if argv[1] == "bootout" or order.count("restore") else 5, "", "Input/output error")

        with unittest.mock.patch.object(service, "plist_path", return_value=target):
            with self.assertRaisesRegex(OSError, "the runner as it was is back"):
                service.install(b"new", run, sleep=lambda s: None, restore=lambda: order.append("restore"))
        self.assertEqual(order, ["bootout", *["bootstrap"] * service.BOOTSTRAP_TRIES, "restore", "bootstrap"])

    def test_uninstall_keeps_the_plist_while_launchd_still_runs_the_job(self):
        target = pathlib.Path(self.tmp.name) / "agents" / f"{service.LABEL}.plist"
        target.parent.mkdir(parents=True)
        target.write_bytes(b"plist")
        run = lambda argv, **kw: subprocess.CompletedProcess(argv, 5 if argv[1] == "bootout" else 0, "", "Input/output error")
        with unittest.mock.patch.object(service, "plist_path", return_value=target):
            with self.assertRaisesRegex(OSError, "still runs"):
                service.uninstall(run)
            self.assertTrue(target.exists())
            gone = lambda argv, **kw: subprocess.CompletedProcess(argv, 3 if argv[1] == "bootout" else 113, "", "No such process")
            self.assertIn("removed", service.uninstall(gone))
        self.assertFalse(target.exists())


class CrossReview(Work):
    def test_the_agent_is_told_a_next_line_the_cli_accepts(self):
        args = land.parser().parse_args(["--session", "claude:s", "next", "cychien/site#12"])
        self.assertEqual((args.session, args.verb, args.pr), ("claude:s", "next", "cychien/site#12"))

    def test_a_layer_the_runner_cannot_restack_by_itself_is_asked_of_an_agent(self):
        conflict = steward.RestackConflict("https://github.com/cychien/site/pull/12 cannot be rebased onto lower by itself (a conflict)", "a" * 40)
        answers = [conflict, plan(WAIT)]
        r, calls, spawned = self.runner([])
        r.advance = lambda cwd, request, caller, say=None: calls.append((request.restack, caller)) or (
            (_ for _ in ()).throw(answers.pop(0)) if isinstance(answers[0], Exception) else answers.pop(0))
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            r.work(self.item(("restack",)))
        self.assertEqual((len(spawned), r.inbox.done), (1, [("ack", 12)]))
        self.assertIn("cannot be rebased onto lower by itself", spawned[0][0][4])
        self.assertEqual([restack for restack, _ in calls], [True, False])

    def test_a_lease_the_relay_never_renews_ends_the_agent_and_nothing_more_is_written(self):
        clock = [1000.0]

        class Silent(FakeInbox):
            def renew(self, item):
                self.done.append("renew")
                return None

        class Running(Process):
            def poll(self):
                return None if self.returncode == 0 else self.returncode

        r, calls, _ = self.runner([plan(FIX)], inbox=Silent())
        r.clock = lambda: clock[0]
        r.sleep = lambda s: clock.__setitem__(0, clock[0] + 60)
        r.spawn = lambda argv, **kw: Running("")
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            r.work(self.item())
        self.assertEqual((len(calls), [d for d in r.inbox.done if d != "renew"], clock[0] >= 1000.0 + runner.LEASE_S), (1, [], True))

    def test_a_lease_lost_while_the_agent_ran_leaves_the_final_next_unrun(self):
        class Lost(FakeInbox):
            def renew(self, item):
                return False

        r, calls, spawned = self.runner([plan(FIX), plan(WAIT)], inbox=Lost())
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            r.work(self.item())
        self.assertEqual((len(spawned), len(calls), r.inbox.done), (1, 1, []))

    def test_ending_an_agent_ends_what_it_started_too(self):
        with tempfile.TemporaryDirectory() as tmp:
            child = pathlib.Path(tmp) / "child"
            process = subprocess.Popen(["sh", "-c", f"sleep 300 & echo $! > {child}; wait"], start_new_session=True)
            for _ in range(100):
                if child.exists() and child.read_text().strip():
                    break
                time.sleep(0.05)
            pid = int(child.read_text())
            r, _, _ = self.runner([])
            r._end(process)
            for _ in range(100):
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    break
                time.sleep(0.05)
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)

    def test_one_runner_serves_a_machine(self):
        with runner.only_runner():
            with self.assertRaisesRegex(OSError, f"another runner already serves this machine \\(pid {os.getpid()}\\)"):
                with runner.only_runner():
                    pass
        with runner.only_runner():
            pass

    def test_stop_files_live_where_no_agent_tool_may_write_and_name_owner_and_repo_apart(self):
        one, two = model.PRRef(model.Repo("a-b", "c"), 1), model.PRRef(model.Repo("a", "b-c"), 1)
        self.assertNotEqual(runner.stop_path(one), runner.stop_path(two))
        self.assertTrue(runner.stop_path(PR).is_relative_to(paths.home()))
        wrote = commands.call_writes("Write", {"file_path": str(runner.stop_path(PR)), "content": ""}, "/w", paths.home())
        self.assertTrue(wrote)


class FixReview(Work):
    def test_an_agent_that_left_the_head_where_it_was_spends_a_try_whatever_next_asks_after_it(self):
        other = model.Fix(1, "ci", ("lint",), "Failing on 1111: lint")
        r, _, spawned = self.runner([stuck(), stuck(other), stuck(), stuck(other)])
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            for _ in range(2):
                r.work(self.item())
        self.assertEqual((len(spawned), r.inbox.done), (2, [("release", 12, 1000.0 + runner.BUSY_S), ("ack", 12)]))

    def test_a_lease_the_relay_takes_back_while_next_runs_stops_every_write_for_the_item(self):
        class Gone(FakeInbox):
            def renew(self, item):
                return False

        r, _, spawned = self.runner([], inbox=Gone())
        r.advance = lambda *a, **k: time.sleep(0.3) or plan(FIX)
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"), unittest.mock.patch.object(runner, "RENEW_S", 0.05):
            r.work(self.item())
        self.assertEqual((spawned, r.inbox.done, r.slots.free()), ([], [], 2))

    def test_a_child_that_ignores_sigterm_is_killed_with_its_group(self):
        with tempfile.TemporaryDirectory() as tmp:
            child = pathlib.Path(tmp) / "child"
            process = subprocess.Popen(["sh", "-c", f"trap '' TERM; sleep 300 & echo $! > {child}; wait"], start_new_session=True)
            for _ in range(100):
                if child.exists() and child.read_text().strip():
                    break
                time.sleep(0.05)
            pid = int(child.read_text())
            r, _, _ = self.runner([])
            with unittest.mock.patch.object(runner, "END_S", 0.5):
                r._end(process)
            for _ in range(50):
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    break
                time.sleep(0.05)
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)

    def test_the_agent_runs_outside_any_autonomous_run_of_the_runners_caller(self):
        seen = []
        r, _, _ = self.runner([plan(FIX), plan(WAIT)])
        r.spawn = lambda argv, **kw: seen.append(kw["env"]) or Process("done")
        with unittest.mock.patch.dict(os.environ, {"AUTORUN_DELEGATE": "1", "AUTORUN_RUN": "r-1"}), \
                unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            r.work(self.item())
        self.assertEqual((seen[0].get("AUTORUN_BOUNDARY_PID"), "AUTORUN_DELEGATE" in seen[0], "AUTORUN_RUN" in seen[0]),
                         (str(os.getpid()), False, False))

    def test_off_macos_install_writes_runner_json_and_starts_no_service(self):
        args = types.SimpleNamespace(verb="install", relay=RELAY, repo=["c/d=/w/d"], apply=True, pr=None)
        out = io.StringIO()
        with unittest.mock.patch.object(runner, "install_config", return_value=runner.Config(RELAY, {"c/d": "/w/d"})), \
                unittest.mock.patch.object(service, "supported", return_value=False), \
                unittest.mock.patch.object(service, "login_path", side_effect=AssertionError("no login shell")), \
                unittest.mock.patch.object(service, "install", side_effect=AssertionError("no launchd")), \
                unittest.mock.patch("sys.stdout", out):
            self.assertEqual(land.cmd_runner(args), 0)
            self.assertEqual(land.cmd_runner(types.SimpleNamespace(verb="status", pr=None)), 0)
        self.assertEqual(runner.load().repos, {"c/d": "/w/d"})
        self.assertEqual(out.getvalue().splitlines()[-2:],
                         [service.UNSUPPORTED, f"relay {RELAY}; repos c/d; {runner.load().slots} slots"])

    def test_a_name_that_is_no_github_name_never_becomes_a_path(self):
        for owner, name in (("..", "x"), ("a", ".."), ("a/b", "c"), (".", "x")):
            with self.assertRaises(ValueError):
                runner.stop_path(model.PRRef(model.Repo(owner, name), 1))

    def test_an_install_that_fails_anywhere_puts_runner_json_back(self):
        runner.save(runner.Config(RELAY, {"a/b": "/w/b"}))
        before = runner.config_path().read_bytes()
        args = types.SimpleNamespace(verb="install", relay="https://other.example", repo=["c/d=/w/d"], apply=True, pr=None)
        with unittest.mock.patch.object(runner, "install_config", return_value=runner.Config("https://other.example", {"c/d": "/w/d"})), \
                unittest.mock.patch.object(service, "supported", return_value=True), \
                unittest.mock.patch.object(service, "login_path", return_value="/usr/bin"), \
                unittest.mock.patch.object(service, "install", side_effect=PermissionError(13, "Permission denied")), \
                unittest.mock.patch("sys.stdout", io.StringIO()), unittest.mock.patch("sys.stderr", io.StringIO()):
            self.assertEqual(land.cmd_runner(args), 1)
        self.assertEqual(runner.config_path().read_bytes(), before)


class Redirect(Home):
    def test_a_redirect_from_the_relay_is_never_followed_with_the_machine_token(self):
        seen = []

        class Elsewhere(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                seen.append(self.headers.get("Authorization"))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"items": []}')

            def log_message(self, *a):
                pass

        other = http.server.HTTPServer(("127.0.0.1", 0), Elsewhere)

        class Moved(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(302)
                self.send_header("Location", f"http://127.0.0.1:{other.server_port}/v1/inbox")
                self.end_headers()

            def log_message(self, *a):
                pass

        relay = http.server.HTTPServer(("127.0.0.1", 0), Moved)
        for server in (other, relay):
            threading.Thread(target=server.serve_forever, daemon=True).start()
            self.addCleanup(server.shutdown)
        with self.assertRaisesRegex(ConnectionError, "the relay answered 302"):
            runner.Inbox(f"http://127.0.0.1:{relay.server_port}", token="sg_secret").take(0, 1)
        self.assertEqual(seen, [])


class Drain(Work):
    def test_a_drain_works_what_is_available_for_its_repositories_and_returns_once_none_is_left(self):
        inbox = FakeInbox([self.item()], empty_answers=True)
        r, _, spawned = self.runner([plan(WAIT)], inbox=inbox)
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"), \
                unittest.mock.patch.object(runner, "load", side_effect=FileNotFoundError):
            r.drain()
        self.assertEqual((inbox.done, spawned), ([("ack", 12)], []))
        self.assertEqual(inbox.asked[0], (0, runner.SLOTS, ("cychien/site",)))
        self.assertEqual(inbox.asked[-1][0], 0)

    def test_a_drain_with_nothing_to_do_returns_at_once(self):
        inbox = FakeInbox(empty_answers=True)
        r, calls, _ = self.runner([], inbox=inbox)
        with unittest.mock.patch.object(runner, "load", side_effect=FileNotFoundError):
            r.drain()
        self.assertEqual((len(inbox.asked), calls), (1, []))

    def test_an_inbox_that_does_not_answer_ends_the_drain(self):
        r, calls, _ = self.runner([], inbox=FakeInbox())
        with unittest.mock.patch.object(runner, "load", side_effect=FileNotFoundError):
            r.drain()
        self.assertEqual(calls, [])

    def test_a_halted_drain_takes_nothing(self):
        inbox = FakeInbox([self.item()], empty_answers=True)
        r, calls, _ = self.runner([], inbox=inbox)
        r.halt.set()
        r.drain()
        self.assertEqual((inbox.asked, calls), ([], []))

    def test_the_takers_repositories_come_from_runner_json_as_it_is_now(self):
        inbox = FakeInbox(empty_answers=True)
        r, _, _ = self.runner([], inbox=inbox)
        with unittest.mock.patch.object(runner, "load", return_value=runner.Config(RELAY, {"cychien/site": "/w", "cychien/blog": "/b"})):
            r.drain()
        self.assertEqual(inbox.asked, [(0, runner.SLOTS, ("cychien/blog", "cychien/site"))])


class Events(Work):
    def run_item(self, plans, output="done"):
        events = []
        r, _, _ = self.runner(plans, output=output, events=events)
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            r.work(self.item())
        return r, [(e["kind"], e["pr"], e["text"]) for e in events], events

    def test_an_agent_that_fixes_the_pull_request_is_told_as_it_starts_and_ends(self):
        _, told, raw = self.run_item([plan(FIX), plan(WAIT)])
        url = "https://github.com/cychien/site/pull/12"
        self.assertEqual(told, [
            ("started", "cychien/site#12", f"cychien/site#12: Fix round 1 of 2 (ci): test. An agent is working on it (attempt 1 of 2). {url}"),
            ("fixed", "cychien/site#12", f"cychien/site#12: the agent's fix is pushed, and land watches the pull request again. {url}"),
        ])
        self.assertEqual(len({e["id"] for e in raw}), 2)

    def test_a_usage_limit_is_told_with_when_it_is_tried_again(self):
        _, told, _ = self.run_item([plan(FIX)], output="You've hit your usage limit.")
        self.assertEqual([k for k, _, _ in told], ["started", "limited"])
        self.assertEqual(told[1][2], "cychien/site#12: the agent hit the usage limit; it is tried again in 30 minutes.")

    def test_two_agents_that_left_the_head_where_it_was_are_told_once_as_left_for_the_owner(self):
        _, first, _ = self.run_item([stuck(), stuck()])
        _, second, _ = self.run_item([stuck(), stuck()])
        _, third, _ = self.run_item([stuck()])
        self.assertEqual(([k for k, _, _ in first], [k for k, _, _ in second], third), (["started", "again"], ["started", "left"], []))
        self.assertIn("2 agents could not move it, so it is left for you until GitHub shows something new.", second[1][2])

    def test_an_agent_that_left_the_head_unchanged_is_not_told_as_a_push(self):
        _, unchanged, _ = self.run_item([stuck(), stuck()])
        _, moved, _ = self.run_item([stuck(), stuck(head="b" * 40)])
        self.assertEqual(unchanged[1][2], "cychien/site#12: the agent left it unchanged; another agent takes it next.")
        self.assertEqual(moved[1][2], "cychien/site#12: the agent pushed a change, and the pull request still needs work; "
                                      "another agent takes it next.")

    def test_every_started_agent_is_told_ending_when_its_lease_is_lost_or_its_run_fails(self):
        class Lost(FakeInbox):
            def renew(self, item):
                return False

        events = []
        r, _, _ = self.runner([plan(FIX)], inbox=Lost(), events=events)
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            r.work(self.item())
        self.assertEqual([(e["kind"], e["text"]) for e in events][1:], [
            ("interrupted", "cychien/site#12: the agent stopped because its hold on this work ran out; it is tried again.")])
        events.clear()
        r, _, _ = self.runner([plan(FIX)], events=events)
        r.advance = lambda *a, **kw: (_ for _ in ()).throw(steward.StewardError("gh failed")) if events else plan(FIX)
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            r.work(self.item())
        self.assertEqual([(e["kind"], e["text"]) for e in events][1:], [
            ("interrupted", "cychien/site#12: the agent stopped because its run ended early; it is tried again.")])

    def test_a_halt_ends_the_running_agent_and_hands_its_item_back_at_once(self):
        events = []
        inbox = FakeInbox([self.item()], empty_answers=True)
        r, _, _ = self.runner([plan(FIX)], inbox=inbox, events=events)
        ended = []

        class Running(Process):
            def poll(self):
                r.halt.set()
                return None if not ended else self.returncode

            def terminate(self):
                ended.append(True)
                self.returncode = -15

        r.spawn = lambda argv, **kw: Running("")
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"), \
                unittest.mock.patch.object(runner, "load", side_effect=FileNotFoundError):
            r.drain()
        self.assertEqual((ended, inbox.done, [e["kind"] for e in events]), ([True], [("release", 12, 1000.0)], ["started", "interrupted"]))
        self.assertEqual(events[1]["text"], "cychien/site#12: the agent stopped because this machine stopped its runner; it is tried again.")

    def test_an_agent_that_exits_on_the_runners_sigterm_is_interrupted_and_never_told_fixed(self):
        events = []
        r, _, _ = self.runner([plan(FIX), plan(WAIT)], events=events)

        class Dies(Process):
            asked = False

            def poll(self):
                if not self.asked:
                    self.asked = True
                    r.shut_down()
                return None if self.returncode == 0 else self.returncode

        r.spawn = lambda argv, **kw: Dies("")
        with unittest.mock.patch.object(runner, "clone", return_value="/clones/site-0"):
            r.work(self.item())
        self.assertEqual(([e["kind"] for e in events], r.inbox.done, r.agents), (["started", "interrupted"], [("release", 12, 1000.0)], set()))

    def test_an_event_is_one_json_line_the_box_reads(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            runner.print_event({"id": "e", "kind": "fixed", "pr": "a/b#1", "text": "t"})
        self.assertEqual(json.loads(out.getvalue()), {"land": {"id": "e", "kind": "fixed", "pr": "a/b#1", "text": "t"}})


class InboxClient(unittest.TestCase):
    def test_the_inbox_is_read_and_answered_under_the_machine_token(self):
        sent = []

        def send(method, url, body, timeout):
            sent.append((method, url, json.loads(body) if body else None, timeout))
            if method == "GET":
                return 200, json.dumps({"items": [{"id": "x@" + "b" * 32, "repo": "cychien/site", "number": 12, "reasons": ["ci"]}]})
            return 204, ""

        box = runner.Inbox(RELAY, token="sg_machine", send=send)
        [item] = box.take(50, 2)
        self.assertEqual(item, runner.Item("x@" + "b" * 32, PR, ("ci",)))
        self.assertTrue(box.ack(item) and box.release(item, 1234.0) and box.renew(item))
        self.assertEqual(sent[0], ("GET", f"{RELAY}/v1/inbox?wait=50&limit=2", None, 65))
        self.assertEqual([s[1].rsplit("/", 1)[1] for s in sent[1:]], ["ack", "release", "renew"])
        self.assertEqual(sent[2][2], {"not_before": 1234.0})
        box.take(0, 1, ("cychien/site", "cychien/blog"))
        self.assertEqual(sent[-1][1], f"{RELAY}/v1/inbox?wait=0&limit=1&repo=cychien/site&repo=cychien/blog")


class Hooks(Home):
    def test_a_runner_sessions_prompt_never_records_a_waiver_and_its_next_stays_in_its_stack(self):
        mode.start_runner("claude", "r1", PR, (model.PRRef(SITE, 11),))
        event = type("Event", (), {"prompt": "這次不用給我 review, ship it", "agent": "claude", "session": "r1", "cwd": "/w",
                                   "can_inject": True, "agent_id": None, "kind": "prompt"})()
        with unittest.mock.patch.object(hooks, "is_delegate", return_value=False):
            self.assertEqual(hooks.on_prompt(event), hooks.PASS)
        self.assertIsNone(mode.load("claude", "r1").bypass)
        for request in (steward.Request(pr=model.PRRef(SITE, 30)), steward.Request(pr=model.PRRef(model.Repo("other", "site"), 12)),
                        steward.Request(title="feat: new work", body="## Scope\n\nx\n")):
            with self.assertRaisesRegex(steward.StewardError, "it lands only those, and opens nothing"):
                steward.advance("/nowhere", request, ("claude", "r1"))

    def test_installing_running_or_stopping_the_runner_is_the_users_act_in_an_autonomous_run(self):
        for verb in ("install", "run", "drain", "stop", "uninstall"):
            [write] = commands.writes(f"python3 /x/land.py runner {verb}", "/w")
            [moved] = commands.writes(f"python3 /x/land.py runner --apply {verb} --relay https://r --repo a/b=/p", "/w")
            self.assertEqual(moved.kind, commands.WriteKind.LAND_RUNNER)
            self.assertEqual(write.kind, commands.WriteKind.LAND_RUNNER)
            self.assertEqual(hooks.deny_reason(write, False, None, True, False), hooks.RUNNER_IS_THE_USERS)
            self.assertIsNone(hooks.deny_reason(write, False, None, False, False))
        self.assertEqual(commands.writes("python3 /x/land.py runner status", "/w"), [])


if __name__ == "__main__":
    unittest.main()
