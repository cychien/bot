"""skit: install bundles with the shared bundle, keep them current, and say what is wrong, without Node."""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
GIT_ENV = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}


class Harness(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = pathlib.Path(self.tmp.name).resolve()
        self.home = self.base / "home"
        (self.home / ".claude").mkdir(parents=True)
        (self.home / ".codex").mkdir()
        self.repo = self.base / "repo"
        shutil.copytree(ROOT / "skit", self.repo / "skit", ignore=shutil.ignore_patterns("__pycache__"))
        shutil.copy(ROOT / "install.py", self.repo / "install.py")
        shutil.copytree(ROOT / "skills" / "shared" / "hook-runtime", self.repo / "skills" / "shared" / "hook-runtime",
                        ignore=shutil.ignore_patterns("__pycache__"))
        for bundle, name in (("shared", "base"), ("seo", "seo-a"), ("seo", "seo-b"), ("eng", "eng-a")):
            self.skill(bundle, name)
        self.git("init", "-q", "-b", "main")
        self.commit()
        path = os.pathsep.join([str(self.home / ".local" / "bin"), os.path.dirname(shutil.which("git")), os.path.dirname(sys.executable),
                                "/usr/bin", "/bin"])
        self.env = {"PATH": path, "HOME": str(self.home), "SKIT_REPO": f"file://{self.repo}", **GIT_ENV}

    def skill(self, bundle, name, extra=""):
        folder = self.repo / "skills" / bundle / name
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "SKILL.md").write_text(f"---\nname: {name}\ndescription: x\n---\n\n# {name}\n{extra}")

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.repo, check=True, capture_output=True, env={**os.environ, **GIT_ENV})

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "-qm", "change")

    def bootstrap(self, *args):
        """What `curl ... | python3 - <args>` runs."""
        return subprocess.run([sys.executable, "-", *args], input=(self.repo / "install.py").read_text(), cwd=self.base,
                              capture_output=True, text=True, env=self.env)

    def skit(self, *args, ok=True):
        r = subprocess.run(["skit", *args], cwd=self.base, capture_output=True, text=True, env=self.env)
        self.assertEqual(r.returncode == 0, ok, r.stdout + r.stderr)
        return r.stdout + r.stderr

    def store(self, name=""):
        return self.home / ".agents" / "skills" / name

    def claude(self, name=""):
        return self.home / ".claude" / "skills" / name

    def installed(self):
        return sorted(p.name for p in self.store().iterdir())


