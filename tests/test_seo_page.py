import json
import os
import pathlib
import subprocess
import sys
import tempfile
import types
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from seo_fakes import SeoTestCase, publish  # noqa: E402
from seodata.pages import PageFolder  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parents[1]
PR = "https://github.com/cychien/site/pull/7"


class Publish(SeoTestCase):
    def setUp(self):
        super().setUp()
        self.init()
        self.page = self.written_page()

    def test_publishing_waits_for_a_passing_review_and_a_clean_technical_check(self):
        out = self.publish("publish", "beans-guide", "--command", "touch live.flag", code=1)
        self.assertIn("the latest review did not pass", out)
        self.assertIn("no technical check", out)
        self.reviewed(self.page, "pass")
        self.review("record")
        (self.page / "tech.md").write_text("| result | check | evidence |\n|---|---|---|\n| FAIL | exactly one H1 | 2 H1 |\n")
        self.assertIn("has failures", self.publish("publish", "beans-guide", "--command", "touch live.flag", code=1))
        self.assertFalse((self.site / "live.flag").exists())

    def test_a_checked_page_publishes_without_waiting_for_the_user_and_starts_the_follow_ups(self):
        self.reviewed(self.page, "pass")
        self.review("record")
        (self.page / "tech.md").write_text("| result | check | evidence |\n|---|---|---|\n| PASS | exactly one H1 | 1 H1 |\n")
        data = json.loads((self.page / "page.json").read_text())
        data["diff_gate"] = {"lost": ["component <Quiz>: 1 before, 0 now"]}
        (self.page / "page.json").write_text(json.dumps(data))
        out = self.publish("publish", "beans-guide", "--command", "touch live.flag", "--url", "https://coffee.example/beans-guide")
        self.assertFalse(any(options.get("ask") for _, options in self.approvals))
        self.assertIn("component <Quiz>: 1 before, 0 now", out)
        self.assertTrue((self.site / "live.flag").exists())
        page = json.loads((self.page / "page.json").read_text())
        self.assertEqual((page["stage"], page["url"]), ("published", "https://coffee.example/beans-guide"))
        self.assertTrue(page["published"])

    def test_a_failed_publish_command_leaves_the_page_unpublished(self):
        self.reviewed(self.page, "pass")
        self.review("record")
        (self.page / "tech.md").write_text("| PASS | ok | ok |\n")
        self.assertIn("failed with exit 3", self.publish("publish", "beans-guide", "--command", "exit 3", code=1))
        self.assertEqual(json.loads((self.page / "page.json").read_text())["stage"], "reviewed")


class ReadyPage(SeoTestCase):
    def setUp(self):
        super().setUp()
        self.init()
        self.page = self.written_page()
        self.reviewed(self.page, "pass")
        self.review("record")
        (self.page / "tech.md").write_text("| PASS | exactly one H1 | 1 H1 |\n")

    def page_json(self):
        return json.loads((self.page / "page.json").read_text())

    def git(self, *args, cwd=None, stdin=None):
        return subprocess.run(["git", "-C", str(cwd or self.site), "-c", "user.name=t", "-c", "user.email=t@t", *args], check=True,
                              capture_output=True, text=True, input=stdin).stdout.strip()

    def land_config(self, text):
        (self.site / ".github").mkdir(exist_ok=True)
        (self.site / ".github" / "land.json").write_text(text)

    def remote_ref(self, branch, config):
        """origin/<branch> as last fetched, holding only `.github/land.json`, with the working tree left alone."""
        blob = self.git("hash-object", "-w", "--stdin", stdin=json.dumps(config))
        github = self.git("mktree", stdin=f"100644 blob {blob}\tland.json\n")
        tree = self.git("mktree", stdin=f"040000 tree {github}\t.github\n")
        self.git("update-ref", f"refs/remotes/origin/{branch}", self.git("commit-tree", tree, "-m", f"land config on {branch}"))


