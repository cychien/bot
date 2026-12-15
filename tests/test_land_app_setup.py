"""land setup --as-app and land's git credential helper: setup and cloning from a bot's Sprite, through the gateway."""
import argparse
import contextlib
import io
import os
import pathlib
import subprocess
import sys
import tempfile
import types
import unittest
import unittest.mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
LAND_SCRIPTS = ROOT / "skills" / "shared" / "land" / "scripts"
sys.path.insert(0, str(LAND_SCRIPTS))

import land  # noqa: E402
from land_lib import app_setup, model  # noqa: E402

GIT_ENV = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
REPO = model.Repo.parse("cychien/foo")


class GatewayError(Exception):
    def __init__(self, status, body):
        super().__init__(f"HTTP {status}")
        self.status, self.body = status, body


def fake_gateway(answers):
    """A gateway client that answers each path from `answers`: a dict, or a GatewayError to raise. It keeps what it was asked."""
    asked = []

    def call(method, path, body, run=None, timeout=None, attempts=None):
        asked.append((method, path, body))
        answer = answers[path]
        if isinstance(answer, Exception):
            raise answer
        return answer

    return types.SimpleNamespace(call=call, GatewayError=GatewayError, asked=asked)


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True, env=GIT_ENV).stdout.strip()


class Gateway(unittest.TestCase):
    def test_the_setup_token_and_deploy_secrets_come_from_the_gateway_and_its_refusal_reads_as_is(self):
        gateway = fake_gateway({app_setup.SETUP_PATH: {"token": "ghs_setup", "bot": "cychien-land[bot]"},
                                app_setup.SECRETS_PATH: {"set": ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]}})
        self.assertEqual(app_setup.token(REPO, gateway), app_setup.Granted("ghs_setup", None))
        relayed = fake_gateway({app_setup.SETUP_PATH: {"token": "ghs_setup", "relay": "https://land-relay.example.workers.dev"}})
        self.assertEqual(app_setup.token(REPO, relayed), app_setup.Granted("ghs_setup", "https://land-relay.example.workers.dev"))
        self.assertEqual(app_setup.deploy_secrets(REPO, "cloudflare", gateway), ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"])
        self.assertEqual(gateway.asked, [("POST", "/v1/github/setup-token", {"repo": "cychien/foo"}),
                                         ("POST", "/v1/github/deploy-secrets", {"repo": "cychien/foo", "provider": "cloudflare"})])
        message = "The owner has not asked this bot to set up cychien/foo: they type `/land-setup cychien/foo` in the chat client"
        refused = fake_gateway({app_setup.SETUP_PATH: GatewayError(403, {"error": "not_permitted", "message": message})})
        with self.assertRaisesRegex(app_setup.AppSetupError, "/land-setup cychien/foo"):
            app_setup.token(REPO, refused)

    def test_gh_runs_with_the_setup_token_as_its_login(self):
        seen = {}

        def run(args, **kwargs):
            seen.update(args=args, token=kwargs["env"]["GH_TOKEN"], prompt=kwargs["env"]["GH_PROMPT_DISABLED"], input=kwargs.get("input"))

        app_setup.gh_runner("ghs_setup", run)(["gh", "api", "repos/cychien/foo"], input=None)
        self.assertEqual(seen, {"args": ["gh", "api", "repos/cychien/foo"], "token": "ghs_setup", "prompt": "1", "input": None})


class Publish(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = pathlib.Path(tmp.name)
        self.origin = base / "origin.git"
        subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(self.origin)], check=True)
        seed = base / "seed"
        subprocess.run(["git", "clone", "-q", str(self.origin), str(seed)], check=True, capture_output=True)
        git(seed, "commit", "-q", "--allow-empty", "-m", "first")
        git(seed, "push", "-q", "origin", "HEAD:main")
        self.work = base / "work"
        subprocess.run(["git", "clone", "-q", str(self.origin), str(self.work)], check=True, capture_output=True)
        self.seed = seed

    def test_pushes_the_checkouts_new_commits_as_a_fast_forward_once(self):
        (self.work / "ci.yml").write_text("on: pull_request\n")
        git(self.work, "add", "-A")
        git(self.work, "commit", "-q", "-m", "ci: test every pull request")
        head = git(self.work, "rev-parse", "HEAD")
        self.assertEqual(app_setup.publish(str(self.work), "main", "ghs_setup"), head)
        self.assertEqual(git(self.origin, "rev-parse", "main"), head)
        self.assertIsNone(app_setup.publish(str(self.work), "main", "ghs_setup"))

    def test_refuses_a_head_that_is_not_a_fast_forward(self):
        git(self.seed, "commit", "-q", "--allow-empty", "-m", "elsewhere")
        git(self.seed, "push", "-q", "origin", "HEAD:main")
        git(self.work, "commit", "-q", "--allow-empty", "-m", "mine")
        with self.assertRaisesRegex(app_setup.AppSetupError, "not a fast-forward of origin/main"):
            app_setup.publish(str(self.work), "main", "ghs_setup")


class Credential(unittest.TestCase):
    def answer(self, stdin, operation="get"):
        out = io.StringIO()
        with unittest.mock.patch("sys.stdin", io.StringIO(stdin)), contextlib.redirect_stdout(out):
            self.assertEqual(land.cmd_credential(argparse.Namespace(operation=operation)), land.EXIT_OK)
        return out.getvalue()

    def test_answers_git_with_a_read_token_for_the_repository_it_names_and_nothing_else(self):
        asked = []

        class Bot:
            def __init__(self, repo):
                asked.append(repo.slug)

            def read_token(self):
                return "ghs_read"

        with unittest.mock.patch.object(land.github, "Bot", Bot):
            self.assertEqual(self.answer("protocol=https\nhost=github.com\npath=cychien/foo.git\n"), "username=x-access-token\npassword=ghs_read\n")
            self.assertEqual(self.answer("protocol=https\nhost=gitlab.com\npath=cychien/foo.git\n"), "")
            self.assertEqual(self.answer("protocol=https\nhost=github.com\n"), "")
            self.assertEqual(self.answer("protocol=https\nhost=github.com\npath=cychien/foo.git\n", "store"), "")
        self.assertEqual(asked, ["cychien/foo"])


if __name__ == "__main__":
    unittest.main()
