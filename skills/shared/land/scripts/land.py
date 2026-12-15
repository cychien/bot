#!/usr/bin/env python3
"""Land finished work: commit to merged pull request, without the user, stopping only where the user must look.

  land.py next [<pr>] [--title T --body-file F] [--reply <id>=<text> ...] [--shot PATH [SELECTOR] ... | --no-preview REASON] [--preview-signed-out] [--push] [--restack]
      The whole loop in one command. It pushes and opens the PR as the bot, arms auto-merge,
      updates a branch that fell behind, counts fix rounds, parks on the third, and prints the one thing left for you:
      a fix to make, a commit to create, or the sentinel to start. Run it again after you did that. Safe to repeat.
      In a repository without land's gate, or on merge_by_hand (~/.agents/land/config.json), it works as the user and
      never merges.
  land.py watch <owner>/<repo>#<n> --since <baseline>
      The sentinel's probe, exactly as `next` printed it. Exit 0: the PR changed since `next` printed the line, or
      `next` has something to do. Exit 8: keep waiting.
  land.py status [<pr>] [--held-ok] [--json]
      Exit 0 when this session has no landing in flight (or, with <pr>, when that PR is merged, parked, or closed).
      --held-ok also passes a PR that is held for the user's review while its watch runs. --landed-since <epoch> also
      fails a session whose landing neither began nor ended since then: an autonomous run's check, which no landing of
      an earlier run and no /land off passes.
  land.py setup [--repo OWNER/NAME] [--apply] [--design GLOB ...] [--content GLOB ...] [--check NAME ...]
                [--reviewer LOGIN ...]
      Per repository, by the user, with their own `gh` login: print what the merge gate needs, then, at a terminal,
      ask whether to make it so (--apply makes it so without asking; with no terminal and no --apply, nothing changes).
      Flags replace those fields of the repository's .github/land.json; with no config yet it proposes one.
  land.py runner install --relay URL --repo OWNER/NAME=PATH ... [--apply] | run | drain [--events] | sweep | status | stop <pr> | uninstall
      The local runner, the owner's to install: it long-polls the land relay's inbox and runs `next` for each pull
      request that needs an agent, starting a headless agent when `next` asks for a fix. `install` prints the plan, and
      with --apply writes ~/.agents/land/runner.json and a LaunchAgent. `drain` works what the inbox holds now and exits
      (a project Sprite's box runs it when the relay has work). `stop <pr>` ends the agent working on it. `sweep`
      takes down the Sprite previews of closed pull requests; a drain ends with one, and the box runs one at its start.

Exit codes: 0 done, waiting, or nothing to do; 1 the instruction printed needs you (setup: the user must act); 2 usage,
environment, or a refused --apply; 8 `watch` only, keep waiting.
"""
from __future__ import annotations

import argparse
import dataclasses
import json
import os
import signal
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from land_lib import preview_request
from land_lib import app_setup, by_hand, github, mode, model, paths, policy, previews, project_sprite, setup, siblings, steward, workspace  # noqa: E402

EXIT_OK, EXIT_ACT, EXIT_USAGE = 0, 1, 2


def repo_of(cwd: str) -> model.Repo:
    """The GitHub repository the checkout at `cwd` pushes to (its `origin`)."""
    try:
        found = workspace.repo_of_url(workspace.out(cwd, "remote", "get-url", "origin"))
    except workspace.WorkspaceError:
        found = None
    if found is None:
        raise ValueError("this checkout has no GitHub `origin`; pass --repo OWNER/NAME")
    return found


def _caller(args: argparse.Namespace):
    return mode.session_of_caller(args.session)


def _pr(text: str) -> model.PRRef:
    try:
        default = repo_of(os.getcwd())
    except ValueError:
        default = None
    return model.PRRef.parse(text, default)