class GatedRepository(ReadyPage):
    def setUp(self):
        super().setUp()
        self.git("init", "-q", "-b", "main")

    def test_a_gated_repository_refuses_the_site_md_publish_command_and_names_pr_opened(self):
        self.land_config(json.dumps({"version": 1, "mode": "gated", "content": ["content/**"]}))
        out = self.publish("publish", "beans-guide", "--command", "touch live.flag", code=1)
        self.assertIn(f"beans-guide cannot be published with its own command here: {self.site}/.github/land.json says this "
                      "repository lands through the land skill's pull requests", out)
        self.assertIn("then record the pull request with `publish.py pr-opened beans-guide --pr <number>`", out)
        self.assertFalse((self.site / "live.flag").exists())
        self.assertEqual(self.page_json()["stage"], "reviewed")

    def remote_config(self, branch, config):
        self.land_config(json.dumps(config))
        self.git("add", ".github/land.json")
        self.git("commit", "-qm", f"land config on {branch}")
        self.git("update-ref", f"refs/remotes/origin/{branch}", "HEAD")
        self.git("rm", "-q", ".github/land.json")
        self.git("commit", "-qm", "a checkout without the config")

    def test_the_remote_default_branch_gates_a_checkout_that_lacks_the_config(self):
        self.remote_config("main", {"version": 1, "mode": "gated"})
        out = self.publish("publish", "beans-guide", "--command", "touch live.flag", code=1)
        self.assertIn("origin/main:.github/land.json says this repository lands through the land skill's pull requests", out)
        self.assertFalse((self.site / "live.flag").exists())

    def test_a_default_branch_by_any_name_gates_when_origin_head_is_unknown(self):
        self.remote_config("trunk", {"version": 1, "mode": "gated"})
        out = self.publish("publish", "beans-guide", "--command", "touch live.flag", code=1)
        self.assertIn("origin/trunk:.github/land.json says this repository lands through the land skill's pull requests", out)
        self.assertFalse((self.site / "live.flag").exists())

    def test_an_origin_head_whose_branch_was_pruned_falls_back_to_every_origin_branch(self):
        self.remote_ref("trunk", {"version": 1, "mode": "gated"})
        self.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
        out = self.publish("publish", "beans-guide", "--command", "touch live.flag", code=1)
        self.assertIn("origin/trunk:.github/land.json says this repository lands through the land skill's pull requests", out)
        self.assertFalse((self.site / "live.flag").exists())

    def test_a_gated_project_gates_a_publish_run_from_an_ungated_submodule_inside_it(self):
        self.land_config(json.dumps({"version": 1, "mode": "gated", "content": ["*.mdx"]}))
        sub = self.site / "vendor" / "theme"
        sub.mkdir(parents=True)
        self.git("init", "-q", "-b", "main", cwd=sub)
        os.chdir(sub)
        out = self.publish("publish", "beans-guide", "--command", "touch live.flag", code=1)
        self.assertIn(f"{self.site}/.github/land.json says this repository lands through the land skill's pull requests", out)
        self.assertFalse((sub / "live.flag").exists())

    def test_a_known_origin_head_is_the_one_remote_config_read(self):
        self.remote_config("feature", {"version": 1, "mode": "gated"})
        self.git("update-ref", "refs/remotes/origin/trunk", "HEAD")
        self.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk")
        self.assertEqual(self.publish("publish", "beans-guide", "--command", "touch live.flag"), "beans-guide: published\n")

    def test_a_config_land_cannot_read_counts_as_gated(self):
        self.land_config("{\"mode\": ")
        self.assertIn(f"{self.site}/.github/land.json does not parse, so this repository lands through the land skill's pull requests",
                      self.publish("publish", "beans-guide", "--command", "touch live.flag", code=1))
        self.land_config(json.dumps({"version": 2, "mode": "local-merge"}))
        self.assertIn(f"{self.site}/.github/land.json is not a config land can read (version must be 1), so this repository lands",
                      self.publish("publish", "beans-guide", "--command", "touch live.flag", code=1))
        self.land_config(json.dumps({"version": 1, "landing": "pr"}))
        self.assertIn(f"{self.site}/.github/land.json is not a config land can read (mode must be one of gated, local-merge; "
                      "unknown keys: landing), so this repository lands",
                      self.publish("publish", "beans-guide", "--command", "touch live.flag", code=1))
        self.assertFalse((self.site / "live.flag").exists())

    def test_a_config_without_the_land_skill_beside_it_counts_as_gated(self):
        self.land_config(json.dumps({"version": 1, "mode": "local-merge"}))
        with mock.patch.object(publish, "find_land_cli", return_value=None):
            out = self.publish("publish", "beans-guide", "--command", "touch live.flag", code=1)
        self.assertIn(f"{self.site}/.github/land.json exists, but the land skill that reads it is not installed beside seo-page, "
                      "so this repository lands through the land skill's pull requests", out)
        self.assertFalse((self.site / "live.flag").exists())

    def test_a_local_merge_repository_keeps_its_own_publish_command(self):
        self.land_config(json.dumps({"version": 1, "mode": "local-merge"}))
        self.assertEqual(self.publish("publish", "beans-guide", "--command", "touch live.flag"), "beans-guide: published\n")
        self.assertTrue((self.site / "live.flag").exists())


