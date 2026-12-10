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
      --previews then runs `preview enable` with --key, --org, --name, and --region.
  land.py preview [enable | update | keys] [--repo OWNER/NAME] [--apply] [--key NAME ...] [--org ORG] [--name N] [--region R]
      The user's, in the repository's checkout. Bare: print the previews' state. `enable` starts an agent running
      make-preview in a new worktree, unless a proved branch waits, then installs that branch in a pull request the
      user's login opens with auto-merge armed, stores the secrets, and requires preview/boot. `update` does the same
      on a repository whose previews are on. `keys` asks for each declared test key's value and stores them again.
  land.py runner install --relay URL --repo OWNER/NAME=PATH ... [--apply] | run | drain [--events] | status | stop <pr> | uninstall
      The local runner, the owner's to install: it long-polls the land relay's inbox and runs `next` for each pull
      request that needs an agent, starting a headless agent when `next` asks for a fix. `install` prints the plan, and
      with --apply writes ~/.agents/land/runner.json and a LaunchAgent. `drain` works what the inbox holds now and exits
      (a project Sprite's box runs it when the relay has work). `stop <pr>` ends the agent working on it.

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
from land_lib import by_hand, github, mode, model, paths, policy, preview, setup, setup_previews, siblings, steward, workspace  # noqa: E402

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
        return setup.AppStatus(True, github.Bot(repo).login)
    except github.NotGated as e:
        return setup.AppStatus(False, str(e))
    except (github.GitHubError, siblings.MissingSkill) as e:
        return setup.AppStatus(None, str(e))


def _gated_repo(args: argparse.Namespace, verb: str):
    """The repository this command works on, or the exit code after saying why it cannot be one land gates."""
    try:
        repo = model.Repo.parse(args.repo) if args.repo else repo_of(os.getcwd())
    except ValueError as e:
        print(f"{verb}: {e}")
        return EXIT_USAGE
    try:
        listed = by_hand.config(repo)
    except model.ConfigError as e:
        print(f"{verb}: {e}")
        return EXIT_USAGE
    if listed:
        print(f"{verb}: {repo.slug} is on {by_hand.KEY} in {paths.config()}, so land opens its pull requests as you and never "
              f"merges them; it gets no gate. Take it off that list first to gate it.")
        return EXIT_USAGE
    return repo


def cmd_setup(args: argparse.Namespace) -> int:
    repo = _gated_repo(args, "setup")
    if isinstance(repo, int):
        return repo
    gh = setup.Gh()
    code, app_missing = _converge(gh, repo, lambda found, round_: _setup_plan(args, repo, found), args.apply, "skit land setup",
                                  wait=args.previews)
    if code != EXIT_OK:
        return code
    joined = _join_runner(repo)
    if joined:
        print(joined)
    if args.previews and not app_missing:
        print()
        return _preview_install(args, repo, "enable", gh)
    return EXIT_ACT if app_missing else EXIT_OK


SETUP_ROUNDS = 3


def _converge(gh: setup.Gh, repo: model.Repo, plan, apply: bool, command: str, agreed: bool = False,
              wait: bool = False) -> tuple[int, bool]:
    """Plan, agree, apply, and wait for the owner's pull request to merge, for at most SETUP_ROUNDS rounds: (the exit
    code, whether the App is missing). Each round is agreed at the terminal unless `apply` or `agreed` (the owner agreed
    to the whole of it before an agent ran). It waits when a change follows the merge, and with `wait` whenever the
    pull request is open. `plan(found, round)` returns (want, changes, audit) or an exit code."""
    app_missing = False
    for round_ in range(SETUP_ROUNDS):
        try:
            found = setup.read(gh, repo, app_status)
        except setup.SetupError as e:
            print(f"{command}: {e}")
            return EXIT_USAGE, app_missing
        planned = plan(found, round_)
        if isinstance(planned, int):
            return planned, app_missing
        want, changes, checked = planned
        app_missing = found.app.installed is False
        if checked.refusals:
            print("\nNothing changes until each refusal above is fixed.")
            return (EXIT_USAGE if apply or agreed else EXIT_ACT), app_missing
        if not (apply or agreed):
            if changes and not _confirmed(len(changes)):
                print("\nNothing changed. Answer y when it asks, or pass --apply, to make these changes.")
                return EXIT_ACT, app_missing
            if not changes and not (wait and found.setup_pr):
                return (EXIT_ACT if app_missing else EXIT_OK), app_missing
        pr = found.setup_pr
        if changes:
            print("\nApplying:")
            try:
                pr = setup.apply(gh, found, want, changes, say=lambda line: print(f"  {line}")) or pr
            except setup.SetupError as e:
                print(f"  stopped: {e}\nThe repository is at least as gated as it was; fix the cause and run `{command}` again.")
                return EXIT_USAGE, app_missing
            print(f"Applied {len(changes)} change{'s' if len(changes) != 1 else ''}.")
        if pr is None or not (wait or setup.follows(found, want)):
            return EXIT_OK, app_missing
        print(f"\nWaiting for {pr.url} to merge (Ctrl-C stops waiting and leaves it armed; run `{command}` again once it merges).")
        try:
            outcome = setup.wait_for_merge(gh, repo, pr.number)
        except KeyboardInterrupt:
            print(f"\nStopped waiting. {pr.url} stays armed; run `{command}` again once it merges.")
            return EXIT_ACT, app_missing
        except setup.SetupError as e:
            print(f"{command}: {e}")
            return EXIT_USAGE, app_missing
        if outcome != "merged":
            reason = {"closed": "it was closed without merging", "timeout": "it has not merged in 30 minutes"}.get(outcome, outcome)
            print(f"{pr.url} did not merge: {reason}. Fix it and run `{command}` again.")
            return EXIT_ACT, app_missing
        print(f"{pr.url} merged.\n")
    return EXIT_OK, app_missing


def _gate_config(found: setup.Found, config: model.RepoConfig) -> model.RepoConfig:
    """`config` as the gate requires it: with `preview/boot` while the preview workflow is on the default branch."""
    return setup.with_boot_check(config) if setup.preview_workflow_present(found) else config


def _setup_plan(args: argparse.Namespace, repo: model.Repo, found: setup.Found):
    """(want, changes, audit) for `found`, with the report printed, or the exit code when the config does not parse."""
    existing = None
    if found.config_text is not None:
        try:
            existing = model.RepoConfig.from_text(found.config_text)
        except model.ConfigError as e:
            print(f"setup: the repository's config does not parse ({e}); starting from a proposal")
    flags = {"design": args.design, "content": args.content, "checks": args.check, "reviewers": args.reviewer}
    given = {key: tuple(value) for key, value in flags.items() if value is not None}
    base = existing or setup.propose(found).config()
    config = _gate_config(found, dataclasses.replace(base, mode=model.RepoMode.GATED, **given))
    try:
        model.RepoConfig.from_text(config.to_text())
    except model.ConfigError as e:
        print(f"setup: {e}")
        return EXIT_USAGE
    want = setup.staged(found, setup.desired(config))
    checked = setup.audit(found, want)
    changes = setup.diff(found, want)
    print(setup.report(found, want, changes, checked))
    if existing is None and not given:
        print(f"\nNo {model.CONFIG_PATH} yet: the config above is a proposal. To change any of it, run:\n  "
              + setup.command(os.path.abspath(__file__), config, repo if args.repo else None))
    return want, changes, checked


def cmd_preview(args: argparse.Namespace) -> int:
    repo = _gated_repo(args, "preview")
    if isinstance(repo, int):
        return repo
    gh = setup.Gh()
    if args.verb_preview in ("enable", "update"):
        return _preview_install(args, repo, args.verb_preview, gh)
    try:
        found = setup.read(gh, repo, app_status)
    except setup.SetupError as e:
        print(f"preview: {e}")
        return EXIT_USAGE
    if args.verb_preview == "keys":
        return _preview_keys(gh, found)
    root = setup_previews.checkout_of(repo, os.getcwd())
    print(preview.render(preview.read(gh, found, siblings.make_preview(), root), found))
    return EXIT_OK


def _secret_input(prompt: str) -> str:
    import getpass
    return getpass.getpass(prompt)


def _test_values(names: tuple[str, ...], slug: str, make_preview, command: str):
    """(PREVIEW_TEST_VALUES as JSON, or None when `names` is empty) from the environment or the owner's hidden input,
    checked by make-preview's own control; or the exit code after saying why not."""
    if not names:
        return None
    text = os.environ.get("PREVIEW_TEST_VALUES")
    if text:
        try:
            values = json.loads(text)
        except ValueError:
            values = None
        if not isinstance(values, dict):
            print(f"{command}: PREVIEW_TEST_VALUES is not a JSON object")
            return EXIT_USAGE
    elif sys.stdin.isatty():
        print(f"The previews need a test-mode value for {', '.join(names)}. Each is stored only as the repository's "
              "PREVIEW_TEST_VALUES secret.")
        values = preview.ask_values(names, _secret_input)
    else:
        print(f"{command}: the previews need test values for {', '.join(names)}: run it at a terminal, or set "
              "PREVIEW_TEST_VALUES to their JSON")
        return EXIT_USAGE
    missing = [name for name in names if not values.get(name)]
    if missing:
        print(f"{command}: no value for {', '.join(missing)}; every key the previews declare needs one")
        return EXIT_USAGE
    values = {name: values[name] for name in names}
    problem = make_preview.new_test_values_problem(values, slug)
    if problem:
        print(f"{command}: {problem}")
        return EXIT_USAGE
    return json.dumps(values)


def _preview_keys(gh: setup.Gh, found: setup.Found) -> int:
    make_preview = siblings.make_preview()
    if make_preview is None:
        print("preview keys: make-preview is not installed beside land")
        return EXIT_USAGE
    keys = preview.declared_keys(gh, found) if setup.preview_workflow_present(found) else ()
    if not keys:
        print(f"preview keys: the previews on {found.default_branch} declare no test key; "
              "`skit land preview update --key <NAME>` gives a service one")
        return EXIT_ACT
    value = _test_values(keys, found.repo.slug, make_preview, "preview keys")
    if isinstance(value, int):
        return value
    try:
        gh.secret(found.repo, "PREVIEW_TEST_VALUES", value)
    except setup.SetupError as e:
        print(f"preview keys: {e}")
        return EXIT_USAGE
    print(f"stored PREVIEW_TEST_VALUES for {', '.join(keys)}")
    return EXIT_OK


def _preview_install(args: argparse.Namespace, repo: model.Repo, verb: str, gh: setup.Gh) -> int:
    """`preview enable` or `update`: install the branch make-preview proved, starting an agent that makes one when none
    waits, then finish as setup does: the owner's pull request, the secrets, and `preview/boot`."""
    from land_lib import preview_agent
    command = f"skit land preview {verb}"
    root = setup_previews.checkout_of(repo, os.getcwd())
    if root is None:
        print(f"preview {verb}: run it in {repo.slug}'s checkout, which holds the branch it installs")
        return EXIT_USAGE
    make_preview = siblings.make_preview()
    if make_preview is None:
        print(f"preview {verb}: make-preview is not installed beside land")
        return EXIT_USAGE
    try:
        found = setup.read(gh, repo, app_status)
    except setup.SetupError as e:
        print(f"preview {verb}: {e}")
        return EXIT_USAGE
    if found.config_text is None:
        print(f"preview {verb}: {repo.slug} has no land gate yet: `skit land setup --previews` sets it up with previews")
        return EXIT_ACT
    try:
        config = model.RepoConfig.from_text(found.config_text)
    except model.ConfigError as e:
        print(f"preview {verb}: the repository's config does not parse ({e}): run `skit land setup` first")
        return EXIT_ACT
    if setup.diff(found, setup.staged(found, setup.desired(_gate_config(found, config)))):
        fix = "`skit land setup --previews` updates it, then turns previews on" if verb == "enable" else "run `skit land setup` first"
        print(f"preview {verb}: the land gate on {repo.slug} is not current: {fix}")
        return EXIT_ACT
    on = setup.preview_workflow_present(found)
    if verb == "update" and not on:
        print(f"preview update: previews are off on {repo.slug}: `skit land preview enable` turns them on")
        return EXIT_ACT
    keys = tuple(args.key or ())
    bad = [k for k in keys if not preview.KEY_NAME.fullmatch(k)]
    if bad:
        print(f"preview {verb}: {', '.join(bad)}: a key is an environment variable name, such as STRIPE_KEY")
        return EXIT_USAGE
    declared = preview.declared_keys(gh, found) if on else ()
    added = sorted(set(keys) - set(declared))
    if on and added and any(path.startswith(f"{preview.CONTROL}/") for path in preview.stale(found, make_preview)):
        print(f"preview {verb}: {found.default_branch}'s {preview.CONTROL}/ is older than this make-preview and refuses a "
              f"pull request that adds a test key: run `skit land preview update` without --key first, then add "
              f"{', '.join(added)}")
        return EXIT_ACT
    names = tuple(sorted(set(keys) | set(declared)))
    test_values = _test_values(names, repo.slug, make_preview, f"preview {verb}")
    if isinstance(test_values, int):
        return test_values
    env = dict(os.environ)
    store = frozenset()
    if test_values is not None:
        env["PREVIEW_TEST_VALUES"] = test_values
        store = frozenset({"PREVIEW_TEST_VALUES"})

    agreed_proof = None

    def plan(found: setup.Found, round_: int):
        gathered = setup_previews.gather(root, found, make_preview, env, carry=round_ == 0, store=store if round_ == 0 else frozenset())
        previews = gathered.previews
        if previews is not None and previews.branch is not None and (previews.branch, previews.commit) != agreed_proof:
            gathered = dataclasses.replace(gathered, refusals=gathered.refusals + (
                f"{previews.branch} at {(previews.commit or '')[:12]} was proved in this checkout after {agreed_proof[0]} at "
                f"{agreed_proof[1][:12]}, so this command installs neither: run it again to install the newer proof",))
        config = setup.with_boot_check(model.RepoConfig.from_text(found.config_text))
        want = setup.staged(found, setup.desired(config, previews, setup.boot_waits(found, config, previews)))
        checked = setup.audit(found, want)
        checked = dataclasses.replace(checked, refusals=checked.refusals + gathered.refusals, notes=checked.notes + gathered.notes)
        changes = setup.diff(found, want)
        print(setup.report(found, want, changes, checked, f"land preview {verb}"))
        return want, changes, checked

    waiting = setup_previews.gather(root, found, make_preview, env, carry=True, store=store)
    if waiting.refusals:
        print("\n".join(f"preview {verb}: {r}" for r in waiting.refusals))
        return EXIT_ACT
    if waiting.previews is None or not waiting.previews.entries:
        answers = _answers(args, gh, found, on, names)
        if isinstance(answers, int):
            return answers
        print(f"No proved branch waits in this checkout, so an agent prepares the previews: it runs /make-preview in a new "
              f"worktree for about 20 to 40 minutes, proving them on Fly in {answers.org}. Then this command opens the "
              f"previews pull request with your login, auto-merge armed, so it merges once its checks pass with no review, "
              f"stores the secrets the previews lack, and requires {policy.PREVIEW_CHECK}.")
        if not (args.apply or _agreed("Start the agent, then install what it proves?")):
            print("Nothing changed. Answer y, or pass --apply, to start it.")
            return EXIT_ACT
        try:
            outcome = preview_agent.run(root, repo, found.default_branch, verb, answers, test_values)
        except preview_agent.AgentError as e:
            print(f"preview {verb}: {e}")
            return EXIT_USAGE
        except KeyboardInterrupt:
            print("\nStopped the agent. Its worktree stays at its path above; nothing on GitHub changed.")
            return EXIT_ACT
        proved = make_preview.proved_branch(root)
        if outcome.code or proved is None or proved.name != outcome.branch:
            print(f"preview {verb}: the agent ended without a proved commit on {outcome.branch} (exit {outcome.code}). "
                  f"Its last message:\n{outcome.last.strip()[-1500:] or '(none)'}\nIts worktree is {outcome.where}, its "
                  f"whole output {outcome.log}; nothing on GitHub changed.")
            return EXIT_ACT
        print(f"\nThe agent proved {proved.name} at {proved.commit[:12]}.\n")
        agreed, agreed_proof = True, (proved.name, proved.commit)
    else:
        print(f"{waiting.previews.branch} is proved and waits in this checkout, so no agent runs.\n")
        agreed, agreed_proof = False, (waiting.previews.branch, waiting.previews.commit)
    code, _ = _converge(gh, repo, plan, args.apply, command, agreed=agreed, wait=True)
    if code == EXIT_OK:
        try:
            print("\n" + preview.render(preview.read(gh, setup.read(gh, repo, app_status), make_preview, root),
                                        found))
        except setup.SetupError:
            pass
    return code


def _answers(args: argparse.Namespace, gh: setup.Gh, found: setup.Found, on: bool, keys: tuple[str, ...]):
    """The owner's answers to make-preview's questions: the flags, else what the default branch's repository.json
    holds, else the repository's name and the one Fly organization named for previews."""
    from land_lib import preview_agent
    held = preview.json_object(gh.text(found.repo, f"{preview.CONTROL}/repository.json", found.default_branch)) if on else {}
    org = args.org or held.get("preview_org") or preview.preview_org(preview.fly_orgs())
    if not org:
        print("preview enable: name the Fly organization that holds previews with --org (`flyctl orgs list` shows them)")
        return EXIT_USAGE
    name = args.name or held.get("name") or found.repo.name.lower()
    region = args.region or held.get("region") or "the region closest to the app's production"
    return preview_agent.Answers(name=str(name), org=str(org), region=str(region), keys=keys)


def _agreed(question: str) -> bool:
    if not sys.stdin.isatty():
        return False
    try:
        return input(f"\n{question} [y/N] ").strip().lower() in ("y", "yes")
    except EOFError:
        return False


def _confirmed(count: int) -> bool:
    """The person at a terminal says yes to the changes listed above. An agent's shell has no terminal, so it never does."""
    if not sys.stdin.isatty():
        return False
    try:
        answer = input(f"\nApply {'this change' if count == 1 else f'these {count} changes'}? [y/N] ")
    except EOFError:
        return False
    return answer.strip().lower() in ("y", "yes")


def _join_runner(repo: model.Repo) -> str | None:
    """Add a repository set up from its own main checkout to an installed runner; why not, when it cannot."""
    from land_lib import runner
    try:
        root = workspace.out(os.getcwd(), "rev-parse", "--show-toplevel")
        if workspace.repo_of_url(workspace.out(root, "remote", "get-url", "origin")) != repo:
            return None
        return runner.add_repo(repo, root)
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
    s.add_argument("--previews", action="store_true", help="then turn previews on, as `preview enable` does")
    s.add_argument("--key", action="append", metavar="NAME", help="with --previews: as `preview enable --key`")
    s.add_argument("--org", help="with --previews: as `preview enable --org`")
    s.add_argument("--name", help="with --previews: as `preview enable --name`")
    s.add_argument("--region", help="with --previews: as `preview enable --region`")
    s.set_defaults(func=cmd_setup)

    s = sub.add_parser("preview", allow_abbrev=False, help="whether this repository has previews, and turning them on (the user's command)")
    s.add_argument("verb_preview", nargs="?", choices=("enable", "update", "keys"), metavar="enable|update|keys",
                   help="enable: turn previews on or bring them current; update: bring them current; keys: set the test "
                        "values; none: print the state")
    s.add_argument("--repo", metavar="OWNER/NAME", help="default: the checkout's origin; enable and update need the checkout")
    s.add_argument("--apply", action="store_true", help="enable, update: start without asking")
    s.add_argument("--key", action="append", metavar="NAME", help="enable, update: a key whose service gets a test-mode value in the preview")
    s.add_argument("--org", help="enable: the Fly organization that holds previews")
    s.add_argument("--name", help="enable: the prefix of every preview app's name")
    s.add_argument("--region", help="enable: the Fly region previews run in")
    s.set_defaults(func=cmd_preview)

    s = sub.add_parser("runner", allow_abbrev=False, help="the local runner that takes the land relay's inbox (the owner's to install)")
    s.add_argument("verb", choices=("install", "run", "drain", "status", "stop", "uninstall"))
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
    try:
        with runner.only_runner():
            if args.verb == "drain":
                events = runner.print_event if args.events else (lambda event: None)
                worker = runner.Runner(config, runner.Inbox(config.relay), log=lambda line: print(line, file=sys.stderr), event=events)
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