class Install(Harness):
    def test_the_one_liner_installs_a_bundle_with_shared_links_claude_and_registers_hooks(self):
        r = self.bootstrap("seo")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("skit: installed", r.stdout)
        self.assertEqual(self.installed(), ["base", "hook-runtime", "seo-a", "seo-b"])
        self.assertTrue(self.claude("seo-a").is_symlink())
        self.assertEqual(os.path.realpath(self.claude("seo-a")), str(self.store("seo-a")))
        self.assertFalse(self.store("seo-a").is_symlink())
        settings = json.loads((self.home / ".claude" / "settings.json").read_text())
        self.assertIn("hook_runtime_dispatch.py claude PreToolUse", json.dumps(settings))
        self.assertIn("hook_runtime_dispatch.py codex PreToolUse", (self.home / ".codex" / "hooks.json").read_text())
        self.assertIn("everything is installed as recorded", self.skit("doctor"))
        listed = self.skit("list", "--available")
        self.assertIn("selected: shared, seo", listed)
        self.assertIn("eng: eng-a\n", listed)

    def test_an_agent_choice_limits_links_and_hooks_and_dropping_one_removes_them(self):
        self.bootstrap("eng", "--agent", "claude", "--agent", "codex")
        self.assertTrue(self.claude("eng-a").is_symlink())
        self.skit("install", "--agent", "codex")
        self.assertFalse(self.claude("eng-a").exists())
        self.assertNotIn("hook_runtime_dispatch", (self.home / ".claude" / "settings.json").read_text())
        self.assertIn("hook_runtime_dispatch", (self.home / ".codex" / "hooks.json").read_text())
        self.assertIn("claude is on this machine", self.skit("doctor"))

    def test_no_hooks_installs_skills_without_touching_agent_configs(self):
        self.bootstrap("seo", "--no-hooks")
        self.assertFalse((self.home / ".claude" / "settings.json").exists())
        self.assertIn("hooks off", self.skit("list"))

    def test_an_unknown_target_names_the_bundles(self):
        r = self.bootstrap("nope")
        self.assertEqual(r.returncode, 1)
        self.assertIn("no bundle or skill named nope. Bundles: eng, seo, shared", r.stderr)

    def test_never_overwrites_what_it_did_not_install_unless_forced_and_then_backs_it_up(self):
        mine = self.store("seo-a")
        mine.mkdir(parents=True)
        (mine / "SKILL.md").write_text("mine")
        r = self.bootstrap("seo")
        self.assertEqual(r.returncode, 1)
        self.assertIn(f"conflict: {mine} exists and skit did not install it", r.stdout)
        self.assertEqual((mine / "SKILL.md").read_text(), "mine")
        self.assertIn("seo-b", self.installed())
        out = self.skit("install", "--force")
        self.assertIn("backed up", out)
        self.assertIn("# seo-a", (mine / "SKILL.md").read_text())
        self.assertEqual(next((self.home / ".agents" / "skit" / "backups").rglob("SKILL.md")).read_text(), "mine")


    def test_a_rerun_with_another_ref_moves_the_checkout_to_it_and_a_rerun_with_the_same_ref_leaves_it(self):
        self.assertEqual(self.bootstrap("seo").returncode, 0)
        self.git("checkout", "-q", "-b", "next")
        self.skill("seo", "seo-c")
        self.commit()
        self.git("checkout", "-q", "main")
        checkout = self.home / ".agents" / "skit" / "source"
        next_commit = subprocess.run(["git", "rev-parse", "next"], cwd=self.repo, capture_output=True, text=True).stdout.strip()
        r = self.bootstrap("seo", "--ref", "next")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.installed(), ["base", "hook-runtime", "seo-a", "seo-b", "seo-c"])
        head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=checkout, capture_output=True, text=True).stdout.strip()
        self.assertEqual(head, next_commit)
        self.assertIn(f"source: file://{self.repo} at main -> file://{self.repo} at next", r.stdout)
        self.assertIn(f"source: file://{self.repo} at next", self.skit("list"))
        self.git("checkout", "-q", "next")
        self.skill("seo", "seo-d")
        self.commit()
        r = self.bootstrap("seo", "--ref", "next")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertNotIn("source:", r.stdout)
        self.assertNotIn("seo-d", self.installed())

    def test_a_ref_switch_that_names_an_unknown_target_leaves_the_checkout_at_the_ref_the_state_names(self):
        self.assertEqual(self.bootstrap("seo").returncode, 0)
        self.git("checkout", "-q", "-b", "next")
        self.skill("seo", "seo-c")
        self.commit()
        self.git("checkout", "-q", "main")
        checkout = self.home / ".agents" / "skit" / "source"
        main_commit = subprocess.run(["git", "rev-parse", "main"], cwd=self.repo, capture_output=True, text=True).stdout.strip()
        self.assertIn("no bundle or skill named nope", self.skit("install", "nope", "--ref", "next", ok=False))
        head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=checkout, capture_output=True, text=True).stdout.strip()
        self.assertEqual(head, main_commit)
        self.skit("install", "seo", "--ref", "main")
        self.assertEqual(self.installed(), ["base", "hook-runtime", "seo-a", "seo-b"])
        self.assertIn(f"source: file://{self.repo} at main, commit {main_commit[:7]}", self.skit("list"))


