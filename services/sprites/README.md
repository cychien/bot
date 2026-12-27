# Project Sprites

One Sprite per bot, in the Sprites 2 organization named in `sprites.json`
(`bot-979`). Each holds the project's repositories and runs its Claude Code sessions through `services/box`. It
suspends after 5 idle minutes with its processes kept, and chat's Desk wakes it through its private `http` URL.

`project.py` creates, reaches, and destroys them from the laptop, with Python's standard library and plain `ssh` and
`scp` to `sprites.dev` with the laptop's approved key (`sprites2.py` is the one client of the control plane and of guest
SSH). The project `blog` lives on the Sprite `project-blog`.

```
python3 services/sprites/project.py new blog --repo <url> [--repo <url> ...] \
    [--bot-token-file <file>] [--ref main]
python3 services/sprites/project.py exists blog
python3 services/sprites/project.py list
python3 services/sprites/project.py ssh blog [--port 5173[:5173]]
python3 services/sprites/project.py destroy blog [--yes]
```

`--org` names another organization; `--dry-run` before the command prints every command it would run and runs none.
`exists` exits 0 when the project's Sprite is there and 3 when it is not; `skit land setup` asks it before it makes a
gated repository's Sprite with `new`.

## What `new` does

In order, each step safe to run again:

1. Creates the Sprite unless it exists, suspending after 5 idle minutes (`auto_idle: suspend`, `idle_timeout_ms:
   300000`), and sets that policy on an existing one whose policy differs. It refuses a Sprite with any public URL.
2. Uploads `remote.py` with `scp`; each step on the Sprite below is one guest SSH command running it.
3. Writes `BOT_TOKEN` into `~/.agents/secrets/` (mode 600): from `--bot-token-file`, else the Sprite keeps the one it
   holds, else the gateway issues one to this machine (`POST /v1/sprites/token` under the laptop's own gateway token,
   never for a name that has one), named `project-<name>`. It goes over the command's stdin: never an argument, a log
   line, a template, or another file. It is the Sprite's only secret: Claude Code reaches its model through the
   gateway's model proxy (`modelAuth: gateway` in the box's config), which swaps the bot token's placeholder for the
   account's sealed sign-in. A rerun removes the retired `SPRITE_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN`. The Sprite holds no
   Sprites token: its previews go public through the gateway, which sets them on the Sprite its bot token names.
