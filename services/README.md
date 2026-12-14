# Services

Everything the personal assistant deploys. Claude Code is the only orchestrator; each service here is a tool it calls
or a transport that carries words to it. The architecture and its evidence are in `docs/features/chat-bot/plan.md`.

## What each one is

- `gateway/`: the Cloudflare Worker `gateway`: third-party credentials, the operation menu and prices, the Ledger.
  It approves spending with the owner's passkey, issues bot tokens, mints GitHub tokens, and sends approval notices.
- `telemetry/`: the Worker `telemetry`: the D1 `events` table, fed by Claude Code's OTel and `gateway.call` rows.
  It answers usage queries (`TelemetryRpc.usage`) and decides nothing.
- `tools/`: the Worker `tools`: a Code Mode MCP server, one `ToolSession` Durable Object per caller.
  It authenticates bot tokens only and runs every third-party call through the gateway; it holds no secret.
- `relay/`: the Worker `land-relay`: the `land` skill's GitHub webhooks, stack rebases, and the runner's inbox.
  It tells chat which repositories have land work (`ChatRpc.landWork`), which chat acts on in phase 2 only.
- `chat/`: the Worker `chat`: the Telegram webhook, the `Desk` Durable Object (one topic per project), and the owner's chat client (the PWA in `chat/web`, its passkey sign-in through the gateway, and its WebSocket to the Desk; on only where `APP_ORIGIN` is set).
  It wakes each project's Sprite and carries turns to its box; phase 2 only.
- `box/`: the Node daemon on each project Sprite: a WebSocket to the Desk, Claude Code processes, the turn journal.
  Phase 2 only; it never runs on the laptop.
- `sprites/`: the provisioning script for project Sprites and the `project` helper (list, SSH, destroy).
  It provisions in both phases, and adds each Sprite's land runner only in phase 2.

## Deploy order

Each Worker deploys from its own folder with `npx wrangler deploy`, after `npm ci` and `npm test`. Wrangler refuses a
Worker whose service binding names a Worker that does not exist yet, so each one deploys after every Worker it binds.
`gateway` already runs, which lets telemetry and chat go before it.

1. `telemetry`: it binds the gateway, and the gateway records calls through it.
2. `chat`, in both phases (it is inert in phase 1): it binds the gateway and telemetry.
3. `gateway`: it binds telemetry and chat (`NOTICES`).
4. `relay` and `tools`, in either order: each binds the gateway's `GatewayRpc`, and the relay also binds chat's
   `ChatRpc`.

## Staging

`chat-staging` is chat built with the phase switch at 2 and its own Desk, for measuring and developing against a Desk
without touching the owner's: `npx wrangler deploy -c wrangler.staging.jsonc` from `services/chat`, with its own test
Telegram bot's secrets set the same way (`-c wrangler.staging.jsonc` on each `secret put`). A Sprite's box talks to it
when its `~/.agents/box/config.json` names `wss://chat-staging.<workers>/v1/box/connect` as `desk`.

## The phase switch

`phase.json` is the only place the phase is written: `{ "phase": 1 }` or `{ "phase": 2 }`. The gateway and chat import
it when they are built, and the provisioning script reads it, so a change takes effect on the next deploy.

| | Phase 1 (the default) | Phase 2 |
| --- | --- | --- |
| Approval notices (gateway) | a message from the owner's bot in their Telegram chat | the project's topic in Telegram, through the `NOTICES` binding; the phase 1 message and a logged `gateway.notify_misconfigured` if the binding is missing |
| Telegram webhook (chat) | answers 200 with an empty body, does nothing | takes the owner's messages |
| Box connect (chat) | a project Sprite's box dials in, for land work | a project Sprite's box dials in, for turns and land work |
| Desk alarm (chat) | rings doorbells for land work; no keep-warm, schedule, or topic | rings doorbells, keeps Sprites warm, fires schedules, opens topics |
| Land work (red CI, conflicts, review comments) | chat sends it to the box of the Sprite that holds the repository, waking it | the same, and the box's drain posts each agent's start and end in the project's topic |

Every Claude Code session runs on its project's Sprite, so land work goes there in both phases; the phase decides only
whether Telegram is on. `tools`, `telemetry`, and `relay` do not read it.

### Land work on the Sprites

Once, in this order:

1. From `services/chat`: `npx wrangler secret put SPRITES_TOKEN < ~/.agents/secrets/sprites-bot-979-chat.token` (the
   organization's token narrowed to `read` and `proxy`, for the doorbell), then deploy chat.
2. Deploy the gateway from `services/gateway`, for `/v1/sprites/token`, which issues a project Sprite's bot token.
3. Save the Claude Code token every project shares at `~/.agents/secrets/claude-code-oauth.token` (mode 600), from
   `claude setup-token`.
4. Stop the laptop's land runner, `skit land runner uninstall`: a pull request the laptop takes reports its preview as
   `no-sprite`, and that report stands for its head.
5. Run `skit land setup` in each gated repository, which makes a missing Sprite, and
   `python3 services/sprites/project.py new <name> --repo <url>` for each Sprite that exists, which adds its land runner
   and updates its skills.

### Before the flip

Each step works in phase 1, so the flip itself only switches. Keep this order: a Fly preview comes down only through
the gateway's Fly token route, which the new gateway drops, and a migration's proof photographs its preview through a
public URL, which only the new gateway can set.

1. Provision each project: `skit land setup` in a gated repository makes its Sprite, or run
   `python3 services/sprites/project.py new <name> --repo <url> ...`. The gateway issues the Sprite's bot token, named
   after it, `project-<name>`: it sets a preview's URL public only on the Sprite its caller's token names.
2. Give the land App `Checks: Read and write` in its GitHub settings, and accept the new permission on every
   installation: land reports `preview/boot` as the App.
3. In each repository still on Fly previews (`.github/workflows/land-preview.yml` on its default branch, which `next`
   and setup name), close or merge every pull request that has a Fly preview: the workflow takes its app down only
   while the gateway still mints Fly tokens.
4. From `services/gateway`, give the gateway the Sprites organization's token, which alone may set a Sprite's URLs
   public (a token limited to one Sprite cannot): `npx wrangler secret put SPRITES_TOKEN < <org token file>`. Deploy it
   from this repository's main (the `/v1/github/preview-boot` and `/v1/sprites/url-auth` routes, `SPRITES_ORG` in
   `wrangler.jsonc`, and no Fly token route), then `npx wrangler secret delete FLY_PREVIEW_TOKEN`. Deploy the relay
   from main too, so it tells chat about land work.
5. Migrate each repository still on Fly previews:
   1. Run `/make-preview` in its checkout on its project Sprite, until `skit make-preview status` prints nothing and
      its proof passes, and commit the result on a branch.
   2. Bring that branch to the laptop's checkout, `git fetch project-<name>:<repo> <branch>:<branch>` (`<repo>` is the
      clone in the Sprite's home folder), and land it from there with `--no-preview "the preview setup moves to the project's Sprite"`: it deletes a workflow, which only
      your own git may push, the Sprite holds no credential of yours, and the old workflow can no longer boot a Fly
      preview. It waits for your review; approve it and wait until it merges.
6. Run `skit land setup` in each gated repository, so its workflows carry the land App's id and refresh on its
   `preview/boot`. On a repository already gated, setup opens a pull request; wait until it merges, and run setup again
   when it says to. From here on, land a pull request that asks for shots from its project Sprite: one landed from the
   laptop reports `no-sprite`, which stands for its head.

### Flip to phase 2

1. Set `phase.json` to `{ "phase": 2 }` and commit it.
2. Set chat's secrets, from `services/chat`: `npx wrangler secret put` for `TELEGRAM_API_TOKEN`,
   `TELEGRAM_WEBHOOK_SECRET`, `OWNER_TELEGRAM_ID`, and `SPRITES_TOKEN` (an org token narrowed to `read` and `proxy`).
   `SPRITES_ORG` in `services/chat/wrangler.jsonc` must name the organization in `services/sprites/sprites.json`;
   unset, chat refuses every box.
3. Deploy chat, then the gateway, so the gateway's `NOTICES` binding finds the chat it sends to.
4. Point the bot at chat: Telegram's `setWebhook` with `https://<chat>/telegram/webhook` and the webhook secret.
5. Check: a message in a project's topic gets 👀 and a reply from its Sprite; a paid call's approval arrives as a card in
   that topic and not as a plain message in the bot's chat; a red check on an open pull request starts an agent on the
   Sprite that holds its repository, whose start and end appear in the project's topic; `skit land runner status` on
   the laptop ends `launchd job not running`.

### Measure a day

After a day of normal use, read each project Sprite's cost in the Sprites dashboard's billing for the organization.
The budget (A17 in `docs/features/phase2-sprites/plan.md`) is that a Sprite left idle costs only its storage and a day
of use stays under $0.50 per Sprite; a day over it is a finding, not a pass. `sprite usage project-<name>` on the
control plane shows only a live sample of CPU and memory, not cost.

### Flip back to phase 1

1. Set `phase.json` to `{ "phase": 1 }` and commit it.
2. Deploy the gateway, then chat. Approvals go to the bot's chat as plain messages again; the webhook, box connect, and the Desk's alarm go quiet.
3. On each project Sprite, `skit land runner sweep`: it takes down the previews of closed pull requests, which nothing
   sweeps in phase 1 but the box's own start. An open pull request's preview keeps serving.
4. Install the laptop's land runner again, `skit land runner install --relay <the relay's URL> --repo
   <owner>/<name>=<checkout> ... --apply`, so land work has a taker again.
5. Optionally, Telegram's `deleteWebhook`, so the bot stops receiving messages it would ignore.

Previews keep working for a pull request landed from its project Sprite (`ssh project-<name>`). One landed from the
laptop reports `preview/boot` as `no-sprite`: it merges on green when it asks for no preview, and one held for review
waits for the owner's `land:no-preview`. Run step 3 again now and then, for pull requests closed since.

Nothing is deleted: chat's secrets, the Desk's topics and schedules, and the project Sprites stay, and an idle Sprite
costs only its cold storage. Push each project's work from its Sprite before relying on the laptop's checkout.
