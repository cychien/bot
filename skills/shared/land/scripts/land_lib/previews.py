"""Preview in land, on Sprite previews: what a pull request's head is owed, and paying it.

    snapshot -> owed (pure) -> model.Preview -> fulfil -> runtime.up -> comment (the link) -> runtime.shoot
                                                       -> store_images -> comment (the images) -> report_boot

Land decides and publishes; the preview runtime (`preview_runtime`) boots and photographs. The debt is read from the
pull request alone: its description's request, the owner's waiver labels, and the `preview/boot` report its head
already carries. So `next` can be killed anywhere in `fulfil` and the next `next`, on any Sprite with the repository,
finds the same debt and pays what is left.
"""
from __future__ import annotations

import hashlib
import json
import re
import urllib.parse
from typing import Callable, Optional

from . import github, model, policy, preview_request, preview_runtime, workspace

NOT_FROM_A_SPRITE = "this pull request was not published from a Sprite, so it has no preview"
NO_REQUEST = "its description holds no preview request"
DOCS_ONLY = "it changes documentation only"
WAIVED = "the owner reviews it without a preview"
STALE_SETUP = ("If this pull request did not cause the failure, the preview's setup has fallen behind the app: run "
               "`/make-preview` to bring `.preview/app.json` up to date.")
MARKDOWN = re.compile(r"([\\`*_{}\[\]()<>#+!|~])")


def _escape(text: str) -> str:
    return MARKDOWN.sub(r"\\\1", text.replace("\n", " "))


def _url(text: str) -> str:
    return urllib.parse.quote(text, safe=":/?#&=%~+,;@!$'*").replace("&", "&amp;")


def request_key(body: str, labels: frozenset[str]) -> str:
    """What a boot report answered: sha256 over the description's request block lines and the waiver labels present,
    16 hex characters. The head is not in it: a check run already sits on one commit."""
    blocks = [line.strip() for line in (body or "").split("\n") if line.strip().startswith(preview_request.MARKER.strip())]
    asked = {"request": blocks, "waived": sorted(labels & frozenset(model.OWNER_NO_PREVIEW))}
    return hashlib.sha256(json.dumps(asked, sort_keys=True).encode()).hexdigest()[:16]


def owed(snap: model.Snapshot, config: model.RepoConfig) -> Optional[model.Preview]:
    """The preview work the head still needs, or None. Pure.

    config.previews is not "sprite", or the pull request is not open -> None
    key = request_key(snap.body, snap.labels)
    the head's preview/boot Check carries policy.boot_id(<any outcome>, key)
                                              -> None: answered, green or red (a red one is the agent's fix round)
    a waiver label (OWNER_NO_PREVIEW)         -> skip ("waived", WAIVED)
    the request block does not decode         -> None: `next` asks for a readable request before anything else
    no request block                          -> skip ("docs", DOCS_ONLY) when policy.docs_only(snap.files),
                                                 else skip ("not-requested", NO_REQUEST)
    a no-preview request                      -> skip ("not-requested", its reason)
    shots                                     -> request
    Whether this machine can boot is not asked here: `fulfil` finds out, and reports "no-sprite" when it cannot.
    """
    if config.previews != "sprite" or snap.state is not model.PRState.OPEN:
        return None
    key = request_key(snap.body, snap.labels)
    boot = next((c for c in snap.checks if c.name == policy.PREVIEW_CHECK), None)
    answered = policy.parse_boot_id(boot.external_id) if boot is not None else None
    if answered is not None and answered[1] == key:
        return None
    if snap.labels & frozenset(model.OWNER_NO_PREVIEW):
        return model.Preview(snap.head, key, skip=("waived", WAIVED))
    try:
        request = preview_request.from_body(snap.body)
    except ValueError:
        return None
    if request is None:
        return model.Preview(snap.head, key, skip=("docs", DOCS_ONLY) if policy.docs_only(snap.files) else ("not-requested", NO_REQUEST))
    if isinstance(request.evidence, preview_request.NoPreview):
        return model.Preview(snap.head, key, skip=("not-requested", request.evidence.reason))
    return model.Preview(snap.head, key, request=request)


