"""What a tool call would do to git history or to GitHub, read from its command line. No network, and git only when a
commit-like command needs its branch.

The parser is guard's (`siblings.shell()`): the argv of every simple command, through `bash -c`, `eval`, `env`,
`timeout`, and command substitutions. This module adds what guard's leaves out: wrappers that run another command
(`nice`, `xargs`, `find -exec`, an absolute `env`), git and gh global options (`git -C dir -c k=v commit`, `gh -R o/r
pr create`), and the API routes to the same effect that an argv can show (`gh api` and `curl` on a pulls, merge, review,
ruleset, or ref endpoint with a writing method).

Read-only, sync, and no-op forms are not writes: `git pull`, `--help`, `--dry-run`, a fast-forward onto a
remote-tracking ref, and `--abort`, `--quit`, `--continue`, `--skip` of a multi-step command.

It is a mode, not a wall: an alias, a script, `python -c`, or a query in a file can still reach GitHub. The ruleset is
the wall.
"""
from __future__ import annotations

import dataclasses
import enum
import json
import os
import re
import shlex
import subprocess
from typing import Optional

from . import siblings


class WriteKind(enum.Enum):
    COMMIT = "commit"            # git commit, merge (not fast-forward only), cherry-pick, revert, am, rebase
    FAST_FORWARD = "ff"          # git merge --ff-only onto a local branch
    PUSH = "push"                # git push in any form, or an API route that writes a ref or a file
    PR_CREATE = "pr-create"      # gh pr create, or the API route
    PR_MERGE = "pr-merge"        # gh pr merge in any form (--auto and --disable-auto included), or an API route that merges
    PR_WRITE = "pr-write"        # gh pr edit, close, reopen, ready, comment, review: the CLI owns these in land mode
    APPROVE = "approve"          # gh pr review --approve, or a review the API submits with event APPROVE
    GATE = "gate"                # an API write to a ruleset or a branch protection
    GATE_LABEL = "gate-label"    # adding land:no-review or land:no-preview, or removing land:parked or do not merge, by gh or the API
    LAND_NEXT = "land-next"      # land.py next: the one command that publishes
    LAND_SETUP = "land-setup"    # land.py setup --apply: changes the repo's merge gate
    LAND_PREVIEW = "land-preview"  # land.py preview enable|update --apply, preview keys: an owner's PR that merges unreviewed, or a secret
    LAND_RUNNER = "land-runner"  # land.py runner install|run|drain|stop|uninstall: starts or stops agents nobody asked for here
    STATE = "state"              # a write into LAND_HOME, by a file tool or a shell command


GIT_VALUED = frozenset({"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env"})
GIT_ELSEWHERE = frozenset({"--git-dir", "--work-tree"})
GH_VALUED = frozenset({"-R", "--repo", "--hostname"})
GIT_COMMITS = frozenset({"commit", "merge", "cherry-pick", "revert", "am", "rebase"})
SEQUENCE_CONTROL = frozenset({"--abort", "--quit", "--continue", "--skip", "--edit-todo", "--show-current-patch"})
HELP = frozenset({"--help", "-h"})
GH_PR_WRITES = frozenset({"edit", "close", "reopen", "ready", "comment", "review"})
LAND_CLI = "land.py"
LAND_NAMES = (LAND_CLI, "land")  # the script, and the skill's bin/land that runs it
SKIT = ("skit", "skit.py")  # `skit land ...` runs bin/land
WRITING_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})
FILE_TOOLS = frozenset({"write", "edit", "multiedit", "notebookedit", "write_file", "replace", "create_file", "str_replace_editor",
                        "edit_file", "apply_patch"})