class LandedPage(ReadyPage):
    def setUp(self):
        super().setUp()
        self.origin = self.dir / "github.com" / "cychien" / "site.git"
        self.git("init", "-q", "--bare", "-b", "main", str(self.origin), cwd=self.dir)
        self.git("init", "-q", "-b", "main")
        self.git("remote", "add", "origin", str(self.origin))
        self.land_config(json.dumps({"version": 1, "mode": "gated", "content": ["*.mdx"]}))
        self.git("add", "page.mdx", ".github/land.json")
        self.git("commit", "-qm", "beans guide")
        self.git("push", "-q", "origin", "main")
        self.state = {"class": "held", "merged_at": None}
        self.pr = {"repo": "cychien/site", "files": ["page.mdx", ".seo/pages/beans-guide/page.json"], "base": "main",
                   "head": self.git("rev-parse", "HEAD"), "default_branch": "main"}
        self.asked = []
        self.during = None
        patch = mock.patch.object(publish, "landing", side_effect=self.landing)
        patch.start()
        self.addCleanup(patch.stop)

    def landing(self, pr):
        self.asked.append(str(pr))
        if self.during:
            self.during()
        return {"pr": "cychien/site#7", "url": PR, **self.pr, **self.state}

    def test_pr_opened_refuses_a_repository_that_does_not_land_through_land(self):
        (self.site / ".github" / "land.json").unlink()
        self.git("update-ref", "-d", "refs/remotes/origin/main")
        self.assertIn("beans-guide: this repository does not land through the land skill's pull requests",
                      self.publish("pr-opened", "beans-guide", "--pr", "7", code=1))
        self.assertEqual(self.asked, [])

    def test_a_page_outside_the_content_and_design_globs_cannot_land_unreviewed(self):
        self.land_config(json.dumps({"version": 1, "mode": "gated", "content": ["content/**"], "design": ["app/**/*.css"]}))
        problem = (f"page.mdx is outside the content and design globs of {self.site}/.github/land.json, so its pull request would "
                   "merge on green with no preview and no review. Adding a content glob that covers it, such as `page.mdx`, is the "
                   "user's setup decision (`land.py setup`): tell them, and land nothing until it is there.")
        self.assertEqual(self.publish("pr-opened", "beans-guide", "--pr", "7", code=1),
                         f"beans-guide cannot land through a pull request yet:\n- {problem}\n")
        self.assertEqual(self.publish("status", "beans-guide"), f"{problem}\n")
        self.assertEqual(self.asked, [])
        self.assertEqual((publish.suggested_glob("content/blog/espresso.md"), publish.suggested_glob("page.mdx")),
                         ("content/**", "page.mdx"))

    def test_pr_opened_refuses_a_pull_request_of_another_repository_or_another_page(self):
        self.pr = {**self.pr, "repo": "someone/else"}
        self.assertIn(f"{PR} is in someone/else, not cychien/site, this checkout's origin",
                      self.publish("pr-opened", "beans-guide", "--pr", "7", code=1))
        self.pr = {**self.pr, "repo": "cychien/site", "files": ["src/app.py"]}
        self.assertIn(f"{PR} changes none of the page's sources (page.mdx)", self.publish("pr-opened", "beans-guide", "--pr", "7", code=1))
        self.assertEqual(self.page_json()["stage"], "reviewed")

    def test_every_gated_config_read_must_cover_the_page(self):
        self.remote_ref("a", {"version": 1, "mode": "gated", "content": ["*.mdx"]})
        self.remote_ref("b", {"version": 1, "mode": "gated", "content": ["content/**"]})
        problem = ("page.mdx is outside the content and design globs of origin/b:.github/land.json, so its pull request would "
                   "merge on green with no preview and no review. Adding a content glob that covers it, such as `page.mdx`, is the "
                   "user's setup decision (`land.py setup`): tell them, and land nothing until it is there.")
        self.assertEqual(self.publish("status", "beans-guide"), f"{problem}\n")
        self.assertIn(problem, self.publish("pr-opened", "beans-guide", "--pr", "7", code=1))

    def test_pr_opened_refuses_a_pull_request_into_another_branch(self):
        self.pr = {**self.pr, "base": "feature"}
        self.assertIn(f"{PR} merges into feature, not main, the repository's default branch",
                      self.publish("pr-opened", "beans-guide", "--pr", "7", code=1))
        self.pr = {**self.pr, "base": "land/one", "stack_base": "dev"}
        self.assertIn(f"{PR} merges into dev, not main", self.publish("pr-opened", "beans-guide", "--pr", "7", code=1))
        self.assertEqual(self.page_json()["stage"], "reviewed")

    def test_pr_opened_records_a_page_on_an_upper_layer_of_a_stack_on_the_default_branch(self):
        self.pr = {**self.pr, "base": "land/one", "stack_base": "main"}
        self.publish("pr-opened", "beans-guide", "--pr", "7")
        self.assertEqual(self.page_json()["stage"], "pr-opened")

    def test_pr_opened_refuses_a_head_whose_sources_are_not_what_the_review_passed(self):
        (self.site / "page.mdx").write_text("# 咖啡豆\n\nAn edit nobody reviewed.\n")
        self.git("commit", "-qam", "an unreviewed edit")
        head = self.git("rev-parse", "HEAD")
        self.git("checkout", "-q", "HEAD~1", "--", "page.mdx")
        self.pr = {**self.pr, "head": head}
        self.assertIn(f"at {head[:12]}, {PR} carries a version of page.mdx the passing review did not read",
                      self.publish("pr-opened", "beans-guide", "--pr", "7", code=1))
        self.assertEqual(self.page_json()["stage"], "reviewed")

    def test_pr_opened_refuses_a_review_that_recorded_no_hashes(self):
        data = self.page_json()
        del data["reviews"][-1]["sources"]
        (self.page / "page.json").write_text(json.dumps(data))
        self.assertIn("the latest passing review recorded no source hashes, so review the page again (seo-review)",
                      self.publish("pr-opened", "beans-guide", "--pr", "7", code=1))

    def test_a_head_that_is_not_here_yet_is_fetched_and_checked(self):
        other = self.dir / "other"
        self.git("clone", "-q", str(self.origin), str(other), cwd=self.dir)
        (other / "notes.txt").write_text("unrelated\n")
        self.git("add", "notes.txt", cwd=other)
        self.git("commit", "-qm", "a later commit", cwd=other)
        self.git("push", "-q", "origin", "HEAD:refs/heads/page", cwd=other)
        head = self.git("rev-parse", "HEAD", cwd=other)
        self.pr = {**self.pr, "head": head}
        self.assertEqual(self.publish("pr-opened", "beans-guide", "--pr", "7"), f"beans-guide: pull request {PR} recorded\n")
        self.assertEqual(self.git("cat-file", "-t", head), "commit")

    def test_a_rebind_while_land_reads_the_pull_request_is_left_alone(self):
        self.publish("pr-opened", "beans-guide", "--pr", "7")
        self.state = {"class": "merged", "merged_at": "2026-11-30T12:00:00Z"}
        other = "https://github.com/cychien/site/pull/8"
        self.during = lambda: (self.page / "page.json").write_text(json.dumps({**self.page_json(), "pr": other}))
        self.assertEqual(self.publish("landed", "beans-guide", "--url", "https://coffee.example/beans-guide", code=1),
                         f"beans-guide: page.json moved to {other} while {PR} was read, so nothing is stamped; run landed again\n")
        page = self.page_json()
        self.assertEqual((page["stage"], page["pr"]), ("pr-opened", other))
        self.assertNotIn("published", page)

    def test_a_merged_page_with_no_live_url_stays_at_pr_opened_and_names_the_command(self):
        self.publish("pr-opened", "beans-guide", "--pr", "7")
        self.state = {"class": "merged", "merged_at": "2026-11-30T12:00:00Z"}
        self.assertEqual(self.publish("landed", "beans-guide", code=1),
                         f"beans-guide: {PR} merged, but page.json names no live URL; run "
                         "`publish.py landed beans-guide --url <live url>` to mark it published\n")
        self.assertEqual(self.page_json()["stage"], "pr-opened")

    def test_pr_opened_keeps_the_live_url_it_is_given(self):
        self.publish("pr-opened", "beans-guide", "--pr", "7", "--url", "https://coffee.example/beans-guide")
        self.assertEqual(self.page_json()["url"], "https://coffee.example/beans-guide")
        self.state = {"class": "merged", "merged_at": "2026-11-30T12:00:00Z"}
        self.assertEqual(self.publish("landed", "beans-guide"), f"beans-guide: published on 2026-11-30, when {PR} merged\n")
        self.assertEqual(self.page_json()["url"], "https://coffee.example/beans-guide")

    def test_pr_opened_refuses_a_page_whose_review_did_not_pass(self):
        (self.site / "page.mdx").write_text("# 咖啡豆\n\nAn edit after the review.\n")
        out = self.publish("pr-opened", "beans-guide", "--pr", "7", code=1)
        self.assertIn("beans-guide has no business in a pull request yet:\n- page.mdx changed after the last review", out)
        self.assertEqual(self.asked, [])

    def test_a_held_pull_request_keeps_the_page_at_pr_opened_until_it_merges(self):
        self.assertEqual(self.publish("pr-opened", "beans-guide", "--pr", "7"), f"beans-guide: pull request {PR} recorded\n")
        self.assertEqual(self.publish("pr-opened", "beans-guide", "--pr", PR), f"beans-guide: {PR} is already on record\n")
        page = self.page_json()
        self.assertEqual((page["stage"], page["pr"]), ("pr-opened", PR))
        self.assertEqual([h["stage"] for h in page["history"]].count("pr-opened"), 1)
        self.assertNotIn("published", page)
        self.assertEqual(self.publish("landed", "beans-guide", code=1),
                         f"beans-guide: {PR} is held; it waits for the user's review on GitHub, and goes live when they approve it\n")

        self.state = {"class": "merged", "merged_at": "2026-11-30T12:00:00Z"}
        out = self.publish("landed", "beans-guide", "--url", "https://coffee.example/beans-guide")
        self.assertEqual(out, f"beans-guide: published on 2026-11-30, when {PR} merged\n")
        page = self.page_json()
        self.assertEqual({k: page[k] for k in ("stage", "published", "merged_at", "url", "publish_command")},
                         {"stage": "published", "published": "2026-11-30", "merged_at": "2026-11-30T12:00:00Z",
                          "url": "https://coffee.example/beans-guide", "publish_command": f"land {PR}"})
        self.assertEqual(self.asked, ["7", PR, PR, PR])
        self.assertEqual(self.publish("landed", "beans-guide"), "beans-guide: already published on 2026-11-30\n")
        self.assertEqual(len(self.asked), 4)

    def test_a_closed_pull_request_puts_the_page_back_at_reviewed(self):
        self.publish("pr-opened", "beans-guide", "--pr", "7")
        self.state = {"class": "closed", "merged_at": None}
        self.assertEqual(self.publish("landed", "beans-guide", code=1),
                         f"beans-guide: {PR} was closed without merging, so the page is unpublished and back at reviewed\n")
        self.assertEqual(self.page_json()["stage"], "reviewed")
        self.assertIn("has no open pull request on record", self.publish("landed", "beans-guide", code=1))
        self.assertIn(f"{PR} is closed; land the page with a pull request that is open", self.publish("pr-opened", "beans-guide", "--pr", "7", code=1))

    def test_landed_url_fills_in_a_published_page_that_has_no_live_url(self):
        (self.page / "page.json").write_text(json.dumps({**self.page_json(), "stage": "published", "published": "2026-11-30", "url": None}))
        self.assertEqual(self.publish("landed", "beans-guide", "--url", "https://coffee.example/beans-guide"),
                         "beans-guide: already published on 2026-11-30; its live URL is now https://coffee.example/beans-guide\n")
        self.assertEqual(self.page_json()["url"], "https://coffee.example/beans-guide")
        self.assertIn("live URL set to https://coffee.example/beans-guide", (self.page / "log.md").read_text())
        self.assertEqual(self.publish("landed", "beans-guide", "--url", "https://coffee.example/other"),
                         "beans-guide: already published on 2026-11-30\n")
        self.assertEqual(self.page_json()["url"], "https://coffee.example/beans-guide")
        self.assertEqual(self.asked, [])

    def test_a_rebind_between_the_read_and_the_stamp_is_left_alone(self):
        self.publish("pr-opened", "beans-guide", "--pr", "7", "--url", "https://coffee.example/beans-guide")
        self.state = {"class": "merged", "merged_at": "2026-11-30T12:00:00Z"}
        other = "https://github.com/cychien/site/pull/8"
        real = publish.merge_date

        def rebind_then_date(merged_at):
            (self.page / "page.json").write_text(json.dumps({**self.page_json(), "pr": other}))
            return real(merged_at)

        with mock.patch.object(publish, "merge_date", side_effect=rebind_then_date):
            self.assertEqual(self.publish("landed", "beans-guide", code=1),
                             f"beans-guide: page.json moved to {other} while {PR} was read, so nothing is stamped; run landed again\n")
        page = self.page_json()
        self.assertEqual((page["stage"], page["pr"]), ("pr-opened", other))
        self.assertNotIn("published", page)

    def test_a_pull_request_that_merged_before_it_was_recorded_publishes_at_once(self):
        self.state = {"class": "merged", "merged_at": "2026-11-30T12:00:00Z"}
        out = self.publish("pr-opened", "beans-guide", "--pr", "7", "--url", "https://coffee.example/beans-guide")
        self.assertEqual(out, f"beans-guide: pull request {PR} recorded\nbeans-guide: published on 2026-11-30, when {PR} merged\n")
        self.assertEqual(self.page_json()["stage"], "published")

    def test_landed_all_reads_only_the_pages_whose_pull_request_is_open(self):
        other = self.seo / "pages" / "grinder-guide"
        other.mkdir(parents=True)
        (other / "page.json").write_text(json.dumps({"slug": "grinder-guide", "stage": "reviewed"}))
        self.assertEqual(self.publish("landed", "--all"), "no page waits on a pull request\n")
        self.publish("pr-opened", "beans-guide", "--pr", "7")
        self.asked.clear()
        self.assertEqual(self.publish("landed", "--all"),
                         f"beans-guide: {PR} is held; it waits for the user's review on GitHub, and goes live when they approve it\n")
        self.assertEqual(self.asked, [PR])
        self.assertIn("name one page, or pass --all", self.publish("landed", code=1))