def comment_none(reason: str) -> str:
    """The sticky comment for a head with no preview: PREVIEW_MARK, `## Preview`, "No preview: <reason>". Pure."""
    return "\n".join([github.PREVIEW_MARK, "## Preview", "", f"No preview: {_escape(reason)}"]) + "\n"


def comment_failed(head: str, failed: preview_runtime.Failed) -> str:
    """The sticky comment for a preview that failed: the head, the stage, and the summary; no log line. Pure."""
    where = f" ({failed.target})" if failed.target else ""
    return "\n".join([github.PREVIEW_MARK, "## Preview", "",
                      f"The preview of `{head[:12]}` failed at **{failed.stage}**{where}: {_escape(failed.summary)}", "",
                      "The log stays on the Sprite. The next push boots it again.", "", STALE_SETUP]) + "\n"


def comment_ready(slug: str, head: str, link: str, booted: preview_runtime.Booted,
                  shots: Optional[preview_runtime.Photographed], assets: Optional[str]) -> str:
    """The sticky comment for a booted head. Pure. Without `shots` it is the link alone ("screenshots follow"), which
    is what the owner gets inside A10's 90 s; with them, each named shot, then every smoke page folded away, as
    `.preview/control/post.py` wrote them. The link's line carries PREVIEW_LINK_MARK for the sweep to rewrite, test
    keys still waiting are named, and browser failures are listed above the images."""
    lines = [github.PREVIEW_MARK, "## Preview", "",
             f"**[Open the preview]({_url(link)})** - built from `{head[:12]}` {github.PREVIEW_LINK_MARK}", ""]
    waiting = sorted({key for target in booted.targets for key in target.waiting})
    if waiting:
        lines += [f"Switched off until this Sprite has their test values: {', '.join(f'`{k}`' for k in waiting)}.", ""]
    if shots is None:
        return "\n".join([*lines, "Screenshots follow."]) + "\n"
    if shots.failures:
        lines += ["The preview is up, but these pages failed in the browser:", "",
                  *(f"- {_escape(failure)}" for failure in shots.failures), "", STALE_SETUP, ""]

    def image(shot: preview_runtime.Shot) -> str:
        return f"![{_escape(shot.name)}](https://github.com/{slug}/raw/{assets}/{shot.file.name})"

    if assets:
        for shot in shots.named:
            lines += [f"**{_escape(shot.name)}**", "", image(shot), ""]
        if shots.smoke:
            lines += [f"<details><summary>Every page the check opened ({len(shots.smoke)})</summary>", "",
                      *(f"{_escape(shot.name)}\n\n{image(shot)}\n" for shot in shots.smoke), "</details>"]
    return "\n".join(lines).rstrip() + "\n"


