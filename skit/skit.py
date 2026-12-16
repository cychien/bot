#!/usr/bin/env python3
"""skit: install, update, and check skills for Claude Code, Codex, Cursor, and Gemini CLI, and run what they ship.

usage:
  skit install [TARGET ...] [--agent NAME ...] [--source URL|PATH] [--ref REF] [--link] [--no-hooks | --hooks]
                [--no-instructions | --instructions] [--force]
  skit update [--force]
  skit remove TARGET ...
  skit list [--available]
  skit doctor
  skit uninstall [--force]
  skit COMMAND [ARG ...]   a command a skill ships in its bin/ folder, such as `skit land setup`

A TARGET is a bundle (a category folder such as `seo`), a skill name, or `all`. The `shared` bundle comes with any selection; with nothing selected, as on a new bot, nothing is placed and `skit update` only keeps the source current.
"""
import argparse
import os
import pathlib
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from skit_lib import agents, doctor, gitcreds, hooks, place, run, source, state  # noqa: E402
from skit_lib.catalog import ALWAYS, Catalog  # noqa: E402


def show(report):
    for line in report.lines():
        print(line)
    sys.stdout.flush()


def finish(report):
    if not report.ok:
        sys.exit(1)


def place_selection(data, catalog, force=False):
    """Place what the selections name. A machine that selects nothing, such as a new bot, holds no skill, hook, git
    helper, or global instructions, so what leaves is unregistered first, while its runtime is still there to do it."""
    wanted = catalog.resolve(data["selections"])
    if hooks.RUNTIME in data["skills"] and hooks.RUNTIME not in wanted and data["agents"] and hooks.runtime():
        hooks.uninstall(data["agents"])
    if "land" in data["skills"] and "land" not in wanted:
        gitcreds.remove()
    return place.apply(data, catalog, wanted, force)


def register_git_credentials(data):
    note = gitcreds.ensure(data)
    if note:
        print(note)


def register_hooks(data, quiet):
    """Register the hook runtime when it is installed: always on install, and on update only when a check fails."""
    if not data["hooks"] or hooks.RUNTIME not in data["skills"]:
        return
    if not data["agents"]:
        print("hooks: no agent found on this machine; rerun with --agent <name> once one is installed")
        return
    if quiet and not hooks.problems(data["agents"]):
        return
    if not hooks.install(data["agents"]):
        sys.exit("skit: registering the hooks failed; the output above says why. `skit doctor` checks them again.")


def chosen_source(data, args):
    if args.source:
        return source.from_argument(args.source, args.ref, args.link)
    if not data["source"]:
        return source.from_argument(None, args.ref, args.link)
    current = dict(data["source"])
    if args.ref:
        if current["kind"] != "git":
            sys.exit("skit: --ref applies to a git source; this install reads a local folder.")
        current["ref"] = args.ref
    if args.link:
        if current["kind"] != "path":
            sys.exit("skit: --link needs --source <local folder>; a git source is always copied.")
        current["link"] = True
    return current


def targets_catalog(data, src, targets):
    """The catalog of `src`, which must name every target. A failed check moves the checkout back to the commit the
    state names, so the state and what a later install reads still agree."""
    previous = data["source"]
    moved = src["kind"] == "git" and previous and previous.get("ref") != src["ref"]
    if moved:
        source.pull(src)
    else:
        source.ensure(src)
    catalog = Catalog(source.root(src))
    try:
        catalog.check_targets(targets)
    except SystemExit:
        if moved and previous["kind"] == "git" and previous["location"] == src["location"] and data["commit"]:
            source.restore(data["commit"])
        raise
    return catalog


def cmd_install(args):
    data = state.load()
    src = chosen_source(data, args)
    previous = data["source"]
    if previous and source.describe(src) != source.describe(previous):
        print(f"source: {source.describe(previous)} -> {source.describe(src)}")
    catalog = targets_catalog(data, src, args.targets)
    dropped = [a for a in data["agents"] if args.agent and a not in args.agent]
    if dropped:
        place.unlink_agents(dropped, data["skills"])
        if hooks.RUNTIME in data["skills"] and hooks.runtime():
            hooks.uninstall(dropped)
    data["source"], data["commit"] = src, source.commit(src)
    data["selections"] = sorted(set(data["selections"]) | set(args.targets))
    data["agents"] = sorted(set(args.agent)) if args.agent else (data["agents"] or agents.detected())
    if args.hooks is not None:
        data["hooks"] = args.hooks
    if args.instructions is not None:
        data["instructions_on"] = args.instructions
    report = place_selection(data, catalog, args.force)
    state.save(data)
    print(f"skills in {agents.store()} for {', '.join(data['agents']) or 'no agent yet'}")
    show(report)
    register_hooks(data, quiet=False)
    register_git_credentials(data)
    finish(report)