PATH_KEYS = ("file_path", "path", "notebook_path", "filePath", "target_file", "absolute_path")
WRITES_EVERY_ARGUMENT = frozenset({"mv", "rm", "rmdir", "unlink", "touch", "truncate", "mkdir", "chmod", "chown", "tee"})
WRITES_LAST_ARGUMENT = frozenset({"cp", "ln", "install", "rsync"})
EDITS_IN_PLACE = frozenset({"sed", "perl"})
INTERPRETERS = frozenset({"python", "python3", "ruby", "node", "perl", "bash", "sh", "zsh"})
LABELS_ADDED_BY_LAND_ONLY = frozenset({"land:no-review", "land:no-preview"})
LABELS_REMOVED_BY_THE_USER_ONLY = frozenset({"land:parked", "do not merge"})
LAND_GLOBAL_VALUED = frozenset({"--session"})
MENTIONS = ("git", "gh ", "gh\t", "curl", "land")
REMOTE_TRACKING = re.compile(r"^(?:refs/remotes/|origin/|upstream/)|^FETCH_HEAD$|@\{(?:u|upstream)\}$")
GIT_TIMEOUT_S = 5


@dataclasses.dataclass(frozen=True)
class Write:
    kind: WriteKind
    shown: str                      # the simple command as typed, for the denial message
    workdir: Optional[str] = None   # where it runs: `git -C`, a leading `cd`, else the event's cwd; None when only the shell knows
    push: bool = False              # LAND_NEXT only: `--push`, the push of a local-merge repo's default branch
    session: Optional[str] = None   # LAND_NEXT only: the `--session AGENT:ID` it names, if any


def subcommand(tokens: list[str], valued: frozenset[str]) -> tuple[Optional[str], list[str], Optional[str], bool]:
    """(subcommand, its arguments, the -C directory if any, whether a global option moved the repository elsewhere) of
    a git or gh argv, past the global options. A token in `valued` takes the next one (`-C dir`, `-R o/r`); `--opt=value`
    and any other option stand alone; the first token that is not an option is the subcommand."""
    rest, i, cdir, elsewhere = tokens[1:], 0, None, False
    while i < len(rest):
        token = rest[i]
        name = token.split("=", 1)[0]
        if name in GIT_ELSEWHERE:
            elsewhere = True
        if token in valued:
            if token == "-C" and i + 1 < len(rest):
                cdir = os.path.join(cdir, rest[i + 1]) if cdir else rest[i + 1]
            i += 2
            continue
        if token.startswith("-"):
            i += 1
            continue
        return token, rest[i + 1:], cdir, elsewhere
    return None, [], cdir, elsewhere


FALSE = frozenset({"false", "0", "no", "f", "off"})


@dataclasses.dataclass(frozen=True)
class Options:
    """One command's options as its parser reads them: an option in `valued` takes a value (`-o x`, `-ox`, `--out x`,
    `--out=x`); any other is a switch, `--x=false` included. Short switches bundle (`-sG`), and a valued short one takes
    the rest of its bundle as its value (`-XPOST`). `--` ends the options."""

    valued: frozenset[str] = frozenset()

    def parse(self, args: list[str]) -> "Parsed":
        values: dict[str, list[str]] = {}
        operands: list[str] = []
        i = 0
        while i < len(args):
            arg = args[i]
            if arg == "--":
                operands += args[i + 1:]
                break
            if arg.startswith("--"):
                name, eq, value = arg.partition("=")
                if name in self.valued and not eq:
                    value, i = (args[i + 1] if i + 1 < len(args) else ""), i + 1
                values.setdefault(name, []).append(value if eq or name in self.valued else "true")
            elif arg.startswith("-") and len(arg) > 1:
                for j in range(1, len(arg)):
                    name = "-" + arg[j]
                    if name in self.valued:
                        value = arg[j + 1:].removeprefix("=")
                        if not value:
                            value, i = (args[i + 1] if i + 1 < len(args) else ""), i + 1
                        values.setdefault(name, []).append(value)
                        break
                    rest = arg[j + 1:]
                    if rest.startswith("="):
                        values.setdefault(name, []).append(rest[1:])
                        break
                    values.setdefault(name, []).append("true")
            else:
                operands.append(arg)
            i += 1
        return Parsed(values, operands)


@dataclasses.dataclass(frozen=True)
class Parsed:
    values: dict[str, list[str]]
    operands: list[str]

    def get(self, *names: str) -> list[str]:
        return [value for name in names for value in self.values.get(name, [])]

    def on(self, *names: str) -> bool:
        """Whether a switch is set: present, and its last value is not false."""
        given = self.get(*names)
        return bool(given) and given[-1].strip().lower() not in FALSE


