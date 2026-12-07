# Project Sprites

One Fly.io Sprite per project and one per schedule (phase 2). Each holds the project's repositories, runs its Claude
Code sessions through `services/box`, and is woken and kept warm by chat's Desk through the Sprite's private URL.

`project.py` creates, reaches, and destroys them from the laptop, with Python's standard library and the `fly` CLI
(Sprites 1: no forking from a checkpoint until Sprites 2 is available). The project `blog` lives on the Sprite
`project-blog`.

```
python3 services/sprites/project.py --org <org> new blog --repo <url> [--repo <url> ...] \
    --bot-token-file <file> --oauth-token-file <file> [--ssh-key ~/.ssh/id_ed25519.pub] [--ref main]
python3 services/sprites/project.py list
python3 services/sprites/project.py console blog
python3 services/sprites/project.py ssh blog [--port 2201]
python3 services/sprites/project.py destroy blog [--yes]
```

`--dry-run` before the command prints every command it would run and runs none, in either phase.

## What `new` does

It refuses while `../phase.json` says phase 1. Otherwise, in order, each step safe to run again:

1. Creates the Sprite unless it exists, and keeps its URL private (`--url-auth sprite`).
2. Writes `BOT_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` from the files named into `~/.agents/secrets/` (mode 600). Each
   value goes over the exec's stdin: never an argument, a log line, a template, or another file.
3. Moves Fly's preinstalled Claude Code configuration (its skills and `bypassPermissions`) to `~/.claude.fly`, once, and
   writes ours: the default permission mode and the `tools` MCP server with `Authorization: Bearer ${BOT_TOKEN}`.
4. Installs this repository's skills and hook-runtime with `install.py all --agent claude --ref <ref>`. A rerun
   with another ref moves the skills checkout to it.
5. Writes `~/.agents/env.sh`, sourced by every shell and by the box: the secrets read from their files, the gateway URL,
   and Claude Code's OpenTelemetry into telemetry.
6. Clones the repositories into the home folder; the first is where sessions run. A URL with credentials in it is
   refused before anything runs: it would be printed and stored as the clone's origin.
7. Writes the land runner's `~/.agents/land/runner.json` (`land.py runner install`) for each GitHub repository whose
   default branch ran `land setup`, with the land relay's URL, or removes it when none did. The box names those
   repositories to the Desk, which sends it their land work. A repository set up later joins on the next `new`.
8. Runs an unprivileged sshd on port 2222 as the Sprite service `sshd`, for the given public key only.
9. Writes the box's `~/.agents/box/config.json` and registers the Sprite service `box`, its HTTP port (8080) routed from
   the Sprite's URL for the Desk's doorbell. A changed configuration, secret, runner.json, or skills commit restarts it.
10. Checks the result: no `bypassPermissions` left, skit's hooks and only our skills, the MCP server, both services.

Then it writes the SSH entry below. The steps that run on the Sprite are `remote.py`, uploaded with each exec.

## Reaching a project

`ssh blog` writes `~/.ssh/projects/blog.conf`, included from `~/.ssh/config`, whose `ProxyCommand` is
`fly sprites proxy -W :2222`, then connects. VS Code Remote-SSH lists the host `project-blog`. `--port` instead forwards
a local port to the Sprite's sshd until interrupted, for tools such as SSHFS. `destroy` asks for the name to be typed
back, destroys the Sprite, and removes the SSH entry.

## Tests

`tests/test_sprites.py` runs each subcommand against a fake `fly`, and `new` end to end against a Sprite simulated on
this machine, where the uploaded `remote.py` really runs with fake `sprite-env`, `sshd`, and `apt-get`.