def fulfil(action: model.Preview, bot: github.Bot, local: workspace.Local, snap: model.Snapshot,
           runtime: Optional[preview_runtime.Runtime] = None) -> str:
    """Pay `action` and say what was done in one line. Every step may be repeated.

    n = snap.ref.number
    skip (outcome, reason)       -> bot.preview_comment(n, comment_none(reason)); bot.report_boot(n, head, outcome, key, None, reason)
    request:
      booted = runtime.up(local.root, n, head)
        Unavailable              -> comment_none(NOT_FROM_A_SPRITE); report "no-sprite"
        Failed                   -> comment_failed; report "failed" with "<stage>: <summary>"; the line carries failed.log
                                    for the agent, which is the fix round's evidence
      a shot names a target `booted` lacks -> as Failed("contract", ...)
      bot.preview_comment(n, comment_ready(slug, head, booted.targets[0].url, booted, None, None))     the link, now
      shots = runtime.shoot(local.root, n, head, request)       Failed -> as above
      assets = bot.store_images(n, head, {file name: bytes}) when it photographed anything
      bot.preview_comment(n, comment_ready(slug, head, shots.landing_url, booted, shots, assets))
      shots.failures             -> report "failed" with "browser: <count> page(s) failed"
      else                       -> report "ready" with url = shots.landing_url
    github.StaleHead from any report -> "the head moved while its preview booted; the new head gets its own"

    The report comes last, so `preview/boot` turns green only once the comment and the images are there, and a crash
    before it leaves the debt standing.
    """
    n, head, key = snap.ref.number, action.head, action.key
    slug = local.repo.slug if local.repo else ""

    def report(outcome: model.BootOutcome, url: Optional[str], summary: str) -> None:
        bot.report_boot(n, head, outcome, key, url, summary)

    def failed(result: preview_runtime.Failed) -> str:
        bot.preview_comment(n, comment_failed(head, result))
        report("failed", None, f"{result.stage}: {result.summary}")
        return "\n".join([f"the preview of {head[:12]} failed at {result.stage}: {result.summary}", *result.log])

    try:
        if action.skip is not None:
            outcome, reason = action.skip
            bot.preview_comment(n, comment_none(reason))
            report(outcome, None, reason)
            return f"reported {policy.PREVIEW_CHECK} on {head[:12]}: no preview ({reason})"
        runtime = runtime or preview_runtime.Runtime()
        booted = runtime.up(local.root, n, head)
        if isinstance(booted, preview_runtime.Unavailable):
            bot.preview_comment(n, comment_none(NOT_FROM_A_SPRITE))
            report("no-sprite", None, booted.why)
            return f"reported {policy.PREVIEW_CHECK} on {head[:12]}: no preview here ({booted.why})"
        if isinstance(booted, preview_runtime.Failed):
            return failed(booted)
        names = {t.name for t in booted.targets}
        unknown = sorted({s.target for s in preview_request.shots_of(action.request) if s.target and s.target not in names})
        if unknown:
            return failed(preview_runtime.Failed("contract", None, f"a shot names {', '.join(unknown)}, which "
                                                 f"{policy.PREVIEW_APP_PATH} does not declare"))
        bot.preview_comment(n, comment_ready(slug, head, booted.targets[0].url, booted, None, None))
        shots = runtime.shoot(local.root, n, head, action.request)
        if isinstance(shots, preview_runtime.Unavailable):
            shots = preview_runtime.Failed("browser", None, shots.why)
        if isinstance(shots, preview_runtime.Failed):
            return failed(shots)
        files = {shot.file.name: shot.file.read_bytes() for shot in (*shots.named, *shots.smoke)}
        assets = bot.store_images(n, head, files) if files else None
        bot.preview_comment(n, comment_ready(slug, head, shots.landing_url, booted, shots, assets))
        if shots.failures:
            report("failed", shots.landing_url, f"browser: {len(shots.failures)} page(s) failed")
            return "\n".join([f"the preview of {head[:12]} is up, but {len(shots.failures)} page(s) failed in the browser",
                              *shots.failures])
        report("ready", shots.landing_url, "booted and photographed")
        return f"booted {head[:12]} at {shots.landing_url} and photographed it ({len(files)} image(s))"
    except github.StaleHead:
        return "the head moved while its preview booted; the new head gets its own"


def sweep(repos: dict[str, str], make_bot: Callable[[model.Repo], github.Bot] = github.Bot,
          runtime: Optional[preview_runtime.Runtime] = None, say: Callable[[str], None] = print) -> int:
    """Closed pull requests lose their previews; how many were taken down. `repos` is runner.json's: slug -> checkout.

    for each repository, alone, so one that fails does not keep the others' previews up:
      keep = bot.open_pulls()                                     (one GitHub call; a failure skips this repository)
      gone = runtime.sweep(checkout, keep)                        Unavailable -> return 0: no Sprite, nothing to sweep
      for each pull request in gone: bot.close_preview_comment(number)
    The runtime's sweep is the only thing that removes a preview, run at the end of each land drain and at the box's start.
    """
    runtime = runtime or preview_runtime.Runtime()
    total = 0
    for slug, checkout in sorted(repos.items()):
        repo = model.Repo(*slug.split("/", 1))
        bot = make_bot(repo)
        try:
            keep = bot.open_pulls()
        except github.GitHubError as e:
            say(f"{slug}: could not list its open pull requests ({e}); its previews stay until the next sweep")
            continue
        gone = runtime.sweep(checkout, keep)
        if isinstance(gone, preview_runtime.Unavailable):
            return total
        for number in gone:
            try:
                bot.close_preview_comment(number)
            except github.GitHubError as e:
                say(f"{slug}#{number}: its preview is down, but its comment still links it ({e})")
        if gone:
            say(f"{slug}: took down the previews of {', '.join(f'#{n}' for n in gone)}")
        total += len(gone)
    return total