class Instructions(Harness):
    def agents_md(self, text):
        (self.repo / "global").mkdir(exist_ok=True)
        (self.repo / "global" / "AGENTS.md").write_text(text)

    def test_the_global_agents_md_is_installed_linked_for_claude_and_follows_the_source(self):
        self.agents_md("rule one\n")
        self.commit()
        self.assertEqual(self.bootstrap("seo").returncode, 0)
        placed = self.home / ".agents" / "AGENTS.md"
        link = self.home / ".claude" / "CLAUDE.md"
        self.assertEqual(placed.read_text(), "rule one\n")
        self.assertTrue(link.is_symlink())
        self.assertEqual(os.path.realpath(link), str(placed))
        self.agents_md("rule two\n")
        self.commit()
        self.assertIn("updated 1: AGENTS.md", self.skit("update"))
        self.assertEqual(link.read_text(), "rule two\n")
        (self.repo / "global" / "AGENTS.md").unlink()
        self.commit()
        self.assertIn("removed 1: AGENTS.md", self.skit("update"))
        self.assertFalse(placed.exists() or link.is_symlink())

    def test_no_instructions_keeps_the_global_agents_md_off_until_instructions_turns_it_back_on(self):
        self.agents_md("rule one\n")
        self.commit()
        placed, link = self.home / ".agents" / "AGENTS.md", self.home / ".claude" / "CLAUDE.md"
        self.assertEqual(self.bootstrap("seo").returncode, 0)
        self.assertTrue(link.is_symlink())
        self.skit("install", "eng", "--no-instructions")
        self.assertFalse(placed.exists() or link.is_symlink())
        self.assertIn("global instructions off", self.skit("list"))
        self.skit("update")
        self.skit("install", "eng")
        self.assertFalse(link.is_symlink())
        self.skit("install", "--instructions")
        self.assertEqual(link.read_text(), "rule one\n")

    def test_a_claude_md_skit_did_not_make_is_left_alone(self):
        self.agents_md("shared rules\n")
        self.commit()
        (self.home / ".claude" / "CLAUDE.md").write_text("this machine's own")
        r = self.bootstrap("seo")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("CLAUDE.md alone", r.stdout)
        self.assertEqual((self.home / ".claude" / "CLAUDE.md").read_text(), "this machine's own")
        self.assertEqual((self.home / ".agents" / "AGENTS.md").read_text(), "shared rules\n")

    def test_uninstall_removes_the_agents_md_and_its_link(self):
        self.agents_md("rules\n")
        self.commit()
        self.bootstrap("seo")
        self.skit("uninstall")
        self.assertFalse((self.home / ".agents" / "AGENTS.md").exists())
        self.assertFalse((self.home / ".claude" / "CLAUDE.md").is_symlink())


class NothingSelected(Harness):
    def test_a_bare_install_keeps_the_source_current_and_places_nothing_until_something_is_selected_or_after_it_goes(self):
        (self.repo / "global").mkdir()
        (self.repo / "global" / "AGENTS.md").write_text("rule\n")
        self.commit()
        claude_md, settings = self.home / ".claude" / "CLAUDE.md", self.home / ".claude" / "settings.json"
        placed = lambda: sorted(p.name for p in self.store().iterdir()) if self.store().is_dir() else []

        self.assertEqual(self.bootstrap("--agent", "claude").returncode, 0)
        self.assertEqual((placed(), claude_md.exists(), settings.exists()), ([], False, False))
        self.skill("seo", "seo-c")
        self.commit()
        self.skit("update")
        checkout = self.home / ".agents" / "skit" / "source"
        self.assertTrue((checkout / "skills" / "seo" / "seo-c").is_dir())
        self.assertEqual(placed(), [])

        self.skit("install", "eng")
        self.assertEqual(placed(), ["base", "eng-a", "hook-runtime"])
        self.assertTrue(claude_md.is_symlink())
        self.assertIn("hook_runtime_dispatch.py claude PreToolUse", settings.read_text())

        self.skit("remove", "eng")
        self.assertEqual((placed(), claude_md.exists()), ([], False))
        self.assertNotIn("hook_runtime_dispatch", settings.read_text())
        listed = self.skit("list")
        self.assertIn(f"source: file://{self.repo} at main", listed)
        self.assertIn("selected: nothing", listed)


class GitCredentials(Harness):
    def config(self, key):
        return subprocess.run(["git", "config", "--global", "--get", key], capture_output=True, text=True, env=self.env).stdout.strip()

    def setUp(self):
        super().setUp()
        self.skill("shared", "land")
        self.commit()

    def test_a_machine_with_no_credential_helper_reads_github_through_the_gateway_until_uninstall(self):
        self.assertEqual(self.bootstrap("seo").returncode, 0)
        land = self.home / ".agents" / "skills" / "land" / "scripts" / "land.py"
        self.assertEqual(self.config("credential.https://github.com.helper"), f"!python3 {land} credential")
        self.assertEqual(self.config("credential.https://github.com.useHttpPath"), "true")
        self.skit("uninstall")
        self.assertEqual(self.config("credential.https://github.com.helper"), "")

    def test_a_persons_own_credential_helper_is_left_alone(self):
        subprocess.run(["git", "config", "--global", "credential.helper", "osxkeychain"], env=self.env, check=True)
        self.assertEqual(self.bootstrap("seo").returncode, 0)
        self.assertEqual(self.config("credential.https://github.com.helper"), "")
        self.assertEqual(self.config("credential.helper"), "osxkeychain")