def cmd_update(args):
    data = require_installed()
    resumed = os.environ.pop(UPDATED_FROM, None)
    if resumed is None and args.at_least and source.contains(data["source"], args.at_least):
        print(f"already at {args.at_least[:7]} or later")
        return
    before = data["commit"] if resumed is None else resumed or None
    source.pull(data["source"])
    if resumed is None and source.commit(data["source"]) != data["commit"] and runs_from(source.root(data["source"])):
        os.environ[UPDATED_FROM] = data["commit"] or ""
        os.execv(sys.executable, [sys.executable, os.path.abspath(__file__), *sys.argv[1:]])
    catalog = Catalog(source.root(data["source"]))
    data["commit"] = source.commit(data["source"])
    report = place_selection(data, catalog, args.force)
    state.save(data)
    if before and data["commit"] and before != data["commit"]:
        print(f"source: {before[:7]} -> {data['commit'][:7]}")
    gone = catalog.missing(data["selections"])
    if gone:
        print(f"the source no longer has {', '.join(gone)}; `skit remove {' '.join(gone)}` drops it from the selection")
    show(report)
    if not report.lines():
        print("everything is up to date")
    register_hooks(data, quiet=True)
    register_git_credentials(data)
    finish(report)
    if args.at_least and not source.contains(data["source"], args.at_least):
        sys.exit(f"skit: {source.describe(data['source'])} has no commit {args.at_least[:7]} yet")


UPDATED_FROM = "SKIT_UPDATED_FROM"


def runs_from(folder):
    """Whether this skit is the copy in `folder`, so a pull that moved it must re-run the new code before placing."""
    return pathlib.Path(__file__).resolve().is_relative_to(pathlib.Path(folder).resolve())


def cmd_remove(args):
    data = require_installed()
    if ALWAYS in args.targets:
        sys.exit(f"skit: the {ALWAYS} bundle comes with any selection; removing the last one removes it too.")
    catalog = Catalog(source.root(data["source"]))
    unselected = [t for t in args.targets if t not in data["selections"]]
    if unselected:
        owners = {t: catalog.skills[t].bundle for t in unselected if t in catalog.skills}
        detail = "; ".join(f"{t} comes with the {b} bundle" for t, b in owners.items())
        sys.exit(f"skit: {', '.join(unselected)} was not selected by name ({detail or 'see `skit list`'}).")
    data["selections"] = [s for s in data["selections"] if s not in args.targets]
    report = place_selection(data, catalog)
    state.save(data)
    show(report)
    finish(report)


def cmd_list(args):
    data = state.load()
    catalog = Catalog(source.root(data["source"])) if data["source"] and source.root(data["source"]).is_dir() else None
    if data["source"]:
        commit = f", commit {data['commit'][:7]}" if data["commit"] else ""
        print(f"source: {source.describe(data['source'])}{commit}")
        print(f"agents: {', '.join(data['agents']) or 'none'}; hooks {'on' if data['hooks'] else 'off'}; "
              f"global instructions {'on' if data['instructions_on'] else 'off'}")
        print(f"selected: {', '.join([ALWAYS, *data['selections']]) if data['selections'] else 'nothing'}")
    by_bundle = {}
    for name, record in data["skills"].items():
        by_bundle.setdefault(record["bundle"], []).append(name + (" (edited)" if place.modified(name, record) else ""))
    for bundle in sorted(by_bundle):
        print(f"\n{bundle}: {', '.join(sorted(by_bundle[bundle]))}")
    if not data["skills"]:
        print("nothing installed; `skit install <bundle or skill>`")
    if args.available:
        if not catalog:
            sys.exit("skit: no source yet; `skit install` fetches it.")
        print("\navailable:")
        for bundle, names in sorted(catalog.bundles.items()):
            marked = [n + ("*" if n in data["skills"] else "") for n in sorted(names)]
            print(f"  {bundle}{' (always)' if bundle == ALWAYS else ''}: {', '.join(marked)}")
        print("  (* installed)")


