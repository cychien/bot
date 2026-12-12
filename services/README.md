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
- `chat/`: the Worker `chat`: the Telegram webhook and the `Desk` Durable Object, one topic per project.
  It wakes and keeps warm each project's Sprite and carries turns to its box; phase 2 only.
- `box/`: the Node daemon on each project Sprite: a WebSocket to the Desk, Claude Code processes, the turn journal.
  Phase 2 only; it never runs on the laptop.
- `sprites/`: the provisioning script for project Sprites and the `project` helper (console, proxy, SSH config).
  Phase 2 only; it refuses to create a Sprite in phase 1.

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
| Box connect (chat) | 403 | a project Sprite's box dials in |
| Desk alarm (chat) | does nothing: no doorbell, no keep-warm, no schedule | rings doorbells, keeps Sprites warm, fires schedules |
| Provisioning (sprites) | refuses | creates project Sprites |
| Land work (red CI, conflicts, review comments) | the laptop's land runner takes it from the relay's inbox | chat sends it to the box of the Sprite that holds the repository, waking it, and the box's drain posts each agent's start and end in the project's topic |

`tools`, `telemetry`, and `relay` do not read it: they serve both phases unchanged, and the relay tells chat about land
work in both, which chat ignores in phase 1.

### Flip to phase 2

1. Set `phase.json` to `{ "phase": 2 }` and commit it.
2. Set chat's secrets, from `services/chat`: `npx wrangler secret put` for `TELEGRAM_API_TOKEN`,
   `TELEGRAM_WEBHOOK_SECRET`, `OWNER_TELEGRAM_ID`, and `SPRITES_TOKEN` (an org token narrowed to `read` and `proxy`).
   `SPRITES_ORG` in `services/chat/wrangler.jsonc` must name the organization in `services/sprites/sprites.json`;
   unset, chat refuses every box.
3. Deploy chat, then the gateway, so the gateway's `NOTICES` binding finds the chat it sends to.
4. Point the bot at chat: Telegram's `setWebhook` with `https://<chat>/telegram/webhook` and the webhook secret.
5. Run `services/sprites/project.py new` again for each project's Sprite (provisioned before the flip): in phase 2 it
   adds the Sprite's land runner.
6. Stop the laptop's land runner, `skit land runner uninstall`, so each pull request's land work goes to its Sprite.
7. Check: a message in a project's topic gets 👀 and a reply from its Sprite; a paid call's approval arrives as a card in
   that topic and not as a plain message in the bot's chat.

### Flip back to phase 1

1. Set `phase.json` to `{ "phase": 1 }` and commit it.
2. Deploy the gateway, then chat. Approvals go to the bot's chat as plain messages again; the webhook, box connect, and the Desk's alarm go quiet.
3. Install the laptop's land runner again, `skit land runner install --relay <the relay's URL> --repo
   <owner>/<name>=<checkout> ... --apply`, so land work has a taker again.
4. Optionally, Telegram's `deleteWebhook`, so the bot stops receiving messages it would ignore.

Nothing is deleted: chat's secrets, the Desk's topics and schedules, and the project Sprites stay, and an idle Sprite
costs only its cold storage. Push each project's work from its Sprite before relying on the laptop's checkout.