class Update(Harness):
    def setUp(self):
        super().setUp()
        self.assertEqual(self.bootstrap("seo").returncode, 0)

    def test_update_adds_new_shared_skills_changes_edited_ones_and_drops_deleted_ones(self):
        self.skill("shared", "fresh")
        self.skill("seo", "seo-a", "new text")
        shutil.rmtree(self.repo / "skills" / "seo" / "seo-b")
        self.commit()
        out = self.skit("update")
        self.assertIn("installed 1: fresh", out)
        self.assertIn("updated 1: seo-a", out)
        self.assertIn("removed 1: seo-b", out)
        self.assertIn("new text", (self.store("seo-a") / "SKILL.md").read_text())
        self.assertFalse(self.claude("seo-b").exists())
        self.assertTrue(self.claude("fresh").is_symlink())
        self.assertIn("everything is up to date", self.skit("update"))

    def test_a_local_edit_survives_updates_until_the_source_changes_the_same_skill(self):
        (self.store("seo-a") / "SKILL.md").write_text("my version")
        self.skill("seo", "seo-b", "upstream change")
        self.commit()
        self.skit("update")
        self.assertEqual((self.store("seo-a") / "SKILL.md").read_text(), "my version")
        self.assertIn("seo-a was edited after install", self.skit("doctor"))
        self.skill("seo", "seo-a", "upstream change")
        self.commit()
        out = self.skit("update", ok=False)
        self.assertIn("kept seo-a: it was edited after install and changed in the source too", out)
        self.assertEqual((self.store("seo-a") / "SKILL.md").read_text(), "my version")
        self.assertIn("backed up the edited seo-a", self.skit("update", "--force"))
        self.assertIn("upstream change", (self.store("seo-a") / "SKILL.md").read_text())

    def test_update_at_least_a_commit_skips_the_fetch_when_held_and_fails_when_the_source_lacks_it(self):
        held = subprocess.run(["git", "rev-parse", "HEAD"], cwd=self.repo, capture_output=True, text=True).stdout.strip()
        self.assertIn(f"already at {held[:7]} or later", self.skit("update", "--at-least", held))
        self.skill("seo", "seo-a", "saved from the phone")
        self.commit()
        saved = subprocess.run(["git", "rev-parse", "HEAD"], cwd=self.repo, capture_output=True, text=True).stdout.strip()
        self.assertIn("updated 1: seo-a", self.skit("update", "--at-least", saved))
        self.assertIn("saved from the phone", (self.store("seo-a") / "SKILL.md").read_text())
        self.assertIn("has no commit 0000000 yet", self.skit("update", "--at-least", "0" * 40, ok=False))

    def test_update_places_with_the_skit_it_pulled(self):
        with open(self.repo / "skit" / "skit_lib" / "place.py", "a") as f:
            f.write("\n_apply = apply\n\n\ndef apply(*args, **kwargs):\n    print('placed by the new skit')\n    return _apply(*args, **kwargs)\n")
        self.commit()
        before = self.git_head(1)
        pulled = self.git_head(0)
        out = self.skit("update", "--at-least", pulled)
        self.assertIn("placed by the new skit", out)
        self.assertEqual(out.count(f"source: {before[:7]} -> {pulled[:7]}"), 1, out)
        self.assertNotIn("already at", out)

    def git_head(self, back):
        return subprocess.run(["git", "rev-parse", f"HEAD~{back}"], cwd=self.repo, capture_output=True, text=True).stdout.strip()

    def test_update_repairs_hooks_another_tool_removed(self):
        (self.home / ".claude" / "settings.json").write_text("{}")
        self.assertIn("hooks: claude: no PreToolUse hook", self.skit("doctor", ok=False))
        self.skit("update")
        self.assertIn("everything is installed as recorded", self.skit("doctor"))