class LandCli(SeoTestCase):
    def test_the_land_cli_is_found_in_the_shared_bundle_of_a_source_checkout(self):
        self.assertEqual(publish.land_cli(), ROOT / "skills" / "shared" / "land" / "scripts" / "land.py")

    def test_landing_reads_lands_json_answer_and_names_its_failure(self):
        fake = self.dir / "land.py"
        fake.write_text("import json, sys\n"
                        "if sys.argv[1:] == ['status', '7', '--json']:\n"
                        "    print(json.dumps({'pr': 'cychien/site#7', 'class': 'held', 'url': 'https://github.com/cychien/site/pull/7', 'merged_at': None}))\n"
                        "    sys.exit(1)\n"
                        "print('status: not a pull request: x')\n"
                        "sys.exit(2)\n")
        with mock.patch.object(publish, "land_cli", return_value=fake):
            self.assertEqual(publish.landing("7"), {"pr": "cychien/site#7", "class": "held", "url": PR, "merged_at": None})
            with self.assertRaises(SystemExit) as raised:
                publish.landing("x")
        self.assertEqual(str(raised.exception), "land.py status x gave no answer: status: not a pull request: x")


class Stages(unittest.TestCase):
    def test_pr_opened_sits_between_reviewed_and_published_and_every_earlier_answer_holds(self):
        before = ["brief", "approved", "written", "checked", "reviewed", "published"]
        with tempfile.TemporaryDirectory() as tmp:
            page = PageFolder(types.SimpleNamespace(root=pathlib.Path(tmp)), "beans-guide")
            for stage in before:
                page.save(stage=stage)
                for asked in before:
                    self.assertEqual(page.stage_at_least(asked), before.index(stage) >= before.index(asked), (stage, asked))
            page.save(stage="pr-opened")
            self.assertEqual({asked: page.stage_at_least(asked) for asked in [*before, "pr-opened"]},
                             {"brief": True, "approved": True, "written": True, "checked": True, "reviewed": True,
                              "published": False, "pr-opened": True})

    def test_save_and_advance_write_only_while_page_json_holds_what_they_expect(self):
        with tempfile.TemporaryDirectory() as tmp:
            page = PageFolder(types.SimpleNamespace(root=pathlib.Path(tmp)), "beans-guide")
            page.save(stage="pr-opened", pr="A")
            self.assertIsNone(page.advance("published", "merged", expect={"pr": "B"}, published="2026-11-30"))
            self.assertIsNone(page.save(expect={"stage": "reviewed"}, url="https://coffee.example/x"))
            self.assertEqual(page.data, {"stage": "pr-opened", "pr": "A"})
            data = page.advance("published", "merged", expect={"pr": "A", "stage": "pr-opened"}, published="2026-11-30")
            self.assertEqual((data["stage"], data["published"], data["pr"], [h["stage"] for h in data["history"]]),
                             ("published", "2026-11-30", "A", ["published"]))
            self.assertEqual(page.data, data)


if __name__ == "__main__":
    unittest.main()