def cmd_next(args: argparse.Namespace) -> int:
    """steward.advance, print steward.render; exit 0 for a Wait or a Done and 1 for a Fix, Commit, or Describe."""
    try:
        caller = _caller(args)
        pr = _pr(args.pr) if args.pr else None
        replies = []
        for item in args.reply:
            key, sep, text = item.partition("=")
            if not (sep and key.strip() and text.strip()):
                raise ValueError(f"--reply wants <id>=<text>, got {item!r}")
            replies.append((key.strip(), text.strip()))
        body, problems = None, ()
        if args.title or args.body_file:
            if args.body_file:
                with open(os.path.abspath(args.body_file), encoding="utf-8") as f:
                    body = f.read()
            problems = tuple(siblings.pr_rules().text_problems(args.title, body))
        if body is not None and preview_request.MARKER in body:
            problems += ("Use --shot or --no-preview for the reserved preview request.",)
        intent = preview_request.from_flags(args.shot, args.no_preview, args.preview_signed_out) if (
            args.shot or args.no_preview is not None or args.preview_signed_out) else None
    except (ValueError, OSError, siblings.MissingSkill) as e:
        print(f"next: {e}")
        return EXIT_USAGE
    request = steward.Request(pr=pr, title=args.title, body=body, problems=problems, replies=tuple(replies),
                              preview_request=intent, push=args.push, restack=args.restack)
    try:
        result = steward.advance(os.getcwd(), request, caller, say=lambda line: print(f"- {line}", flush=True))
    except (steward.StewardError, workspace.WorkspaceError, github.GitHubError, model.ConfigError, siblings.MissingSkill) as e:
        print(f"next: {e}")
        if isinstance(e, github.GitHubError) and e.transient:
            print("GitHub or the gateway did not answer; nothing is lost. Run next again in a minute.")
        return EXIT_USAGE
    print(steward.render(result, streamed=True))
    return EXIT_OK if isinstance(result.plan.instruction, (model.Wait, model.Done)) else EXIT_ACT


def cmd_watch(args: argparse.Namespace) -> int:
    try:
        pr = model.PRRef.parse(args.pr)
    except ValueError as e:
        print(f"watch: {e}")
        return EXIT_USAGE
    code, line = steward.watch(pr, args.since, os.getcwd())
    print(line)
    return code


def cmd_status(args: argparse.Namespace) -> int:
    try:
        caller = _caller(args)
        pr = _pr(args.pr) if args.pr else None
        code, facts = steward.status(os.getcwd(), pr, caller, held_ok=args.held_ok, landed_since=args.landed_since)
    except (ValueError, steward.StewardError, workspace.WorkspaceError, github.GitHubError, model.ConfigError, siblings.MissingSkill) as e:
        print(f"status: {e}")
        return EXIT_USAGE
    if args.json:
        print(json.dumps(facts, sort_keys=True))
    elif facts.get("url"):
        print(f"{facts['url']} is {facts['class']}" + (f", merged at {facts['merged_at']}" if facts.get("merged_at") else ""))
    elif facts.get("in_flight"):
        print(f"landing {facts['pr'] or 'not opened yet'}: {facts['class'] or 'unknown'}" + (", watched" if facts.get("watched") else ""))
    else:
        print("no landing in flight" + (f" (last: {facts['pr']}, {facts['outcome']})" if facts.get("pr") else ""))
    return code


def app_status(repo: model.Repo) -> setup.AppStatus:
    try:
        bot = github.Bot(repo)
        return setup.AppStatus(True, bot.login, bot.app_id())
    except github.NotGated as e:
        return setup.AppStatus(False, str(e))
    except (github.GitHubError, siblings.MissingSkill) as e:
        return setup.AppStatus(None, str(e))


def checkout_of(repo: model.Repo) -> bool:
    """Whether the working directory is a checkout of `repo`."""
    try:
        return repo_of(os.getcwd()).slug.lower() == repo.slug.lower()
    except ValueError:
        return False


def cmd_credential(args: argparse.Namespace) -> int:
    """git's credential helper protocol for https://github.com: a read token from the gateway for the repository git
    names, so a bot's Sprite clones and fetches any repository the App is installed on. It pushes nothing: land pushes
    with its own token."""
    if args.operation != "get":
        return EXIT_OK
    fields = dict(line.split("=", 1) for line in sys.stdin.read().splitlines() if "=" in line)
    if fields.get("protocol") != "https" or fields.get("host") != "github.com" or not fields.get("path"):
        return EXIT_OK
    try:
        repo = model.Repo.parse(fields.get("path", "").strip("/").removesuffix(".git"))
        token = github.Bot(repo).read_token()
    except (ValueError, github.GitHubError, siblings.MissingSkill) as e:
        print(f"land credential: {e}", file=sys.stderr)
        return EXIT_OK
    print(f"username=x-access-token\npassword={token}")
    return EXIT_OK