def cmd_doctor(args):
    problems, notes = doctor.run(state.load())
    for what, fix in notes:
        print(f"note: {what}\n   {fix}")
    if not problems:
        print("skit: everything is installed as recorded.")
        return
    print(f"skit: {len(problems)} problem{'s' if len(problems) > 1 else ''}:")
    for what, fix in problems:
        print(f"- {what}\n   fix: {fix}")
    sys.exit(1)


def cmd_uninstall(args):
    data = require_installed()
    if hooks.RUNTIME in data["skills"] and hooks.runtime() and data["agents"]:
        hooks.uninstall(data["agents"])
    report = place.apply(data, Catalog(source.root(data["source"])), set(), args.force)
    place.remove_instructions(data)
    gitcreds.remove()
    show(report)
    if data["skills"]:
        state.save(data)
        finish(report)
    state.path().unlink(missing_ok=True)
    if data["source"]["kind"] == "git" and source.checkout().is_dir():
        shutil.rmtree(source.checkout())
    launcher = doctor.launcher()
    if launcher.is_file() and str(source.checkout()) in launcher.read_text():
        launcher.unlink()
    print("skit: uninstalled; backups stay in " + str(state.home() / "backups"))


def require_installed():
    data = state.load()
    if not data["source"]:
        sys.exit("skit: nothing is installed yet; `skit install <bundle or skill>`.")
    return data


VERBS = ("install", "update", "remove", "list", "doctor", "uninstall")


def main():
    if len(sys.argv) > 1 and sys.argv[1] not in VERBS and not sys.argv[1].startswith("-"):
        target = run.find(sys.argv[1])
        if target is None:
            sys.exit(f"skit: no command or skill command named {sys.argv[1]}. Skill commands: {', '.join(run.offered()) or 'none'}")
        os.execv(str(target), [str(target), *sys.argv[2:]])
    parser = argparse.ArgumentParser(prog="skit", description="Install, update, and check skills for coding agents, and run what they ship.",
                                     epilog=f"Skill commands: {', '.join(run.offered()) or 'none'} (skit <command> --help)")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("install", help="install bundles or skills, plus the shared bundle, and register hooks")
    p.add_argument("targets", nargs="*", metavar="TARGET", help="a bundle, a skill, or all; none reinstalls what is selected")
    p.add_argument("--agent", action="append", choices=sorted(agents.AGENTS), help="install for this agent only (repeatable)")
    p.add_argument("--source", help="a git URL, or a local folder holding skills/<bundle>/<name>/")
    p.add_argument("--ref", help="the branch or tag of a git source")
    p.add_argument("--link", action="store_true", help="link a local source instead of copying it, for skill development")
    p.add_argument("--no-hooks", dest="hooks", action="store_false", default=None, help="do not register agent hooks")
    p.add_argument("--hooks", dest="hooks", action="store_true", help="register agent hooks again after --no-hooks")
    p.add_argument("--no-instructions", dest="instructions", action="store_false", default=None,
                   help="do not place the global AGENTS.md (a bot's instructions come from its settings)")
    p.add_argument("--instructions", dest="instructions", action="store_true",
                   help="place the global AGENTS.md again after --no-instructions")
    p.add_argument("--force", action="store_true", help="back up and replace what skit did not install or the user edited")
    update = sub.add_parser("update", help="fetch the source and apply its changes")
    update.add_argument("--force", action="store_true")
    update.add_argument("--at-least", metavar="COMMIT", help="skip the fetch when the checkout already holds COMMIT; fail when it still does not")
    sub.add_parser("remove", help="remove bundles or skills selected by name").add_argument("targets", nargs="+", metavar="TARGET")
    sub.add_parser("list", help="show what is installed").add_argument("--available", action="store_true", help="also list every bundle")
    sub.add_parser("doctor", help="check that everything is installed as recorded")
    sub.add_parser("uninstall", help="remove every skill skit installed and its hooks").add_argument("--force", action="store_true")
    args = parser.parse_args()
    handler = {"install": cmd_install, "update": cmd_update, "remove": cmd_remove, "list": cmd_list, "doctor": cmd_doctor,
               "uninstall": cmd_uninstall}[args.cmd]
    if args.cmd in ("list", "doctor"):
        handler(args)
        return
    with state.locked():
        handler(args)


if __name__ == "__main__":
    main()
