"""The Coding ability's gh: GitHub's REST API through the gateway, with the bot's token and no GitHub token."""
import http.server
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import threading
import unittest

GH = pathlib.Path(__file__).resolve().parents[1] / "abilities" / "coding" / "gh.py"
PULL = {"number": 7, "title": "Add search", "state": "open", "merged_at": None, "body": "Finds posts.", "draft": False,
        "html_url": "https://github.com/acme/blog/pull/7", "user": {"login": "ada"}, "head": {"ref": "search", "sha": "a" * 40},
        "base": {"ref": "main"}}


SHA = "a" * 40
RUN = "https://github.com/acme/blog/actions/runs/9/job/"
STEPS = [
    {"name": "Run npm ci", "conclusion": "success", "started_at": "2026-12-25T03:01:00Z", "completed_at": "2026-12-25T03:01:09Z"},
    {"name": "Run npm test", "conclusion": "failure", "started_at": "2026-12-25T03:01:10Z", "completed_at": "2026-12-25T03:01:20Z"},
    {"name": "Post Run checkout", "conclusion": "success", "started_at": "2026-12-25T03:01:20Z", "completed_at": "2026-12-25T03:01:20Z"},
]
JOBS = {
    "11": {"id": 11, "name": "test", "status": "completed", "conclusion": "failure", "html_url": RUN + "11", "steps": STEPS},
    "12": {"id": 12, "name": "lint", "status": "completed", "conclusion": "success", "html_url": RUN + "12", "steps": []},
    "13": {"id": 13, "name": "deploy", "status": "completed", "conclusion": "failure", "html_url": RUN + "13", "steps": []},
}
LOG = "\ufeff" + "\n".join([
    "2026-12-25T03:01:01.0000000Z added 200 packages",
    *(f"2026-12-25T03:01:11.{i:07}Z passing test {i}" for i in range(3000)),
    "2026-12-25T03:01:20.1000000Z \x1b[31mexpected 1, got 2\x1b[0m",
    "    at price.test.ts:7",
    "2026-12-25T03:01:20.2000000Z ##[error]Process completed with exit code 1.",
    "2026-12-25T03:01:20.3000000Z Cleaning up orphan processes",
])