def cmd_setup(args: argparse.Namespace) -> int:
    try:
        repo = model.Repo.parse(args.repo) if args.repo else repo_of(os.getcwd())
    except ValueError as e:
        print(f"setup: {e}")
        return EXIT_USAGE
    try:
        listed = by_hand.config(repo)
    except model.ConfigError as e:
        print(f"setup: {e}")
        return EXIT_USAGE
    if listed:
        print(f"setup: {repo.slug} is on {by_hand.KEY} in {paths.config()}, so land opens its pull requests as you and never "
              f"merges them; it gets no gate. Take it off that list first to gate it.")
        return EXIT_USAGE
    gh, relay = setup.Gh(), None
    if args.as_app:
        try:
            granted = app_setup.token(repo)
        except app_setup.AppSetupError as e:
            print(f"setup: {e}")
            return EXIT_USAGE
        setup_token, relay = granted.token, granted.relay
        gh = setup.Gh(app_setup.gh_runner(setup_token))
        if args.apply:
            try:
                if args.deploy:
                    stored = app_setup.deploy_secrets(repo, args.deploy)
                    print(f"stored {', '.join(stored)} as {repo.slug}'s secrets, from the gateway")
                if checkout_of(repo):
                    default = setup.read(gh, repo, app_status).default_branch
                    pushed = app_setup.publish(os.getcwd(), default, setup_token)
                    if pushed:
                        print(f"pushed this checkout's {pushed[:12]} to {default}, before the gate")
            except (app_setup.AppSetupError, setup.SetupError) as e:
                print(f"setup: {e}")
                return EXIT_USAGE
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
    base = existing or setup.propose(found).config()
    config = dataclasses.replace(base, mode=model.RepoMode.GATED, **given)
    if policy.PREVIEW_CHECK in config.checks:
        print(f"setup: `{policy.PREVIEW_CHECK}` leaves the checks list: land reports it as its App, and land/policy waits "
              "for it exactly where a pull request asks for a preview\n")
    try:
        model.RepoConfig.from_text(config.to_text())
    except model.ConfigError as e:
        print(f"setup: {e}")
        return EXIT_USAGE
    want = setup.staged(found, setup.desired(config, found.app.app_id))
    checked = setup.audit(found, want)
    sprite, sprite_note = (None, None) if args.as_app else project_sprite.plan(repo)
    if sprite_note:
        checked = dataclasses.replace(checked, notes=checked.notes + (sprite_note,))
    changes = setup.diff(found, want) + ((sprite,) if sprite else ())
    print(setup.report(found, want, changes, checked))
    app_missing = found.app.installed is False
    if existing is None and not given:
        print(f"\nNo {model.CONFIG_PATH} yet: the config above is a proposal. To change any of it, run:\n  "
              + setup.command(os.path.abspath(__file__), config, repo if args.repo else None))
    if checked.refusals:
        print("\nSetup changes nothing until each refusal above is fixed.")
        return EXIT_USAGE if args.apply else EXIT_ACT
    if not args.apply and not (changes and _confirmed(len(changes))):
        if changes:
            print("\nNothing changed. Answer y when setup asks, or pass --apply, to make these changes.")
            return EXIT_ACT
        return EXIT_ACT if app_missing else EXIT_OK
    if changes:
        print("\nApplying:")
        try:
            setup.apply(gh, found, want, changes, say=lambda line: print(f"  {line}"))
        except setup.SetupError as e:
            print(f"  stopped: {e}\nThe repository is at least as gated as it was; fix the cause and run setup again.")
            return EXIT_USAGE
        sys.stdout.flush()
        if sprite and not project_sprite.create(repo):
            print(f"  stopped: the project Sprite is not ready; the lines above say why. The gate is in place; run setup "
                  "again to finish the Sprite.")
            return EXIT_USAGE
        print(f"Applied {len(changes)} change{'s' if len(changes) != 1 else ''}.")
    joined = _join_runner(repo, relay)
    if joined:
        print(joined)
    return EXIT_ACT if app_missing else EXIT_OK


def _confirmed(count: int) -> bool:
    """The person at a terminal says yes to the changes listed above. An agent's shell has no terminal, so it never does."""
    if not sys.stdin.isatty():
        return False
    try:
        answer = input(f"\nApply {'this change' if count == 1 else f'these {count} changes'}? [y/N] ")
    except EOFError:
        return False
    return answer.strip().lower() in ("y", "yes")