class SkillCommands(Harness):
    def setUp(self):
        super().setUp()
        bin_dir = self.repo / "skills" / "eng" / "eng-a" / "bin"
        bin_dir.mkdir()
        (bin_dir / "enga").write_text("#!/bin/sh\necho eng-a says \"$@\"\n")
        (bin_dir / "enga").chmod(0o755)
        (bin_dir / "notes.txt").write_text("not a command")
        self.commit()

    def test_skit_runs_a_command_an_installed_skill_ships_with_its_arguments(self):
        self.assertEqual(self.bootstrap("eng").returncode, 0)
        self.assertEqual(self.skit("enga", "hi", "--there"), "eng-a says hi --there\n")
        self.assertIn("Skill commands: enga", self.skit("--help"))
        self.assertFalse((self.home / ".local" / "bin" / "enga").exists())

    def test_the_installed_copy_wins_and_an_unknown_name_lists_what_there_is(self):
        self.assertEqual(self.bootstrap("eng").returncode, 0)
        (self.store("eng-a") / "bin" / "enga").write_text("#!/bin/sh\necho edited\n")
        self.assertEqual(self.skit("enga"), "edited\n")
        self.assertIn("no command or skill command named nope. Skill commands: enga", self.skit("nope", ok=False))
        self.assertIn("Skill commands: enga", self.skit("notes.txt", ok=False))


class RemoveAndUninstall(Harness):
    def setUp(self):
        super().setUp()
        self.assertEqual(self.bootstrap("seo", "eng").returncode, 0)

    def test_remove_takes_only_what_was_selected_by_name(self):
        self.assertIn("comes with any selection", self.skit("remove", "shared", ok=False))
        self.assertIn("seo-a comes with the seo bundle", self.skit("remove", "seo-a", ok=False))
        self.assertIn("removed 2: seo-a, seo-b", self.skit("remove", "seo"))
        self.assertEqual(self.installed(), ["base", "eng-a", "hook-runtime"])

    def test_uninstall_removes_skills_links_hooks_and_the_command_but_keeps_other_hooks(self):
        settings = self.home / ".claude" / "settings.json"
        config = json.loads(settings.read_text())
        config["hooks"]["SessionStart"] = [{"hooks": [{"type": "command", "command": "mine"}]}]
        settings.write_text(json.dumps(config))
        self.skit("uninstall")
        self.assertEqual(self.installed(), [])
        self.assertEqual(list(self.claude().iterdir()), [])
        self.assertEqual(json.loads(settings.read_text())["hooks"], {"SessionStart": [{"hooks": [{"type": "command", "command": "mine"}]}]})
        self.assertFalse((self.home / ".local" / "bin" / "skit").exists())
        self.assertFalse((self.home / ".agents" / "skit" / "state.json").exists())


class Doctor(Harness):
    def test_doctor_names_each_problem_with_its_fix(self):
        self.bootstrap("seo")
        self.claude("seo-a").unlink()
        shutil.rmtree(self.store("seo-b"))
        (self.claude("stale")).symlink_to(self.base / "gone")
        out = self.skit("doctor", ok=False)
        self.assertIn(f"{self.claude('seo-a')} does not link to {self.store('seo-a')}", out)
        self.assertIn(f"seo-b is missing from {self.store()}", out)
        self.assertIn(f"{self.claude('stale')} is a broken link", out)
        self.skit("install")
        self.claude("stale").unlink()
        self.assertIn("everything is installed as recorded", self.skit("doctor"))


class LinkedSource(Harness):
    def test_a_local_working_tree_installs_by_link_and_adopts_links_already_there(self):
        self.store().mkdir(parents=True)
        self.store("seo-a").symlink_to(self.repo / "skills" / "seo" / "seo-a")
        r = subprocess.run([sys.executable, str(self.repo / "install.py"), "--source", str(self.repo), "--link", "all", "--no-hooks"],
                           capture_output=True, text=True, env=self.env)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(os.path.realpath(self.store("eng-a")), str(self.repo / "skills" / "eng" / "eng-a"))
        self.assertIn(str(self.repo / "skit" / "skit.py"), (self.home / ".local" / "bin" / "skit").read_text())
        self.skill("eng", "eng-b")
        self.assertIn("installed 1: eng-b", self.skit("update"))
        self.assertIn("everything is installed as recorded", self.skit("doctor"))


if __name__ == "__main__":
    unittest.main()