GH_API = Options(frozenset({"-X", "--method", "-f", "-F", "--field", "--raw-field", "--input", "-H", "--header", "-q", "--jq", "-t",
                            "--template", "--hostname", "--cache", "-p", "--preview"}))
CURL = Options(frozenset({"-X", "--request", "-d", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--data-ascii", "--json",
                          "-F", "--form", "--form-string", "-T", "--upload-file", "-H", "--header", "-o", "--output", "-u", "--user",
                          "-w", "--write-out", "-A", "--user-agent", "-e", "--referer", "-m", "--max-time", "--connect-timeout", "-b",
                          "--cookie", "-c", "--cookie-jar", "-x", "--proxy", "-r", "--range", "-K", "--config", "--url", "-E", "--cert",
                          "--cacert", "--retry", "--retry-delay", "-Y", "-y", "-z", "-C", "--resolve", "--connect-to", "-U", "--proxy-user"}))
CURL_DATA = ("-d", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--data-ascii", "--json", "-F", "--form", "--form-string")
GH_REVIEW = Options(frozenset({"-b", "--body", "-F", "--body-file"}))
GH_EDIT = Options(frozenset({"--add-label", "--remove-label", "-t", "--title", "-b", "--body", "-F", "--body-file", "-B", "--base",
                             "--add-reviewer", "--remove-reviewer", "--add-assignee", "--remove-assignee", "--add-project",
                             "--remove-project", "-m", "--milestone"}))
GH_LABEL = Options(frozenset({"-c", "--color", "-d", "--description", "-n", "--name", "-R", "--repo"}))
LAND_GLOBAL = Options(frozenset({"--session"}))
LAND_NEXT_OPTIONS = Options(frozenset({"--title", "--body-file", "--reply", "--shot", "--no-preview"}))


def _labels(values: list[str]) -> set[str]:
    return {label.strip().lower() for value in values for label in value.split(",")}


def _unwrap(tokens: list[str]) -> list[list[str]]:
    """The commands an argv runs once the wrappers guard's parser leaves in place are taken off: `nice`, `ionice`,
    `stdbuf`, `env` by an absolute path, `xargs`, and each `find -exec` command."""
    name = os.path.basename(tokens[0]) if tokens else ""
    if name == "env" and tokens[0] != "env":
        rest = tokens[1:]
        while rest and (rest[0].startswith("-") or re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", rest[0])):
            rest = rest[2:] if rest[0] in ("-u", "-C", "-S") else rest[1:]
        return _unwrap(rest) if rest else []
    if name in ("nice", "ionice", "stdbuf"):
        rest = tokens[1:]
        while rest and rest[0].startswith("-"):
            rest = rest[2:] if rest[0] in ("-n", "-c", "-p", "-i", "-o", "-e") and not re.fullmatch(r"-[a-z]\S+", rest[0]) else rest[1:]
        return _unwrap(rest) if rest else []
    if name == "xargs":
        rest = tokens[1:]
        while rest and rest[0].startswith("-"):
            rest = rest[2:] if rest[0] in ("-I", "-L", "-n", "-P", "-s", "-d", "-E", "-a") else rest[1:]
        return _unwrap(rest) if rest else []
    if name == "find" and any(t in ("-exec", "-execdir", "-ok", "-okdir") for t in tokens):
        found, i = [], 0
        while i < len(tokens):
            if tokens[i] in ("-exec", "-execdir", "-ok", "-okdir"):
                j = i + 1
                while j < len(tokens) and tokens[j] not in (";", "\\;", "+"):
                    j += 1
                if j > i + 1:
                    found += _unwrap(tokens[i + 1:j])
                i = j
            i += 1
        return found
    return [tokens] if tokens else []


GRAPHQL = [
    (re.compile(r"\b(?:mergePullRequest|enablePullRequestAutoMerge|mergeBranch)\b"), WriteKind.PR_MERGE),
    (re.compile(r"\b(?:addPullRequestReview|submitPullRequestReview)\b[\s\S]*\bAPPROVE\b"), WriteKind.APPROVE),
    (re.compile(r"\b(?:create|update|delete)(?:Repository)?Ruleset\b|\b(?:create|update|delete)BranchProtectionRule\b"), WriteKind.GATE),
    (re.compile(r"\b(?:addLabelsToLabelable|removeLabelsFromLabelable|clearLabelsFromLabelable|updateLabel|deleteLabel)\b"),
     WriteKind.GATE_LABEL),
    (re.compile(r"\bcreatePullRequest\b"), WriteKind.PR_CREATE),
    (re.compile(r"\b(?:createCommitOnBranch|createRef|updateRefs?|deleteRef)\b"), WriteKind.PUSH),
]
REPO = r"(?:^|/)repos/[^/\s]+/[^/\s?]+"
REST = [  # (path, methods, kind), the first match wins; reviews are decided apart, by their event
    (re.compile(REPO + r"/(?:rulesets|branches/[^\s?]+/protection)(?:[/?]|$)"), WRITING_METHODS, WriteKind.GATE),
    (re.compile(REPO + r"/pulls/?(?:\?|$)"), {"POST"}, WriteKind.PR_CREATE),
    (re.compile(REPO + r"/pulls/\d+/merge(?:[/?]|$)"), {"PUT"}, WriteKind.PR_MERGE),
    (re.compile(REPO + r"/merges(?:[/?]|$)"), {"POST"}, WriteKind.PR_MERGE),
    (re.compile(REPO + r"/(?:git/refs|contents)(?:[/?]|$)"), WRITING_METHODS, WriteKind.PUSH),
    (re.compile(REPO + r"/(?:pulls/|issues/\d+/(?:labels|comments))"), WRITING_METHODS, WriteKind.PR_WRITE),
]
REVIEWS = re.compile(REPO + r"/pulls/\d+/reviews(?:/\d+/events)?(?:[/?]|$)")
LABELS = re.compile(REPO + r"/issues/\d+/labels(?:/(?P<name>[^?]+))?/?(?:\?|$)")
REPO_LABEL = re.compile(REPO + r"/labels/(?P<name>[^?]+?)/?(?:\?|$)")
GATE_LABELS = LABELS_ADDED_BY_LAND_ONLY | LABELS_REMOVED_BY_THE_USER_ONLY


def _label_name(text: Optional[str]) -> str:
    from urllib.parse import unquote

    return unquote(text or "").strip().lower()


def _label_write(method: str, path: str, text: str) -> Optional[WriteKind]:
    """GATE_LABEL for a label write that can add the waiver or drop a gate label, PR_WRITE for another one on a pull
    request, None when the path is no label route. The hook cannot see a pull request's labels, so a write that replaces
    or clears the whole list fails safe as a gate write."""
    on_issue, on_repo = LABELS.search(path), REPO_LABEL.search(path)
    if on_repo and method in ("PATCH", "DELETE"):
        return WriteKind.GATE_LABEL if _label_name(on_repo.group("name")) in GATE_LABELS else None
    if not on_issue:
        return None
    named = _label_name(on_issue.group("name"))
    if method == "POST" and not named:
        return WriteKind.GATE_LABEL if any(label in text.lower() for label in LABELS_ADDED_BY_LAND_ONLY) else WriteKind.PR_WRITE
    if method == "DELETE" and named:
        return WriteKind.GATE_LABEL if named in LABELS_REMOVED_BY_THE_USER_ONLY else WriteKind.PR_WRITE
    return WriteKind.GATE_LABEL


def api_write(tokens: list[str]) -> Optional[WriteKind]:
    """The kind of write a `gh api` or `curl` argv makes on GitHub, else None, read with each tool's option model.

    gh api: the method from -X/--method, else POST when a field (-f, -F, --field, --raw-field, --input) is given, else GET.
    curl: from -X/--request, else GET for -G/--get, PUT for an upload, POST for data, else GET. A GraphQL query is read
    from its field text; one in a file (`-F query=@file`) cannot be read and passes."""
    name = os.path.basename(tokens[0])
    if name == "gh":
        sub, args, _, _ = subcommand(tokens, GH_VALUED)
        if sub != "api":
            return None
        found = GH_API.parse(args)
        data = found.get("-f", "-F", "--field", "--raw-field", "--input")
        method = (found.get("-X", "--method") or [""])[-1].upper() or ("POST" if data else "GET")
        path = found.operands[0] if found.operands else None
    else:
        found = CURL.parse(tokens[1:])
        data = found.get(*CURL_DATA)
        method = ((found.get("-X", "--request") or [""])[-1].upper()
                  or ("GET" if found.on("-G", "--get") else "PUT" if found.get("-T", "--upload-file") else "POST" if data else "GET"))
        path = next(iter(found.get("--url") + found.operands), None)
    if not path:
        return None
    text = " ".join(data)
    if re.search(r"(?:^|/)graphql/?$", path):
        return next((kind for pattern, kind in GRAPHQL if pattern.search(text)), None)
    if method not in WRITING_METHODS:
        return None
    if REVIEWS.search(path):
        return WriteKind.APPROVE if re.search(r"\bAPPROVE\b", text) else WriteKind.PR_WRITE
    label = _label_write(method, path, text)
    if label or REPO_LABEL.search(path):
        return label
    return next((kind for pattern, methods, kind in REST if pattern.search(path) and method in methods), None)


def _git(tokens: list[str], shown: str, workdir: Optional[str]) -> Optional[Write]:
    sub, args, cdir, elsewhere = subcommand(tokens, GIT_VALUED)
    if sub is None or HELP & set(args):
        return None
    if elsewhere:
        workdir = None
    elif cdir and workdir is not None:
        workdir = os.path.normpath(os.path.join(workdir, os.path.expanduser(cdir)))
    if sub == "push":
        return None if {"--dry-run", "-n"} & set(args) else Write(WriteKind.PUSH, shown, workdir)
    if sub not in GIT_COMMITS or SEQUENCE_CONTROL & set(args):
        return None
    if sub == "commit" and "--dry-run" in args:
        return None
    if sub == "merge" and "--ff-only" in args:
        refs = [a for a in args if not a.startswith("-")]
        if refs and all(REMOTE_TRACKING.search(r) for r in refs):
            return None
        return Write(WriteKind.FAST_FORWARD, shown, workdir)
    return Write(WriteKind.COMMIT, shown, workdir)


def _gh(tokens: list[str], shown: str, workdir: Optional[str]) -> Optional[Write]:
    sub, args, _, _ = subcommand(tokens, GH_VALUED)
    if HELP & set(args):
        return None
    if sub == "api":
        kind = api_write(tokens)
        return Write(kind, shown, workdir) if kind else None
    if sub == "label" and args[:1] in (["delete"], ["edit"]):
        named = GH_LABEL.parse(args[1:]).operands
        return Write(WriteKind.GATE_LABEL, shown, workdir) if named and named[0].strip().lower() in GATE_LABELS else None
    if sub not in ("pr", "issue") or not args:
        return None
    verb = args[0]
    if verb == "edit":
        edit = GH_EDIT.parse(args[1:])
        if (_labels(edit.get("--add-label")) & LABELS_ADDED_BY_LAND_ONLY
                or _labels(edit.get("--remove-label")) & LABELS_REMOVED_BY_THE_USER_ONLY):
            return Write(WriteKind.GATE_LABEL, shown, workdir)
    if sub == "issue":
        return None
    if verb == "create":
        return Write(WriteKind.PR_CREATE, shown, workdir)
    if verb == "merge":
        return Write(WriteKind.PR_MERGE, shown, workdir)
    if verb == "review" and GH_REVIEW.parse(args[1:]).on("-a", "--approve"):
        return Write(WriteKind.APPROVE, shown, workdir)
    if verb in GH_PR_WRITES:
        return Write(WriteKind.PR_WRITE, shown, workdir)
    return None


def land_verb(rest: list[str]) -> tuple[Optional[str], list[str], Optional[str]]:
    """(verb, its arguments, the `--session` value, "" for an empty one) of land.py's arguments, past its global options.
    land.py takes no abbreviated option, so the names its parser knows are the whole set."""
    i, session = 0, None
    while i < len(rest) and rest[i].startswith("-") and rest[i] != "--":
        name, eq, value = rest[i].partition("=")
        if name == "--session":
            session, i = (value, i + 1) if eq else ((rest[i + 1] if i + 1 < len(rest) else ""), i + 2)
        else:
            i += 1
    return (rest[i], rest[i + 1:], session) if i < len(rest) else (None, [], session)


def workdir(command: str, cwd: Optional[str]) -> Optional[str]:
    """Where a line's commands run: `cwd` moved by its leading `cd`s (guard's reading), or None when any other `cd`,
    `pushd`, or `popd` in the line moves it where only the shell knows, as in `(cd wt && git commit)`."""
    shell = siblings.shell()
    leading, at = 0, 0
    while shell.LEADING_CD_WORD.match(command, at):
        found = shell.LEADING_CD.match(command, at)
        if not found:
            return None
        leading, at = leading + 1, found.end()
    moves = sum(1 for tokens in shell.commands(command) if tokens and os.path.basename(tokens[0]) in ("cd", "pushd", "popd"))
    if moves > leading:
        return None
    return shell.workdir(command, cwd)


def writes(command: Optional[str], cwd: Optional[str]) -> list[Write]:
    """Every write a shell line would make, in order. [] for a line with none, which is almost every line."""
    if not command or not any(m in command for m in MENTIONS):
        return []
    shell = siblings.shell()
    base = workdir(command, cwd)
    found = []
    for raw in shell.commands(command):
        for tokens in _unwrap(shell.without_redirects(raw)):
            name, rest = shell.script(tokens)
            shown = shlex.join(tokens)
            write = None
            if name == "git":
                write = _git(tokens, shown, base)
            elif name == "gh":
                write = _gh(tokens, shown, base)
            elif name == "curl":
                kind = api_write(tokens)
                write = Write(kind, shown, base) if kind else None
            if name in SKIT and rest[:1] == ["land"]:
                name, rest = LAND_CLI, rest[1:]
            if name in LAND_NAMES and not HELP & set(rest):
                verb, args, session = land_verb(rest)
                if verb == "next":
                    write = Write(WriteKind.LAND_NEXT, shown, base, push=LAND_NEXT_OPTIONS.parse(args).on("--push"), session=session)
                elif verb == "setup" and "--apply" in args:
                    write = Write(WriteKind.LAND_SETUP, shown, base)
                elif verb == "preview" and ("keys" in args or {"enable", "update"} & set(args) and "--apply" in args):
                    write = Write(WriteKind.LAND_PREVIEW, shown, base)
                elif verb == "runner" and {"install", "run", "drain", "stop", "uninstall"} & set(args):
                    write = Write(WriteKind.LAND_RUNNER, shown, base)
            if write:
                found.append(write)
    return found


def command_of(tool_input) -> Optional[str]:
    """The shell line of a tool call, as guard reads it: a list-form argv (Codex) is re-quoted, and a shell's -c program
    is the line itself."""
    if not isinstance(tool_input, dict):
        return None
    for key in ("command", "cmd", "commandLine"):
        value = tool_input.get(key)
        if isinstance(value, list):
            return siblings.shell().line(value)
        if isinstance(value, str):
            return value
    return None


def cwd_of(tool_input, cwd: Optional[str]) -> Optional[str]:
    """The directory the call runs in: Codex's `workdir` when the call names one, else the event's cwd."""
    given = tool_input.get("workdir") if isinstance(tool_input, dict) else None
    if isinstance(given, str) and given:
        return os.path.normpath(os.path.join(cwd or "/", os.path.expanduser(given)))
    return cwd


def call_writes(tool: Optional[str], tool_input, cwd: Optional[str], home) -> list[Write]:
    """Every write a tool call makes: its shell line's, and a write into land's state folder `home`."""
    from . import paths

    command, where = command_of(tool_input), cwd_of(tool_input, cwd)
    found = writes(command, where)
    state = writes_state(tool, tool_input, command, str(home), paths.spellings(home), where)
    return found + [state] if state else found


def _under(path: str, home: str, cwd: Optional[str]) -> bool:
    full = os.path.realpath(os.path.join(cwd or "/", os.path.expanduser(path)))
    root = os.path.realpath(home)
    return full == root or full.startswith(root + os.sep)


def writes_state(tool: Optional[str], tool_input: dict, command: Optional[str], home: str, spellings: tuple[str, ...],
                 cwd: Optional[str] = None) -> Optional[Write]:
    """A STATE write when a file tool's path lies under `home` (LAND_HOME), or a shell command other than the land CLI
    writes a path under it, relative paths resolved where the line runs: a redirect, a command that writes its files
    (mv, rm, touch, tee, the target of cp or ln, sed -i), or interpreter code (`python -c`) that names the folder. Reading
    it (`cat`, `sed -n`, `cp` out of it) is not a write."""
    if (tool or "").lower() in FILE_TOOLS and isinstance(tool_input, dict):
        targets = [tool_input[k] for k in PATH_KEYS if isinstance(tool_input.get(k), str)]
        patch = tool_input.get("patch") or tool_input.get("input") or ""
        if isinstance(patch, str):
            targets += re.findall(r"^\*\*\* (?:Add|Update|Delete) File: (.+)$", patch, re.M)
        if any(_under(t, home, cwd) for t in targets):
            return Write(WriteKind.STATE, f"{tool} {targets[0]}")
        return None
    if not command or lone_land_cli(command):
        return None
    shell = siblings.shell()
    where = workdir(command, cwd) or cwd
    if any(_under(_expand(t), home, where) for t in redirect_targets(command)):
        return Write(WriteKind.STATE, command.strip())
    for tokens in shell.commands(command):
        if shell.script(tokens)[0] == LAND_CLI:
            continue
        name = os.path.basename(tokens[0])
        code = " ".join(tokens[1:]) if name in INTERPRETERS and {"-c", "-e"} & set(tokens[1:]) else ""
        if any(_under(_expand(t), home, where) for t in write_targets(tokens)) or any(s in _expand(code) for s in spellings):
            return Write(WriteKind.STATE, shlex.join(tokens))
    return None


def _expand(text: str) -> str:
    """A word as the shell would expand it before a command sees it: `~` and the environment's variables."""
    return os.path.expandvars(os.path.expanduser(text))


def _lex(segment: str) -> list[str]:
    lexer = shlex.shlex(segment, posix=True, punctuation_chars="<>|&;()")
    lexer.wordchars += "$:{}@%+,^!#[]=~*?"
    lexer.commenters = ""
    return list(lexer)


def redirect_targets(line: str, depth: int = 0) -> list[str]:
    """The files a line's output redirects write, read from the unquoted text, so `echo ">x"` writes nothing and
    `echo x>f` writes f; nested shell programs included. A descriptor copy (`>&2`) writes no file."""
    shell = siblings.shell()
    found = []
    for segment in shell.segments(line):
        try:
            tokens = _lex(segment)
        except ValueError:
            continue
        for i, token in enumerate(tokens[:-1]):
            if ">" in token and set(token) <= set("<>|&") and not token.endswith("&"):
                found.append(tokens[i + 1])
        nested = shell.program(shell.argv(segment))
        if nested and depth < 4:
            found += redirect_targets(nested, depth + 1)
    return found


def write_targets(tokens: list[str]) -> list[str]:
    """The files a simple command writes by its own arguments, as typed."""
    name = os.path.basename(tokens[0])
    args = tokens[1:]
    operands = [a for a in args if not a.startswith("-")]
    if name in WRITES_EVERY_ARGUMENT:
        return operands
    if name in WRITES_LAST_ARGUMENT:
        return operands[-1:]
    if name in EDITS_IN_PLACE and any(a.startswith("-i") or a == "--in-place" for a in args):
        return operands
    if name == "dd":
        return [a[3:] for a in args if a.startswith("of=")]
    return []


def lone_land_cli(command: Optional[str]) -> Optional[str]:
    """The subcommand when the line runs land's CLI and nothing else, no chain, pipe, redirect, or substitution; else
    None. The same shape as autorun's `is_own_cli`."""
    try:
        tokens = list(shlex.shlex(command or "", posix=True, punctuation_chars=True))
    except ValueError:
        return None
    if any(t and set(t) <= set(";&|<>()") for t in tokens) or "$(" in (command or "") or "`" in (command or ""):
        return None
    if len(tokens) >= 3 and re.fullmatch(r"python3?", tokens[0]) and os.path.basename(tokens[1]) == LAND_CLI:
        return tokens[2]
    return None


# --- local git facts, asked only for a COMMIT or FAST_FORWARD ------------------------------------------------------------


@dataclasses.dataclass(frozen=True)
class Checkout:
    """What the rule needs to know about the worktree a commit would land in."""

    root: str
    branch: Optional[str]          # None on a detached HEAD
    default_branch: Optional[str]  # None when the repo has no `origin`, or no way to tell; then nothing is denied on its account
    mode: Optional[str]            # `.github/land.json`'s mode in this work tree: "gated", "local-merge", or None

    @property
    def on_default(self) -> bool:
        return self.branch is not None and self.branch == self.default_branch


def _git_out(workdir: str, *args: str) -> Optional[str]:
    try:
        done = subprocess.run(["git", "-C", workdir, *args], capture_output=True, text=True, timeout=GIT_TIMEOUT_S,
                              env={**os.environ, "GIT_OPTIONAL_LOCKS": "0"})
    except (OSError, subprocess.TimeoutExpired):
        return None
    return done.stdout.strip() if done.returncode == 0 else None


def work_tree_root(path: Optional[str]) -> Optional[str]:
    """The work tree holding `path`, found by the `.git` entry a clone or a linked worktree has, with no git call."""
    if not path:
        return None
    current = os.path.abspath(path)
    while True:
        if os.path.exists(os.path.join(current, ".git")):
            return current
        parent = os.path.dirname(current)
        if parent == current:
            return None
        current = parent


def tree_mode(root: Optional[str]) -> Optional[str]:
    """`.github/land.json`'s mode in the work tree at `root`, a file read; None without a readable one."""
    if not root:
        return None
    try:
        with open(os.path.join(root, ".github", "land.json"), encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    found = data.get("mode") if isinstance(data, dict) else None
    return found if found in ("gated", "local-merge") else None


def checkout(workdir: Optional[str]) -> Optional[Checkout]:
    """The Checkout at `workdir`, or None outside a git work tree. At most three `git -C` calls, 5 seconds each: the
    branch (`symbolic-ref`), whether `origin` exists, and `origin/HEAD` with main and master in one `for-each-ref`. A
    repository with no `origin` has no default branch (salvo's clean rooms, eval-skill's experiment repos, local-only
    projects). It answers for the worktree the command runs in, so a playbook's commit on its worktree branch passes
    while the main checkout sits on main."""
    if not workdir or not os.path.isdir(workdir):
        return None
    root = work_tree_root(workdir)
    if root is None:
        return None
    head = _git_out(workdir, "symbolic-ref", "-q", "HEAD")
    branch = head[len("refs/heads/"):] if head and head.startswith("refs/heads/") else None
    default = None
    if branch is not None and _git_out(workdir, "remote", "get-url", "origin") is not None:
        listed = _git_out(workdir, "for-each-ref", "--format=%(refname)%09%(symref)", "refs/remotes/origin/HEAD", "refs/heads/main",
                          "refs/heads/master") or ""
        refs = dict(line.partition("\t")[::2] for line in listed.splitlines())
        target = refs.get("refs/remotes/origin/HEAD", "")
        if target.startswith("refs/remotes/origin/"):
            default = target[len("refs/remotes/origin/"):]
        else:
            default = next((name for name in ("main", "master") if f"refs/heads/{name}" in refs), None)
    return Checkout(root, branch, default, tree_mode(root))