4. Moves the image's preinstalled Claude Code configuration (its skills and `bypassPermissions`) to `~/.claude.image`,
   once, and writes ours: `bypassPermissions`, as the image itself sets it (every session here runs headless, with
   nobody to answer a permission prompt; skit's hooks still hold every rule), and the `tools` MCP server with
   `Authorization: Bearer ${BOT_TOKEN}`.
5. Installs this repository's skills and hook-runtime with `install.py all --agent claude --ref <ref>`, then runs
   `skit update`, so a rerun brings them to the ref's newest commit. A rerun with another ref moves the checkout to it.
6. Writes `~/.agents/env.sh` for PATH and a default gateway URL. Only the service wrapper loads the machine identity.
   Shells started by Box keep their loopback URL and local credentials across profile reloads.
7. Clones the repositories into the home folder; the first is where sessions run. A URL with credentials in it is
   refused before anything runs: it would be printed and stored as the clone's origin.
8. Writes the land runner's `~/.agents/land/runner.json` (`land.py runner install`) for each GitHub repository whose
   default branch ran `land setup`, with the land relay's URL, or removes it when none did. The box names those
   repositories to the Desk, which sends it their land work.
9. Writes the box's `~/.agents/box/config.json` and registers it as the Sprite's `http` service on port 8080, whose
   private URL `https://http--<sprite>--default--<org>.sprites.app` is the Desk's doorbell. A changed configuration,
   secret, or runner.json restarts it. A managed box runs from its own snapshot, independent of skills updates.
   While a turn runs (the Desk's, or one Claude Code starts when a
   background task ends), a land drain runs, or a background subagent or shell that is not a sentinel made progress in
   the last `hold.stuckS` (30 minutes), the box holds the Sprite's keep-awake lease, since only inbound traffic keeps a
   Sprite awake.
10. Prepares previews (`skit preview`): the system user `preview` and `/srv/preview` owned by it.
11. Checks the result: `bypassPermissions` as the mode, skit's hooks and only our skills, the MCP server, the box as the only
    private service beside previews the jail starts, and the guest API answering.

Then it writes the SSH entry below.

## Runtime updates

The [runtime release guide](../../spec/runtime-updates.md) covers signing keys, CI, manual releases and rollback.
Build the bot template once with the launcher, then point `BOT_TEMPLATE` at its checkpoint. Future box and
harness releases reach existing managed machines through the gateway. No template rebuild is needed per release.

The Codex model list depends on both the CLI version and the bot's sign-in. Template builds install
`CODEX_VERSION` from [template.py](template.py) with the runtime installer. New bots use that binary until
a runtime release specifies a Codex version. To update existing managed bots, publish a Codex release.
To update the initial version for new bots, change the pin and rebuild the template.

For legacy machines, run `python3 services/sprites/bootstrap.py bot-garden project-blog` from the approved
commit, substituting the actual machine names. It stages the launcher on running machines and backs up the
old wrapper. It leaves live processes alone. Deferred machines need the same step when awake. A staged
machine joins on its next service start. Check the last report under `/admin#runtime`.

## Reaching a project

`ssh blog` writes `~/.ssh/projects/blog.conf`, included from `~/.ssh/config`, for the host `project-blog` (guest SSH:
`User project-blog--default--<org>`, `HostName sprites.dev`), then connects. `ssh project-blog` is the shell from then on,
and Claude Desktop's SSH session connects to the same host. `--port` instead forwards a local port to the Sprite's
`127.0.0.1` until interrupted. `destroy` asks for the name to be typed back, deletes the Sprite, and removes the SSH
entry.

## Tests

`tests/test_sprites.py` runs each subcommand against a fake control plane, and `new` end to end against a Sprite
simulated on this machine, where the uploaded `remote.py` really runs with a fake `sprite-env`.

## The bot template

Bots made in the chat client each get a Sprite `bot-<id>`, forked from the checkpoint of `bot-template`:

```
python3 services/sprites/template.py build [--ref main] [--dry-run]
```

Production (`bot-template`) and `--dev` (`bot-template-dev`) share limits of 8 vCPUs, 16 GB RAM and 100 GB disk.
A build checks the settings before checkpointing. New bots inherit the source Sprite's current limits when forked,
even from an older checkpoint. 16 GB is the most a Sprite can have and still suspend, and only a ceiling: Fly bills the
memory in use, and [compute hours](../gateway/README.md#what-machines-cost) follow it.

A bot forked earlier keeps its limits. While it sleeps with nothing left running, raise it with
`ssh <org>@sprites.dev 'sprite update <bot> --max-ram-gb 16'`. That drops what it kept in memory, and its next start
boots from its files with the new limit. The box and other Sprite services come back by themselves, other programs do
not.

The gateway's MachinePool normally suspends idle bots after 10 seconds. Its 10-second window after user interaction
overlaps the idle timer. Fly suspends a bot 30 seconds after its last request, unless the pool holds it awake. That ends
the visits to its public previews, which the pool cannot see end. A bot forked from an older template may keep 5
minutes. Change it with `ssh <org>@sprites.dev 'sprite update <bot> --idle-timeout-ms 30000'`, which wakes nothing.

`build` runs the steps of `new` that every bot shares, with no secret and no repository: our Claude Code
configuration, skit's checkout of this repository with nothing selected, the shell environment, the programs of the
bot's screen (the box's own [installer](../box/src/desktop/install.sh): Chrome, a display, and Chinese, Japanese, Korean
and emoji fonts), a kept copy of `remote.py` at `~/.agents/sprites/remote.py`, and the box registered as the `http`
service in `~/work`, then stopped. A bot forked from an older template installs those programs the first time its screen
is opened, and every bot brings them up to date once a week when it uses them.
A new bot is plain: no skill, hook, or global instruction until its owner installs an ability, whose skills the box
selects in skit, and whose setup it runs from the checkout (Coding's prepares previews with `remote.py preview` and puts
`gh` through the gateway; removing it runs `remote.py preview --remove`). A bot's box pulls the checkout at most once a
day when it starts. It checks the result (no hooks, since nothing is selected), checkpoints the Sprite as the next `t<N>`,
and prints it: set the gateway's `BOT_TEMPLATE` var to it and deploy the gateway. Anything every bot should have goes
into the template; the next build carries it, and bots already forked keep theirs.

The gateway makes a bot (`services/gateway/src/bots.ts`) over the Sprites HTTP API with the organization's token: it
issues the bot's token, forks the template, then runs `remote.py bot` with `BOT_TOKEN`, which keeps the token, names
the bot in the box's config, and starts the box. What the bot is for is its profile, which reaches the machine with its
settings on the box's first sync. Deleting a bot revokes its token and deletes its Sprite. While `BOT_TEMPLATE` names a checkpoint built before the model proxy, whose kept `remote.py bot`
still requires `CLAUDE_CODE_OAUTH_TOKEN`, the gateway passes its own copy of that secret; the new `remote.py bot`
ignores it.

## Managed machine sessions

Roll out the new Gateway, Tools, Telemetry and Chat Workers before releasing Box. The new Box needs OpenSSL with `req -addext`. Run `npm run test:native` from `services/box` with the pinned CLIs. Check the scoped machine auth, live search flag, Apps routing, WebSocket and SSE before changing the template.

1. Build a fresh checkpoint with the managed launcher, `runtime/session.ts`, the current Box and current `remote.py`. Verify its shell profile loads no bearer. Keep the locator signing key in `TOKEN_KEYS` while any deployed locator still uses that key.
2. Set the Gateway's `BOT_TEMPLATE` to this checkpoint and `MACHINE_SESSIONS` to `1` together. Start a test bot. The file named `BOT_TOKEN` should contain only a `bkl1.` locator. Check the prefix without printing the value. Never install a locator on an old launcher.
3. Test a cold start, sleep and wake, a conversation longer than 15 minutes, a public search, a private repository and a revoked grant. A short-lived session is delivered only through the registered active machine's private doorbell. The machine's own request gets an empty response. Repeated renewal failures should be investigated at the launcher and MachinePool.
4. Clearing the flag rolls back issuance for future bots. Keep the session endpoint, launcher and signing keys available for bots with locators. Existing `sg_` and `bk1.` machines retain their original credentials. Updating Box alone cannot rotate them or replace the launcher. Reprovision deliberately after preserving bot data and retiring the old machine identity.

## Moving a running Sprite onto the gateway

`python3 -I ~/.agents/sprites/remote.py gateway` on the Sprite (after uploading the new `remote.py`) takes a Sprite
provisioned before the model proxy off the Claude token, in the order that never strands its box: it updates skit
until the box can run on the gateway (it refuses and changes nothing when it cannot), then writes `modelAuth: gateway`
into the box's config, rewrites `env.sh` without the token, deletes its file, and restarts the box. `check` reports
any retired secret still on a Sprite. Revoke the old setup token at claude.ai once no Sprite holds it.