def _join_runner(repo: model.Repo, relay: str | None = None) -> str | None:
    """Add a repository set up from its own main checkout to an installed runner, or with `relay` (a bot's Sprite) to
    the runner it then makes; why not, when it cannot."""
    from land_lib import runner
    try:
        root = workspace.out(os.getcwd(), "rev-parse", "--show-toplevel")
        if workspace.repo_of_url(workspace.out(root, "remote", "get-url", "origin")) != repo:
            return None
        return runner.add_repo(repo, root, relay)
    except workspace.WorkspaceError:
        return None
    except (OSError, ValueError) as e:
        return f"runner: not added ({e}); `skit land runner install` names its checkout"


def parser() -> argparse.ArgumentParser:
    # No abbreviated options: land's hook reads `--push` and `--session` by their exact names.
    p = argparse.ArgumentParser(prog="land.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter, allow_abbrev=False)
    p.add_argument("--session", metavar="AGENT:ID", help="the agent session this call works for; default: the one the environment names")
    sub = p.add_subparsers(dest="verb", required=True)

    s = sub.add_parser("next", allow_abbrev=False, help="advance the landing as far as it goes without you")
    s.add_argument("pr", nargs="?", help="take over this pull request; default: this session's, else this branch's")
    s.add_argument("--title", help="Conventional Commits title; needed once, to open the pull request")
    s.add_argument("--body-file", help="the description, with the open-pr sections; needed once")
    s.add_argument("--reply", action="append", default=[], metavar="ID=TEXT",
                   help="answer a review thread or comment in words, without a change")
    shots = s.add_mutually_exclusive_group()
    shots.add_argument("--shot", action="append", nargs="+", default=[], metavar="PATH_OR_SELECTOR",
                       help="hold for the owner's review: a preview page and optional CSS selector; repeat for more pages")
    shots.add_argument("--no-preview", metavar="REASON", help="why the change needs no review or preview: it merges on green")
    s.add_argument("--preview-signed-out", action="store_true", help="show the signed-out view for an auth change")
    s.add_argument("--push", action="store_true", help="local-merge repository only: the user said push, so push the default branch")
    s.add_argument("--restack", action="store_true", help="a stacked layer GitHub could not rebase: rebase it locally and push with a lease")
    s.set_defaults(func=cmd_next)

    s = sub.add_parser("watch", allow_abbrev=False, help="the sentinel's probe: exit 0 when `next` has something to do, 8 while it does not")
    s.add_argument("pr", help="owner/name#number")
    s.add_argument("--since", required=True, metavar="BASELINE", help="the fingerprint `next` printed with the sentinel line")
    s.set_defaults(func=cmd_watch)

    s = sub.add_parser("status", allow_abbrev=False, help="exit 0 when no landing is in flight")
    s.add_argument("pr", nargs="?")
    s.add_argument("--held-ok", action="store_true", help="also exit 0 for a PR held for the user's review whose watch runs")
    s.add_argument("--landed-since", type=float, metavar="EPOCH",
                   help="exit 1 until this session's landing began or ended at or after this time: an autonomous run's check")
    s.add_argument("--json", action="store_true")
    s.set_defaults(func=cmd_status)

    s = sub.add_parser("setup", allow_abbrev=False, help="put the merge gate on this repository (the user's command)")
    s.add_argument("--repo", metavar="OWNER/NAME", help="default: the checkout's origin")
    s.add_argument("--apply", action="store_true", help="make the changes without asking; without it, setup asks at a terminal and changes nothing elsewhere")
    s.add_argument("--design", action="append", metavar="GLOB", help="a path whose change waits for the owner's review")
    s.add_argument("--content", action="append", metavar="GLOB", help="a published-content path that waits for the owner's review")
    s.add_argument("--check", action="append", metavar="NAME", help="a CI check every pull request must pass")
    s.add_argument("--reviewer", action="append", metavar="LOGIN", help="a login whose approval releases a held pull request")
    s.add_argument("--as-app", action="store_true",
                   help="on a bot's Sprite: run as the land App with the setup token the owner's /land-setup allows")
    s.add_argument("--deploy", choices=app_setup.PROVIDERS,
                   help="with --as-app --apply: have the gateway store this provider's deploy credentials as repository secrets")
    s.set_defaults(func=cmd_setup)

    s = sub.add_parser("credential", allow_abbrev=False, help="git's credential helper for https://github.com, through the gateway")
    s.add_argument("operation", help="get, store, or erase, as git passes it")
    s.set_defaults(func=cmd_credential)

    s = sub.add_parser("runner", allow_abbrev=False, help="the local runner that takes the land relay's inbox (the owner's to install)")
    s.add_argument("verb", choices=("install", "run", "drain", "sweep", "status", "stop", "uninstall"))
    s.add_argument("pr", nargs="?", help="stop: the pull request whose agent to stop")
    s.add_argument("--relay", metavar="URL", help="install: the land relay's URL")
    s.add_argument("--repo", action="append", metavar="OWNER/NAME=PATH", help="install: a repository and the checkout the runner clones from")
    s.add_argument("--apply", action="store_true", help="install: write runner.json and the LaunchAgent, and start it")
    s.add_argument("--events", action="store_true", help="drain: print each owner-visible event as a JSON line, for the box")
    s.set_defaults(func=cmd_runner)
    return p


def cmd_runner(args: argparse.Namespace) -> int:
    from land_lib import runner, service
    if args.verb == "install":
        try:
            config = runner.install_config(args.relay, args.repo or ())
        except ValueError as e:
            print(f"runner install: {e}", file=sys.stderr)
            return 2
        print(f"runner.json ({runner.config_path()}):\n{json.dumps(config.to_json(), indent=2)}")
        if not service.supported():
            if args.apply:
                runner.save(config)
            print(service.UNSUPPORTED if args.apply else "Run again with --apply to write it.")
            return 0
        path_env = service.login_path()
        print(f"LaunchAgent {service.plist_path()}: runs `{sys.executable} {runner.LAND_SCRIPT} runner run` at login, PATH from your login shell")
        if not args.apply:
            print("Run again with --apply to write both and start it.")
            return 0
        previous = runner.config_path().read_bytes() if runner.config_path().exists() else None

        def restore() -> None:
            if previous is None:
                runner.config_path().unlink(missing_ok=True)
            else:
                runner.config_path().write_bytes(previous)

        runner.save(config)
        try:
            print(service.install(service.plist(path_env), restore=restore))
        except OSError as e:
            restore()
            print(f"runner install: {e}", file=sys.stderr)
            return 1
        return 0
    if args.verb == "uninstall":
        try:
            print(service.uninstall())
        except OSError as e:
            print(f"runner uninstall: {e}", file=sys.stderr)
            return 1
        return 0
    if args.verb == "status":
        try:
            config = runner.load()
        except (OSError, ValueError) as e:
            print(f"no runner configured ({e})")
            return 1
        job = f"; launchd job {'running' if service.running() else 'not running'}" if service.supported() else ""
        print(f"relay {config.relay}; repos {', '.join(sorted(config.repos))}; {config.slots} slots{job}")
        return 0
    if args.verb == "stop":
        if not args.pr:
            print("runner stop needs the pull request whose agent to stop: runner stop <owner>/<name>#<n>", file=sys.stderr)
            return 2
        pr = _pr(args.pr)
        target = runner.stop_path(pr)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.touch()
        print(f"asked the runner to stop the agent on {pr.text}")
        return 0
    config = runner.load()
    if args.verb == "sweep":
        previews.sweep(dict(config.repos), say=lambda line: print(line, file=sys.stderr))
        return 0
    try:
        with runner.only_runner():
            if args.verb == "drain":
                events = runner.print_event if args.events else (lambda event: None)
                worker = runner.Runner(config, runner.Inbox(config.relay), log=lambda line: print(line, file=sys.stderr), event=events,
                                       sweep=lambda repos: previews.sweep(repos, say=lambda line: print(line, file=sys.stderr)))
            else:
                worker = runner.Runner(config, runner.Inbox(config.relay))
            signal.signal(signal.SIGTERM, lambda *_: worker.shut_down())
            worker.drain() if args.verb == "drain" else worker.serve()
    except OSError as e:
        print(f"runner {args.verb}: {e}", file=sys.stderr)
        return 1
    return 0


def main(argv: list[str] | None = None) -> int:
    args = parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
