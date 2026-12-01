#!/usr/bin/env python3
"""Land finished work behind a merge gate on GitHub.

  land.py setup [--repo OWNER/NAME] [--apply] [--design GLOB ...] [--content GLOB ...] [--check NAME ...]
                [--reviewer LOGIN ...] [--preview CMD]
      Per repository, by the user, with their own `gh` login: print what the merge gate needs, and with --apply make
      it so. Flags replace those fields of the repository's .github/land.json; with no config yet and no flags, it
      prints a proposal as the exact command that applies it.

Exit codes: 0 done or nothing to do, 1 the user must act (confirm a proposal, install the App, fix a refusal), 2 usage,
environment, or a refused --apply.
"""
from __future__ import annotations

import argparse
import dataclasses
import os
import re
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from land_lib import github, model, setup, siblings  # noqa: E402

EXIT_OK, EXIT_ACT, EXIT_USAGE = 0, 1, 2
REMOTE = re.compile(r"github\.com[:/]([^/\s]+)/([^/\s]+?)(?:\.git)?/?$")


def repo_of(cwd: str) -> model.Repo:
    """The GitHub repository the checkout at `cwd` pushes to (its `origin`)."""
    done = subprocess.run(["git", "-C", cwd, "remote", "get-url", "origin"], capture_output=True, text=True)
    match = REMOTE.search(done.stdout.strip())
    if done.returncode or not match:
        raise ValueError("this checkout has no GitHub `origin`; pass --repo OWNER/NAME")
    return model.Repo(match.group(1), match.group(2))


def app_status(repo: model.Repo) -> setup.AppStatus:
    try:
        return setup.AppStatus(True, github.Bot(repo).login)
    except github.NotGated as e:
        return setup.AppStatus(False, str(e))
    except (github.GitHubError, siblings.MissingSkill) as e:
        return setup.AppStatus(None, str(e))


def cmd_setup(args: argparse.Namespace) -> int:
    try:
        repo = model.Repo.parse(args.repo) if args.repo else repo_of(os.getcwd())
    except ValueError as e:
        print(f"setup: {e}")
        return EXIT_USAGE
    gh = setup.Gh()
    try:
        found = setup.read(gh, repo, app_status)
    except setup.SetupError as e:
        print(f"setup: {e}")
        return EXIT_USAGE
    existing = None
    if found.config_text is not None:
        try:
            existing = model.RepoConfig.from_text(found.config_text)
        except model.ConfigError as e:
            print(f"setup: the repository's config does not parse ({e}); starting from a proposal")
    flags = {"design": args.design, "content": args.content, "checks": args.check, "reviewers": args.reviewer}
    given = {key: tuple(value) for key, value in flags.items() if value is not None}
    if args.preview is not None:
        given["preview"] = args.preview or None
    base = existing or setup.propose(found).config()
    config = dataclasses.replace(base, mode=model.RepoMode.GATED, **given)
    want = setup.desired(config)
    checked = setup.audit(found, want)
    changes = setup.diff(found, want)
    print(setup.report(found, want, changes, checked))
    app_missing = found.app.installed is False
    if existing is None and not given:
        print(f"\nNo {model.CONFIG_PATH} yet. Check the proposal above, change any flag, and run:\n  "
              + setup.command(os.path.abspath(__file__), config, repo if args.repo else None))
        return EXIT_ACT
    if checked.refusals:
        print("\nSetup changes nothing until each refusal above is fixed.")
        return EXIT_USAGE if args.apply else EXIT_ACT
    if not args.apply:
        if changes:
            print("\nRun again with --apply to make these changes.")
        return EXIT_ACT if app_missing else EXIT_OK
    if changes:
        print("\nApplying:")
        try:
            setup.apply(gh, found, want, changes, say=lambda line: print(f"  {line}"))
        except setup.SetupError as e:
            print(f"  stopped: {e}\nThe repository is at least as gated as it was; fix the cause and run setup again.")
            return EXIT_USAGE
        print(f"Applied {len(changes)} change{'s' if len(changes) != 1 else ''}.")
    return EXIT_ACT if app_missing else EXIT_OK


def parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="land.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="verb", required=True)
    s = sub.add_parser("setup", help="put the merge gate on this repository (the user's command)")
    s.add_argument("--repo", metavar="OWNER/NAME", help="default: the checkout's origin")
    s.add_argument("--apply", action="store_true", help="make the changes; without it, only print them")
    s.add_argument("--design", action="append", metavar="GLOB", help="a path whose change waits for the owner's review")
    s.add_argument("--content", action="append", metavar="GLOB", help="a published-content path that waits for the owner's review")
    s.add_argument("--check", action="append", metavar="NAME", help="a CI check every pull request must pass")
    s.add_argument("--reviewer", action="append", metavar="LOGIN", help="a login whose approval releases a held pull request")
    s.add_argument("--preview", metavar="CMD", help="the command that deploys a preview and prints its URL last; '' for none")
    s.set_defaults(func=cmd_setup)
    return p


def main(argv: list[str] | None = None) -> int:
    args = parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