class Gateway(http.server.BaseHTTPRequestHandler):
    seen = []

    def answer(self):
        length = int(self.headers.get("content-length") or 0)
        Gateway.seen.append({"method": self.command, "path": self.path, "auth": self.headers["authorization"],
                             "accept": self.headers["accept"], "body": self.rfile.read(length).decode() if length else None})
        if self.headers["user-agent"].startswith("Python-urllib"):
            self.reply(403, b'{"title":"Error 1010: Access denied","error_code":1010}')
        elif self.path == "/github/api/repos/acme/blog/pulls/7" and self.headers["accept"] == "application/vnd.github.diff":
            self.reply(200, b"diff --git a/a.md b/a.md\n+search\n")
        elif self.path == "/github/api/repos/acme/blog/pulls/7":
            self.reply(200, json.dumps(PULL).encode())
        elif self.path == "/github/api/repos/acme/blog/contents/.github/land.json":
            self.reply(200, b'{"version":1,"mode":"gated"}')
        elif self.path == "/github/api/repos/acme/blog/contents/.preview/app.json":
            self.reply(200, b'{"version":2,"targets":[{"name":"web","boot":{"serve":"npm start"}}]}')
        elif self.path == "/github/api/repos/acme/site":
            self.reply(200, b'{"private":true,"archived":false}')
        elif self.path in ("/github/api/repos/acme/site/contents/.preview/app.json", "/github/api/repos/acme/site/contents/.github/land.json"):
            self.reply(404, b'{"message": "Not Found"}')
        elif self.path == f"/github/api/repos/acme/blog/commits/{SHA}/check-runs?filter=latest&per_page=100&page=1":
            self.reply(200, json.dumps({"check_runs": [
                {"name": "lint", "status": "completed", "conclusion": "success", "details_url": RUN + "12", "output": {"title": None}},
                {"name": "e2e", "status": "in_progress", "conclusion": None, "details_url": RUN + "14", "output": {"title": None}},
                {"name": "test", "status": "completed", "conclusion": "failure", "details_url": RUN + "11", "output": {"title": None}},
                {"name": "Vercel", "status": "completed", "conclusion": "action_required", "details_url": "https://vercel.com/x",
                 "output": {"title": "Authorize this deployment"}},
            ]}).encode())
        elif self.path == f"/github/api/repos/acme/blog/commits/{SHA}/status?per_page=100":
            self.reply(200, json.dumps({"statuses": [{"context": "size", "state": "error", "target_url": None, "description": "Too big"}]}).encode())
        elif self.path == "/github/api/repos/acme/blog/actions/runs/9/jobs?filter=latest&per_page=100&page=1":
            self.reply(200, json.dumps({"jobs": list(JOBS.values())}).encode())
        elif self.path == "/github/api/repos/acme/blog/actions/jobs/11/logs":
            self.reply(200, LOG.encode())
        elif self.path == "/github/api/repos/acme/blog/actions/jobs/13/logs":
            self.reply(404, b'{"message": "Not Found"}')
        elif self.path == "/github/api/repos/acme/blog/check-runs/13/annotations":
            self.reply(200, b'[{"message": "The job was not started because recent account payments have failed."}]')
        elif self.path.startswith("/github/api/repos/acme/blog/actions/jobs/"):
            self.reply(200, json.dumps(JOBS[self.path.rsplit("/", 1)[1]]).encode())
        elif self.path.startswith("/github/api/repos/acme/secret"):
            self.reply(403, b'{"message": "This bot was not given acme/secret."}')
        else:
            self.reply(201, b'{"ok": true}')

    def reply(self, code, body):
        self.send_response(code)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = do_PATCH = answer

    def log_message(self, *args):
        pass


