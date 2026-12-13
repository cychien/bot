"""make-preview for Sprite previews: what `status` asks for, `write`'s migration off Fly, `keys`, and `prove` through the
preview runtime, against a throwaway repository."""
import contextlib
import io
import json
import pathlib
import stat
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
SKILL = ROOT / "skills" / "eng" / "make-preview"
sys.path.insert(0, str(SKILL / "scripts"))
import install  # noqa: E402

from land_lib import preview_request, preview_runtime  # noqa: E402

V1 = {"version": 1, "targets": [
    {"name": "app", "dockerfile": ".preview/Dockerfile", "context": ".", "port": 8080, "memory_mb": 2048, "pins": [],
     "boot": {"prepare": "npm run db:migrate", "seed": "npm run seed", "serve": "node build/server.js"},
     "health_path": "/health", "sign_in_path": "/preview/sign-in",
     "environment": {"STRIPE_KEY": {"test_key": "STRIPE"}, "SITE": {"value": "preview"}},
     "scenarios": [{"name": "billing", "path": "/billing"}], "landing_scenario": "billing"},
    {"name": "website", "dockerfile": ".preview/website.Dockerfile", "context": "website", "port": 8080, "memory_mb": 256,
     "pins": [], "boot": None, "health_path": "/", "sign_in_path": None, "environment": {}, "scenarios": [],
     "landing_scenario": None}]}
V2 = {"version": 2, "targets": [
    {"name": "app", "install": install.INSTALL_PLACEHOLDER,
     "boot": {"prepare": "npm run db:migrate", "seed": "npm run seed", "serve": "node build/server.js"},
     "health_path": "/health", "sign_in_path": "/preview/sign-in",
     "environment": {"STRIPE_KEY": {"test_key": "STRIPE"}, "SITE": {"value": "preview"}},
     "scenarios": [{"name": "billing", "path": "/billing"}], "landing_scenario": "billing"},
    {"name": "website", "dir": "website", "install": install.INSTALL_PLACEHOLDER, "boot": {"serve": install.SERVE_PLACEHOLDER},
     "health_path": "/"}]}
OLD_EXAMPLE = """\
# The test-mode keys this repository's previews use. Copy this file to .env.preview ...

# Stripe dashboard, Developers > API keys, test mode.
PREVIEW_TEST_STRIPE=
"""


def git(root, *args):
    return subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True, text=True).stdout.strip()


class Repo(unittest.TestCase):
    def setUp(self):
        self.root = pathlib.Path(tempfile.mkdtemp(prefix="make-preview-"))
        self.values = pathlib.Path(tempfile.mkdtemp(prefix="test-values-")) / "test-values"
        git(self.root, "init", "-q", "-b", "main")
        git(self.root, "config", "user.email", "t@example.com")
        git(self.root, "config", "user.name", "t")
        git(self.root, "remote", "add", "origin", "https://github.com/cychien/site.git")
        self.proofs = pathlib.Path(tempfile.mkdtemp(prefix="proofs-"))
        self.install = install.Install(self.root, test_values=self.values, proofs=self.proofs)

    def put(self, path, text):
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)

    def commit(self, gated=True):
        if gated:
            self.put(".github/land.json", '{"version": 1, "mode": "gated"}\n')
        git(self.root, "add", "-A")
        git(self.root, "commit", "-qm", "base", "--allow-empty")
        git(self.root, "update-ref", "refs/remotes/origin/main", "HEAD")

    def fly(self):
        self.put(".github/workflows/land-preview.yml", "name: land-preview\n")
        self.put(".github/workflows/ci.yml", "name: ci\n")
        self.put(".preview/control/deploy.py", "print('fly')\n")
        self.put(".preview/Dockerfile", "FROM node:22\n")
        self.put(".preview/Caddyfile", ":8080\n")
        self.put(".preview/app.json", json.dumps(V1))
        self.put(".env.preview.example", OLD_EXAMPLE)
        self.put("website/vite.config.ts", "export default {}\n")
        self.put("AGENTS.md", "# Agents\n\nBe kind.\n")
        self.commit()


