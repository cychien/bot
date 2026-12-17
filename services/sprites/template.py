#!/usr/bin/env python3
"""template: build `bot-template`, the Sprite every bot of the owner's chat client forks from, and checkpoint it.

usage: template.py [--org ORG] [--dry-run] build [--ref REF] [--workers DOMAIN]

The template holds what every bot shares and no secret: our Claude Code settings and the tools MCP server, skit's
checkout of this repository with nothing selected, the shell environment, and the box registered as its `http` service
but stopped, with ~/work as its folder. A new bot is plain: skills, hooks, land, and previews come with the abilities its
owner installs (the Coding ability selects them in skit and prepares previews).
The gateway forks a new bot from the checkpoint this prints (`BOT_TEMPLATE`), writes the bot's secrets, and
runs the kept `remote.py bot` there, which names the bot in the box's config and starts it. Anything every bot should
have goes into the template; the next build carries it. Building again replaces nothing a bot already forked.
"""
import argparse
import re
import sys

import project
import remote
import sprites2

SPRITE = "bot-template"
# The Sprite is built on again and again, and `skit install` only ever adds to what is selected.
SKIT_UNINSTALL = '[ ! -f "$HOME/.agents/skit/state.json" ] || exec python3 "$HOME/.agents/skit/source/skit/skit.py" uninstall'
CHECKPOINT = re.compile(r"t([0-9]+)")


class Template:
    def __init__(self, runner, org, home=None, say=print):
        self.projects = project.Projects(runner, org, home=home, issue=lambda sprite: "", say=say)
        self.sprites, self.org, self.say, self.dry = self.projects.sprites, org, say, runner.dry

    def build(self, ref="main", workers=project.WORKERS):
        urls = project.endpoints(workers)
        step = self.projects.remote
        self.say(f"{SPRITE}: the Sprite")
        self.projects.ensure_sprite(SPRITE)
        self.sprites.upload("uploading the provisioning steps", SPRITE, project.HERE / "remote.py", project.REMOTE)
        step("keeping the provisioning steps", SPRITE, "keep")
        self.say(f"{SPRITE}: Claude Code configuration and skit, with nothing selected")
        step("replacing the image's Claude Code configuration", SPRITE, "claude", "--tools", urls["tools"])
        self.sprites.guest("removing what an earlier build selected", SPRITE, ["sh", "-c", SKIT_UNINSTALL])
        self.sprites.upload("uploading the installer", SPRITE, project.ROOT / "install.py", project.INSTALLER)
        self.sprites.guest("installing skit", SPRITE, ["python3", "-I", project.INSTALLER, "--agent", "claude", "--no-instructions", "--ref", ref])
        self.sprites.guest("updating the checkout", SPRITE, ["sh", "-c", project.SKIT_UPDATE])
        step("writing the shell environment", SPRITE, "env", "--gateway", urls["gateway"], "--telemetry", urls["telemetry"])
        self.say(f"{SPRITE}: the box, stopped until a bot is forked")
        step("installing the box", SPRITE, "box", "--sprite", SPRITE, "--url", sprites2.service_url(SPRITE, "http", self.org),
               "--project", "template", "--dir-name", "work", "--desk", urls["desk"], "--tools", urls["tools"],
               "--telemetry", urls["telemetry"], "--gateway", urls["gateway"], "--doorbell-port",
               str(project.DOORBELL_PORT), "--daily-skills-update")
        step("stopping the box", SPRITE, "park")
        step("checking the Sprite", SPRITE, "check", "--user", project.SPRITE_USER, "--parked", "--plain")
        checkpoint = self.next_checkpoint()
        self.sprites.control("checkpointing the template", "checkpoint", SPRITE, checkpoint)
        if not self.dry:
            self.say(f"{SPRITE}: checkpoint {checkpoint}. Set the gateway's BOT_TEMPLATE var to {checkpoint} and deploy "
                     "the gateway; new bots fork from it.")
        return checkpoint

    def next_checkpoint(self):
        found = self.sprites.control("listing the template's checkpoints", "checkpoint", "list", SPRITE)
        listed = (found[-1].get("checkpoints") or []) if found else []
        numbers = [int(m.group(1)) for c in listed if (m := CHECKPOINT.fullmatch(str(c.get("local_id") or c.get("id", "")).rsplit(":", 1)[-1]))]
        return f"t{max(numbers, default=0) + 1}"


def parser():
    p = argparse.ArgumentParser(prog="template.py", description=__doc__.split("\n\n")[0])
    p.add_argument("--org", default=None, help="the Sprites organization (default: sprites.json)")
    p.add_argument("--dry-run", action="store_true", help="print every command and run none")
    steps = p.add_subparsers(dest="command", required=True)
    build = steps.add_parser("build", help="build the template and checkpoint it")
    build.add_argument("--ref", default="main", help="the skills ref the template installs")
    build.add_argument("--workers", default=project.WORKERS, help="the workers.dev domain of tools and telemetry")
    return p


def main(argv=None, runner=None, home=None, say=None):
    a = parser().parse_args(argv)
    say = say or (lambda line: print(line, flush=True))
    runner = runner or (project.DryRun(say) if a.dry_run else project.Shell())
    try:
        Template(runner, a.org or sprites2.default_org(), home=home, say=say).build(a.ref, a.workers)
    except (project.Failed, remote.Failed, sprites2.Failed) as e:
        print(f"template build: {e}", file=sys.stderr)
        return 1
    except (EOFError, KeyboardInterrupt):
        print("template build: stopped", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