class CodingGh(unittest.TestCase):
    def setUp(self):
        Gateway.seen = []
        server = http.server.HTTPServer(("127.0.0.1", 0), Gateway)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = pathlib.Path(tmp.name)
        self.repo = self.home / "blog"
        self.repo.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=self.repo, check=True)
        subprocess.run(["git", "remote", "add", "origin", "https://github.com/acme/blog.git"], cwd=self.repo, check=True)
        self.env = {"PATH": os.environ["PATH"], "HOME": str(self.home), "BOT_TOKEN": "bot-t",
                    "BOT_GATEWAY_URL": f"http://127.0.0.1:{server.server_address[1]}/"}

    def gh(self, *args, env=None):
        r = subprocess.run([sys.executable, str(GH), *args], cwd=self.repo, capture_output=True, text=True, env=env or self.env)
        return r.returncode, r.stdout, r.stderr

    def test_api_identifies_coding_to_the_gateway_and_explains_edge_refusals(self):
        code, help_text, error = self.gh("--help")
        self.assertEqual((code, error, Gateway.seen), (0, "", []))
        self.assertIn("gh api repos/", help_text)
        self.assertEqual(self.gh("api", "repos/acme/site")[0], 0)
        self.assertEqual(self.gh("api", "repos/acme/site", "-H", "User-Agent: Python-urllib/3.13"),
                         (1, "", "gh: HTTP 403: Error 1010: Access denied (GET repos/acme/site)\n"))

    def test_setup_finds_the_origin_behind_a_rewrite_and_checks_the_default_branch_through_the_connector(self):
        env = self.env | {"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "url.https://example.invalid/git/.insteadOf",
                          "GIT_CONFIG_VALUE_0": "https://github.com/"}
        scripts = GH.parent / "scripts"
        found = subprocess.check_output([sys.executable, str(scripts / "find_repos.py"), str(self.home)], env=env)
        self.assertEqual(json.loads(found), [{"id": str(self.repo), "label": "acme/blog"}])
        for step in ("gate", "previews"):
            subprocess.run([sys.executable, str(scripts / "ready.py"), step, str(self.repo)], env=env, check=True)
        self.assertEqual([seen["path"] for seen in Gateway.seen], [
            "/github/api/repos/acme/blog/contents/.github/land.json", "/github/api/repos/acme/blog/contents/.preview/app.json"])
        for seen in Gateway.seen:
            self.assertEqual((seen["auth"], seen["accept"]), ("Bearer bot-t", "application/vnd.github.raw+json"))

    def test_a_private_repo_does_not_need_a_land_config_file(self):
        subprocess.run(["git", "remote", "set-url", "origin", "https://github.com/acme/site.git"], cwd=self.repo, check=True)
        subprocess.run([sys.executable, str(GH.parent / "scripts/ready.py"), "gate", str(self.repo)], env=self.env, check=True)
        self.assertEqual(Gateway.seen[-1]["path"], "/github/api/repos/acme/site")

    def test_a_missing_preview_contract_leaves_detection_to_publish_time(self):
        subprocess.run(["git", "remote", "set-url", "origin", "https://github.com/acme/site.git"], cwd=self.repo, check=True)
        subprocess.run([sys.executable, str(GH.parent / "scripts/ready.py"), "previews", str(self.repo)], env=self.env, check=True)
        self.assertEqual(Gateway.seen[0]["path"], "/github/api/repos/acme/site/contents/.preview/app.json")

    def test_pr_diff_reads_the_current_folders_repository_with_the_bots_token(self):
        self.assertEqual(self.gh("pr", "diff", "7"), (0, "diff --git a/a.md b/a.md\n+search\n", ""))
        self.assertEqual(Gateway.seen, [{"method": "GET", "path": "/github/api/repos/acme/blog/pulls/7", "auth": "Bearer bot-t",
                                         "accept": "application/vnd.github.diff", "body": None}])

    def test_pr_view_prints_the_pull_request_or_the_json_fields_asked_for(self):
        self.assertEqual(self.gh("pr", "view", "#7", "-R", "acme/blog"), (0, (
            "Add search #7\nOPEN · ada wants to merge search into main\n\nFinds posts.\n\nhttps://github.com/acme/blog/pull/7\n"), ""))
        code, out, _ = self.gh("pr", "view", "7", "--json", "title,state,headRefName")
        self.assertEqual((code, json.loads(out)), (0, {"title": "Add search", "state": "OPEN", "headRefName": "search"}))
        self.assertEqual(self.gh("pr", "view", "7", "--json", "labels"),
                         (1, "", "gh: --json labels is not available here; use any of number, title, state, body, url, author, "
                             "headRefName, baseRefName, isDraft, mergedAt\n"))

    def test_pr_checks_puts_what_failed_first(self):
        self.assertEqual(self.gh("pr", "checks", "7"), (0, "\n".join([
            f"fail\ttest\t{RUN}11", "fail\tVercel\thttps://vercel.com/x\tAuthorize this deployment", "fail\tsize\t\tToo big",
            f"pending\te2e\t{RUN}14", f"pass\tlint\t{RUN}12", ""]), ""))

    def test_a_failed_jobs_log_ends_at_its_error_without_the_steps_around_it(self):
        code, out, _ = self.gh("run", "view", "--job", "11", "--log-failed", "-R", "acme/blog")
        lines = out.splitlines()
        self.assertEqual((code, lines[:2]), (0, ["test · failure", RUN + "11"]))
        self.assertEqual(lines[3], "--- Run npm test")
        self.assertRegex(lines[4], r"^\[\d+ earlier lines: gh run view --job 11 --log\]$")
        self.assertEqual(lines[-4:], ["passing test 2999", "expected 1, got 2", "    at price.test.ts:7",
                                      "##[error]Process completed with exit code 1."])
        self.assertLess(len(out), 25_000)
        code, whole, _ = self.gh("run", "view", "--job", "11", "--log")
        self.assertEqual((code, len(whole.splitlines())), (0, 3005))

    def test_a_run_shows_each_failed_job_and_why_one_has_no_log(self):
        code, out, _ = self.gh("run", "view", "9", "--log-failed")
        self.assertEqual(code, 0)
        self.assertNotIn("lint", out)
        self.assertTrue(out.endswith(f"\n\ndeploy · failure\n{RUN}13\nThe job was not started because recent account payments have failed.\n"))
        self.assertEqual(self.gh("run", "view", "--job", "12", "--log-failed"), (0, "no failed job\n", ""))
        self.assertEqual(self.gh("run", "view", "9"), (0, "".join(f"{j['conclusion']}\t{j['name']}\t{j['html_url']}\n" for j in JOBS.values()), ""))
        self.assertEqual(self.gh("run", "view", "--log-failed"), (1, "", "gh: gh run view needs the run's id, or --job with the job's\n"))

    def test_api_sends_fields_as_json_and_a_get_with_fields_as_its_query(self):
        self.assertEqual(self.gh("api", "repos/acme/blog/issues/7/comments", "-f", "body=Looks good", "-F", "draft=true")[0], 0)
        self.assertEqual(self.gh("api", "/repos/acme/blog/pulls", "-X", "get", "-F", "per_page=5")[0], 0)
        self.assertEqual(self.gh("api", "repos/acme/blog/pulls/7", "--method", "PATCH", "-f", "title=New")[0], 0)
        self.assertEqual([(s["method"], s["path"], s["body"]) for s in Gateway.seen], [
            ("POST", "/github/api/repos/acme/blog/issues/7/comments", '{"body": "Looks good", "draft": true}'),
            ("GET", "/github/api/repos/acme/blog/pulls?per_page=5", None),
            ("PATCH", "/github/api/repos/acme/blog/pulls/7", '{"title": "New"}'),
        ])

    def test_what_the_gateway_does_not_serve_is_refused_before_any_call_and_its_refusals_are_shown(self):
        refused = ("gh: gh on this bot reaches GitHub through Bucky's gateway, which serves only REST calls under "
                   "repos/<owner>/<repo>/. Use `gh api repos/<owner>/<repo>/...`, `gh pr diff|view|checks <number>`, or "
                   "`gh run view <run> --log-failed`.\n")
        self.assertEqual(self.gh("api", "user"), (1, "", refused))
        self.assertEqual(self.gh("pr", "create", "--fill"), (1, "", refused))
        self.assertEqual(self.gh("auth", "login"), (1, "", refused))
        self.assertEqual(Gateway.seen, [])
        self.assertEqual(self.gh("api", "repos/acme/secret/pulls"),
                         (1, "", "gh: HTTP 403: This bot was not given acme/secret. (GET repos/acme/secret/pulls)\n"))
        self.assertEqual(self.gh("pr", "diff", "7", env={"PATH": os.environ["PATH"], "HOME": str(self.home)}),
                         (1, "", "gh: BOT_GATEWAY_URL and BOT_TOKEN are not set: this is not a bot's shell\n"))

    def test_install_puts_a_launcher_first_on_the_path_and_uninstall_takes_only_its_own(self):
        launcher = self.home / ".local" / "bin" / "gh"
        self.assertEqual(self.gh("install"), (0, f"gh: {launcher} reaches GitHub through the gateway\n", ""))
        r = subprocess.run([str(launcher), "pr", "diff", "7"], cwd=self.repo, capture_output=True, text=True, env=self.env)
        self.assertEqual((r.returncode, r.stdout), (0, "diff --git a/a.md b/a.md\n+search\n"))
        self.assertEqual(self.gh("uninstall"), (0, f"gh: {launcher} removed\n", ""))
        self.assertEqual(self.gh("uninstall"), (0, "", ""))
        launcher.write_text("#!/bin/sh\necho mine\n")
        self.assertEqual(self.gh("install"), (1, "", f"gh: {launcher} is not ours; move it away to let the Coding ability's gh take its place\n"))
        self.assertEqual(self.gh("uninstall"), (0, "", ""))
        self.assertEqual(launcher.read_text(), "#!/bin/sh\necho mine\n")


if __name__ == "__main__":
    unittest.main()