class Status(Repo):
    def test_no_gate_is_the_only_thing_said(self):
        self.commit(gated=False)
        self.assertEqual(install.status(self.install), (
            "no land gate: .github/land.json is not on the default branch. The owner runs `skit land setup` first",))

    def test_a_fly_repository_is_told_to_migrate_and_what_else_it_lacks(self):
        self.fly()
        self.assertEqual(install.status(self.install), (
            "still on Fly previews (.github/workflows/land-preview.yml, .preview/control, .preview/Dockerfile, "
            ".preview/Caddyfile, .preview/app.json (version 1)): `make-preview write` migrates it",
            ".preview/README.md is missing or not this skill's: `make-preview write` writes it",
            "AGENTS.md lacks the previews rule: `make-preview write` adds it",
            "website/vite.config.ts does not allow the `.sprites.app` host: add `server.allowedHosts: ['.sprites.app']` "
            "(Vite 6 and later refuse a host they do not know)",
            "this Sprite holds no test value for STRIPE: fill .env.preview and run `make-preview keys` (a key with no "
            "value runs its service switched off)",
        ))

    def test_a_set_up_repository_lists_nothing(self):
        self.fly()
        install.write(self.install, ())
        app = json.loads((self.root / install.APP).read_text())
        for target in app["targets"]:
            target["install"] = "npm ci"
            target["boot"]["serve"] = target["boot"]["serve"].replace(install.SERVE_PLACEHOLDER, "npx vite --port $PORT")
        (self.root / install.APP).write_text(json.dumps(app))
        self.put("website/vite.config.ts", "export default { server: { allowedHosts: ['.sprites.app'] } }\n")
        self.values.mkdir(parents=True)
        (self.values / "site.json").write_text('{"STRIPE": "sk_test_1"}')
        self.assertEqual(install.status(self.install), ())


class UnknownVersion(Repo):
    def test_a_version_this_skill_does_not_write_is_named(self):
        self.put(".preview/app.json", '{"version": 3, "targets": []}')
        self.commit()
        self.assertIn(".preview/app.json says version 3; this skill writes version 2: fix it by hand", install.status(self.install))


class RepoName(Repo):
    def test_an_origin_whose_name_is_a_path_step_is_refused(self):
        for url in ("git@github.com:..", "https://github.com/cychien/..", "https://github.com/cychien/a b"):
            git(self.root, "remote", "set-url", "origin", url)
            with self.assertRaises(install.Refused):
                install.repo_name(self.root)
        git(self.root, "remote", "set-url", "origin", "git@github.com:cychien/Site.git")
        self.assertEqual(install.repo_name(self.root), "Site")

    def test_targets_of_an_unknown_shape_name_no_keys(self):
        self.assertEqual(install.test_keys({"version": 3, "targets": {"frontend": {}}}), ())
        self.assertEqual(install.test_keys({"targets": ["x", {"environment": ["y"]}]}), ())


class Write(Repo):
    def test_it_migrates_a_fly_repository_and_a_second_run_changes_nothing(self):
        self.fly()
        self.assertEqual(install.write(self.install, ("MAPS",)), (
            ".github/workflows/land-preview.yml", ".preview/control", ".preview/Dockerfile", ".preview/Caddyfile",
            ".preview/app.json", ".preview/README.md", "AGENTS.md", ".env.preview.example", ".gitignore"))
        self.assertEqual(json.loads((self.root / install.APP).read_text()), V2)
        self.assertEqual(sorted(p.name for p in (self.root / ".github" / "workflows").iterdir()), ["ci.yml"])
        self.assertFalse((self.root / ".preview" / "control").exists())
        self.assertEqual((self.root / ".preview" / "README.md").read_bytes(), (install.ASSETS / ".preview" / "README.md").read_bytes())
        self.assertEqual((self.root / ".env.preview.example").read_text(), install.ENV_HEADER + """

# Stripe dashboard, Developers > API keys, test mode.
STRIPE=

# Where the owner gets MAPS's test-mode value.
MAPS=
""")
        agents = (self.root / "AGENTS.md").read_text()
        self.assertTrue(agents.startswith("# Agents\n\nBe kind.\n\n<!-- make-preview:rule -->\n## Previews\n"))
        self.assertEqual((self.root / ".gitignore").read_text(), ".env.preview\n")
        self.assertEqual(install.write(self.install, ("MAPS",)), ())

    def test_a_repository_without_previews_gets_the_scaffold(self):
        self.commit()
        self.assertEqual(install.write(self.install, ()), (".preview/app.json", ".preview/README.md", "AGENTS.md", ".gitignore"))
        self.assertEqual((self.root / install.APP).read_bytes(), (install.ASSETS / ".preview" / "app.json").read_bytes())
        self.assertEqual(install.status(self.install), (
            ".preview/app.json still holds placeholders: <the command that installs dependencies>, <the command that serves on $PORT>",))

    def test_a_preview_folder_that_links_outside_the_repository_is_refused_before_anything_is_deleted(self):
        outside = pathlib.Path(tempfile.mkdtemp(prefix="outside-"))
        (outside / "control").mkdir()
        (outside / "control" / "keep.txt").write_text("mine")
        self.put(".github/workflows/land-preview.yml", "name: land-preview\n")
        (self.root / ".preview").symlink_to(outside)
        self.commit()
        with self.assertRaises(install.Refused) as caught:
            install.write(self.install, ())
        self.assertEqual(str(caught.exception), ".preview/control is a symbolic link or lies outside the repository through one; nothing was changed")
        self.assertEqual((outside / "control" / "keep.txt").read_text(), "mine")
        self.assertTrue((self.root / ".github" / "workflows" / "land-preview.yml").exists())

    def test_a_contract_that_is_a_symbolic_link_is_refused_and_its_target_kept(self):
        outside = pathlib.Path(tempfile.mkdtemp(prefix="outside-")) / "app.json"
        outside.write_text(json.dumps(V1))
        (self.root / ".preview").mkdir()
        (self.root / ".preview" / "app.json").symlink_to(outside)
        self.commit()
        with self.assertRaises(install.Refused) as caught:
            install.write(self.install, ())
        self.assertEqual(str(caught.exception), ".preview/app.json is a symbolic link or lies outside the repository through one; nothing was changed")
        self.assertEqual(json.loads(outside.read_text()), V1)

    def test_a_bad_key_name_changes_nothing(self):
        self.fly()
        with self.assertRaises(install.Refused):
            install.write(self.install, ("lower",))
        self.assertTrue((self.root / ".preview" / "Dockerfile").exists())


class Keys(Repo):
    def test_only_the_named_keys_with_a_value_are_kept_with_mode_600(self):
        self.fly()
        app = json.loads((self.root / install.APP).read_text())
        app["targets"][1]["environment"] = {"MAPS_KEY": {"test_key": "MAPS"}}
        (self.root / install.APP).write_text(json.dumps(app))
        self.put(".env.preview", "# mine\nSTRIPE='sk_test_1'\nMAPS=\nUNRELATED=secret\n")
        self.assertEqual(install.keys(self.install), (("STRIPE",), ("MAPS",)))
        stored = self.values / "site.json"
        self.assertEqual(json.loads(stored.read_text()), {"STRIPE": "sk_test_1"})
        self.assertEqual(stat.S_IMODE(stored.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.values.stat().st_mode), 0o700)

    def test_a_line_that_is_not_name_value_is_refused_without_its_value(self):
        self.fly()
        self.put(".env.preview", "STRIPE sk_test_secret\n")
        with self.assertRaises(install.Refused) as caught:
            install.keys(self.install)
        self.assertEqual(str(caught.exception), ".env.preview:1 is not a NAME=value line")


class FakeRuntime:
    def __init__(self, up, shoot=None):
        self._up, self._shoot, self.calls = up, shoot, []

    @contextlib.contextmanager
    def hold(self, key, pr):
        self.calls.append(("hold", key, pr))
        try:
            yield
        finally:
            self.calls.append(("release",))

    def up(self, root, pr, head, tree=None):
        self.calls.append(("up", pr, head, (pathlib.Path(tree) / "index.html").read_text()))
        return self._up

    def shoot(self, root, pr, head, request, tree=None):
        self.calls.append(("shoot", pr, [(s.path, s.selector) for s in preview_request.shots_of(request)], request.session,
                           (pathlib.Path(tree) / "index.html").read_text()))
        return self._shoot

    def down(self, root, pr):
        self.calls.append(("down", pr))
        if any(call[0] == "shoot" for call in self.calls) and isinstance(self._shoot, preview_runtime.Photographed):
            for item in (*self._shoot.named, *self._shoot.smoke):
                pathlib.Path(item.file).unlink(missing_ok=True)


class Prove(Repo):
    def setUp(self):
        super().setUp()
        self.put("index.html", "committed")
        self.commit()
        self.put("index.html", "staged")
        git(self.root, "add", "index.html")
        self.put("index.html", "working tree only")
        self.head = git(self.root, "rev-parse", "HEAD")
        url = "https://site-pr-900000000--project-site--default--bot-979.sprites.app/"
        self.booted = preview_runtime.Booted(self.head, (preview_runtime.Target("app", "site-pr-900000000", url, ("STRIPE",)),), 4200)

    def prove(self, runtime, shots=(["/pricing", "#plans"],), signed_out=False):
        said = []
        code = install.prove(self.install, [list(s) for s in shots], signed_out, runtime, said.append)
        return code, said

    def test_the_staged_tree_boots_is_photographed_and_comes_down_with_its_images_kept(self):
        shots_dir = pathlib.Path(tempfile.mkdtemp(prefix="shots-"))
        png = shots_dir / "shot-1.png"
        png.write_bytes(b"\x89PNG")
        (self.proofs / "site").mkdir()
        (self.proofs / "site" / "old.png").write_bytes(b"old")
        shots = preview_runtime.Photographed(self.head, self.booted.targets[0].url, (preview_runtime.Shot("/pricing", "/pricing", png),), ())
        runtime = FakeRuntime(self.booted, shots)
        kept = self.proofs / "site" / "shot-1.png"
        self.assertEqual(self.prove(runtime), (0, [
            f"booted the staged tree at {self.booted.targets[0].url} in 4.2 s",
            "app runs STRIPE switched off: this Sprite holds no value",
            f"/pricing: {kept}"]))
        self.assertEqual(runtime.calls, [("hold", "make-preview:site", 900000000), ("down", 900000000),
                                         ("up", 900000000, self.head, "staged"), ("shoot", 900000000, [("/pricing", "#plans")], "reviewer", "staged"),
                                         ("down", 900000000), ("release",)])
        self.assertEqual(kept.read_bytes(), b"\x89PNG")
        self.assertEqual(sorted(p.name for p in (self.proofs / "site").iterdir()), ["shot-1.png"])

    def test_a_failed_boot_names_its_stage_and_still_comes_down(self):
        runtime = FakeRuntime(preview_runtime.Failed("health", "app", "no answer within 180 s", ("npm ERR!",)))
        self.assertEqual(self.prove(runtime), (1, ["failed at health (app): no answer within 180 s", "  npm ERR!"]))
        self.assertEqual(runtime.calls[-2:], [("down", 900000000), ("release",)])

    def test_a_page_that_failed_fails_the_proof(self):
        shots = preview_runtime.Photographed(self.head, self.booted.targets[0].url, (), (), ("/pricing: the page threw x",))
        self.assertEqual(self.prove(FakeRuntime(self.booted, shots))[0], 1)

    def test_off_the_sprite_it_says_where_to_run(self):
        runtime = FakeRuntime(preview_runtime.Unavailable("not a Sprite"))
        with self.assertRaises(install.Refused) as caught:
            self.prove(runtime)
        self.assertEqual(str(caught.exception), "no preview runtime here (not a Sprite): run make-preview on the project's "
                                                "Sprite (`ssh project-<name>`)")
        self.assertEqual(runtime.calls[-2:], [("down", 900000000), ("release",)])


class Command(Repo):
    def test_write_names_each_target_dockerfile_and_says_what_it_deleted(self):
        self.fly()
        self.put(".preview/website.Dockerfile", "FROM caddy\n")
        self.put(".preview/website.Caddyfile", ":8080\n")
        self.put(".preview/notes.Dockerfile/kept.md", "a folder, not a Fly file\n")
        git(self.root, "add", "-A")
        git(self.root, "commit", "-qm", "targets")
        self.assertIn(".preview/website.Caddyfile", install.status(self.install)[0])
        done = subprocess.run([sys.executable, str(SKILL / "bin" / "make-preview"), "--repo", str(self.root), "write"],
                              capture_output=True, text=True)
        self.assertEqual(done.stdout.splitlines()[:7], [
            "deleted .github/workflows/land-preview.yml", "deleted .preview/control", "deleted .preview/Dockerfile",
            "deleted .preview/Caddyfile", "deleted .preview/website.Caddyfile", "deleted .preview/website.Dockerfile",
            "wrote .preview/app.json"])
        self.assertTrue((self.root / ".preview/notes.Dockerfile/kept.md").exists())

    def test_the_command_line_runs_status_from_inside_the_repository(self):
        self.put("src/app.py", "")
        self.commit(gated=False)
        done = subprocess.run([sys.executable, str(SKILL / "bin" / "make-preview"), "--repo", str(self.root / "src"), "status"],
                              capture_output=True, text=True)
        self.assertEqual((done.returncode, done.stdout.strip()), (0, install.status(self.install)[0]))

    def test_the_retired_workflows_are_the_one_fly_vendored(self):
        self.assertEqual(install.retired_workflows(), (".github/workflows/land-preview.yml",))
        out = io.StringIO()
        with contextlib.redirect_stderr(out):
            self.assertEqual(install.main(["--repo", str(self.root), "prove"]), 1)
        self.assertEqual(out.getvalue(), "make-preview: prove needs at least one --shot <path> [<selector>]: the page that shows the app working\n")


if __name__ == "__main__":
    unittest.main()
