# Services

Bucky runs Claude Code and Codex sessions through Desk and box. The Gateway holds provider credentials and enforces access.
See [primitives and session behavior](../spec/primitives.md) for the current execution model.

## What each one is

- `gateway/`: the Cloudflare Worker `gateway`, at `gateway.hirebucky.com`: third-party credentials, the operation menu
  and prices, the Ledger. It approves spending with the owner's passkey, issues bot tokens, mints GitHub tokens, makes
  and deletes bots' Sprites, and tells chat of every approval request.
- `telemetry/`: the Worker `telemetry`: the D1 `events` table, fed by Claude Code's OTel and `gateway.call` rows.
  It answers usage queries (`TelemetryRpc.usage`) and decides nothing.
- `tools/`: the Worker `tools`: a Code Mode MCP server, one `ToolSession` Durable Object per caller.
  It authenticates bot tokens only and runs every third-party call through the gateway; it holds no secret.
- `relay/`: the Worker `land-relay`: the `land` skill's GitHub webhooks, stack rebases, and the runner's inbox.
  It tells chat which repositories have land work (`ChatRpc.landWork`) and which pull requests wait for the owner's
  review (`ChatRpc.landReview`).
- `chat/`: the Worker `chat`, at `app.hirebucky.com`: the owner's chat client (the PWA in `chat/web`, its passkey
  sign-in through the gateway, push), and the `Desk` Durable Object behind it, which wakes each bot's Sprite and
  carries turns to its box.
- `box/`: the Node daemon on each bot's Sprite: a WebSocket to the Desk, Claude Code processes, the turn journal.
  It never runs on the laptop.
- `egress/`: Bucky's egress relay, a dependency-free Node server on Fly (`bucky-egress`, Ashburn). chatgpt.com refuses
  Workers egress, so the gateway's model proxy sends ChatGPT sign-in traffic through it, each request signed with the
  gateway's `EGRESS_RELAY_SECRET` (the relay's `RELAY_SECRET`). It forwards to chatgpt.com only, streams, carries
  WebSocket upgrades, never follows a redirect, and writes nothing to disk. While a bot sleeps, it holds the bot's
  model connections open in memory, for at most 55 minutes; a new release of the relay ends those, and the bot opens
  new ones.
- `sprites/`: the bot template's build, the provisioning script for a project's Sprite, and the `project` helper
  (list, SSH, destroy).

## Release

A merge releases nothing. On GitHub, open Actions > Release web and iOS > Run workflow, or run
`gh workflow run deploy.yml`. It waits for CI on main, deploys each Worker that changed since the last release, and then
sends the iPhone app to TestFlight if it changed. When a part fails, the next release takes its changes again. With
`-f check=true` it builds and signs everything and releases nothing.

The bots' runtime goes out by its own workflow, Release runtime. The app needs these secrets in the `production`
environment: `APP_STORE_CONNECT_KEY` (the text of the `.p8`), `APP_STORE_CONNECT_KEY_ID`, `APP_STORE_CONNECT_ISSUER`
and `APPLE_TEAM`.

## Deploy order

Each Worker deploys from its own folder with `npx wrangler deploy`, after `npm ci` and `npm test`. Wrangler refuses a
Worker whose service binding names a Worker that does not exist yet, so each one deploys after every Worker it binds.
`gateway` already runs, which lets telemetry and chat go before it.

1. `telemetry`: it binds the gateway, and the gateway records calls through it.
2. `chat`: it binds the gateway.
3. `gateway`: it binds telemetry and chat (`NOTICES`).
4. `relay` and `tools`, in either order: each binds the gateway's `GatewayRpc`, and the relay also binds chat's
   `ChatRpc`.

The egress relay is not a Worker: `fly deploy --ha=true` from `services/egress`, after `fly secrets set RELAY_SECRET=`
the gateway's `EGRESS_RELAY_SECRET`. The gateway's `EGRESS_RELAY_URL` names it; while either is unset, a ChatGPT
request answers 503.

## Run it locally

`npm run dev` at the repo root runs the gateway, chat, tools and telemetry Workers under wrangler and the client on Vite
(`http://127.0.0.1:5173`), against the real services: Google sign-in, Sprites, ChatGPT and Claude, and Polar's
sandbox when `.dev.vars` names it. Bots on Sprites reach the local Workers through the `bucky-dev` Cloudflare tunnel, as
`dev-app`, `dev-gateway`, `dev-tools` and `dev-telemetry.hirebucky.com`, so they fork from `bot-template-dev`, built
with `template.py build --dev` beside production's `bot-template`. `.dev.vars.example` lists what `.dev.vars` needs; local state and logs live in
`.wrangler/dev`.

## Staging

`chat-staging` is chat with its own Desk, files, and `workers.dev` origin, for measuring and developing against a Desk
without touching the owner's: `npx wrangler deploy -c wrangler.staging.jsonc` from `services/chat`, with its secrets set
the same way (`-c wrangler.staging.jsonc` on each `secret put`). A Sprite's box talks to it when its
`~/.agents/box/config.json` names `wss://chat-staging.<workers>/v1/box/connect` as `desk`.

Running chat and the gateway together under `wrangler dev`, give the gateway a copy of its config without `routes`:
dev serves the first custom domain it finds as the request's host and origin, so the client's origin check refuses
every sign-in from `localhost`.

## Moving to hirebucky.com (once)

The client and the gateway live on the owner's domain, and Telegram is gone. In this order:

1. Add `hirebucky.com` to the Cloudflare account as a zone. Deploying makes the custom domains `app.hirebucky.com`
   (chat) and `gateway.hirebucky.com` (gateway) from each `wrangler.jsonc`'s `routes`.
2. From `services/chat`: create the buckets, `npx wrangler r2 bucket create chat-files` (and `chat-staging-files`),
   each with lifecycle rules that delete `att/` and `files/` after 30 days. Make a key pair with
   `node scripts/vapid-keys.mjs` and set both lines it prints with `npx wrangler secret put VAPID_PUBLIC_KEY` and
   `VAPID_PRIVATE_KEY`. Only the gateway needs a Sprites credential. Notices of the Apple apps (`apps/apple`) need
   three more: make a key for the Apple Push Notifications service at developer.apple.com > Keys, then set `APNS_KEY`
   to the text of its `.p8` file, `APNS_KEY_ID` to its id, and `APNS_TEAM_ID` to the team's. Without them these apps
   get no notices, and all else works.
3. From `services/gateway`: set `KEK` (32 random bytes, base64url) with `npx wrangler secret put`; it seals every
   model sign-in in the Vault. Then add the Claude sign-in in the client's Shared settings.
4. Deploy in the order above. Then, in Zero Trust, move the Access application's two destinations (`admin` and
   `approve`) to `gateway.hirebucky.com`.
5. Deploy the gateway once more with `--var PASSKEY_RESET:<today>`, then open `https://gateway.hirebucky.com/admin` and
   register a passkey: its RP ID is `hirebucky.com`, so the old `workers.dev` passkeys cannot authorize a new one, and
   the reset forgets them so a first one registers on the Access sign-in alone. Make an enroll code there and enroll each device at
   `https://app.hirebucky.com`.
6. Build the bot template, `python3 services/sprites/template.py build`, set the checkpoint it prints as the gateway's
   `BOT_TEMPLATE` var, and deploy the gateway again.
7. On each machine, `python3 <guard>/scripts/guard.py gateway connect --url https://gateway.hirebucky.com --token
   <token>`. The `workers.dev` name still takes API calls, and every approve link already points at the domain.
8. Retire Telegram: call the Bot API's `deleteWebhook`, then delete its secrets,
   `npx wrangler secret delete TELEGRAM_API_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, and `OWNER_TELEGRAM_ID` from chat (and
   chat-staging), and `TELEGRAM_API_TOKEN` and `OWNER_TELEGRAM_ID` from the gateway.
9. Delete the old project Sprites, `python3 services/sprites/project.py destroy <name>` for each `list` shows, once
   their work is pushed.
10. Check: `npx wrangler secret list` for chat and the gateway names no Telegram secret; a message to a bot in the
    client gets its reply; a paid call from a bot's Sprite opens a card there and the phone is notified.

## Land work on the Sprites

Once, in this order:

1. Deploy the gateway from `services/gateway`. It owns the Sprites credential and issues project bot tokens.
2. Deploy `services/chat` without a Sprites credential. After upgrading existing deployments, remove the old
   `SPRITES_TOKEN` secret from chat and chat-staging and revoke their dedicated read/proxy tokens.
3. Add a Claude sign-in under Shared settings in the client: project Sprites reach their model through the gateway.
4. Stop the laptop's land runner, `skit land runner uninstall`: a pull request the laptop takes reports its preview as
   `no-sprite`, and that report stands for its head.
5. Run `skit land setup` in each gated repository, which makes a missing Sprite, and
   `python3 services/sprites/project.py new <name> --repo <url>` for each Sprite that exists, which adds its land runner
   and updates its skills.

## Previews on the Sprites (once)

Keep this order: a Fly preview comes down only through the gateway's Fly token route, which the new gateway drops, and
a migration's proof photographs its preview through a public URL, which only the new gateway can set.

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

## Receive events for bots (once)

Slack and GitHub push their events already, and any service can post to a bot's own URL,
`https://gateway.hirebucky.com/hooks/in/<account>/<token>`, with nothing to set up here. Gmail and the bots' own mail
addresses each need one setup. Until it is done, a bot is told that it cannot listen there and takes another way.

**New Gmail.** Gmail publishes to a Pub/Sub topic, which pushes to the gateway. In the Google Cloud project of the
connector's OAuth client (`GOOGLE_CLIENT_ID`):

```
gcloud services enable gmail.googleapis.com pubsub.googleapis.com
gcloud pubsub topics create gmail
gcloud pubsub topics add-iam-policy-binding gmail --role=roles/pubsub.publisher \
  --member=serviceAccount:gmail-api-push@system.gserviceaccount.com
gcloud iam service-accounts create gmail-push
gcloud pubsub subscriptions create gmail-push --topic=gmail --expiration-period=never \
  --push-endpoint=https://gateway.hirebucky.com/hooks/google \
  --push-auth-service-account=gmail-push@<project>.iam.gserviceaccount.com \
  --push-auth-token-audience=https://gateway.hirebucky.com/hooks/google
```

If the organization restricts sharing by domain, [make an exception](https://developers.google.com/workspace/gmail/api/guides/push)
for the member in the third command. Then, from `services/gateway`, set these with `npx wrangler secret put`:

| Name | Value |
| --- | --- |
| `GOOGLE_PUSH_TOPIC` | `projects/<project>/topics/gmail` |
| `GOOGLE_PUSH_AUDIENCE` | `https://gateway.hirebucky.com/hooks/google` |
| `GOOGLE_PUSH_ACCOUNT` | `gmail-push@<project>.iam.gserviceaccount.com` |

A connected mailbox is watched from its bot's next use of Google on, and each watch renews itself. To check, have a bot
wait for a mail, send it, and look for `gateway.google_watched` in `npx wrangler tail`.

**Google's app settings.** The connector's OAuth client belongs to a Google Cloud project, whose Google Auth Platform
pages decide who may connect:

- While Audience says Testing, Google refuses everyone who is not a listed test user with `access_denied`, and ends every
  grant after 7 days. The bot's Connections and the chat that waits then ask to connect Google again.
- **Publish app** lets in any Google account. It needs, under Branding, the home page `https://app.hirebucky.com/about`,
  the privacy policy `https://app.hirebucky.com/privacy` and the authorized domain `hirebucky.com`. Both pages are plain
  HTML in `services/chat/web`; change the policy together with what it describes.
- Until Google has [verified](https://support.google.com/cloud/answer/13463073) the app's scopes, it shows a warning before
  the consent and lets in [100 new users in all](https://support.google.com/cloud/answer/7454865), a count that never
  starts again. The Google dialog in Connections tells how to pass the warning; take those words out once Google verified
  the app. `gmail.readonly` and `drive.readonly` are restricted scopes, so verification takes a yearly security assessment.

A grant that no bot uses is ended at Google and forgotten: at once when its last bot leaves it, or after a day when it was
never given to one.

**The bots' own mail addresses.** They take a [subdomain](https://developers.cloudflare.com/email-service/configuration/subdomains/)
of its own, so that mail to the domain itself stays free for people. In the Cloudflare dashboard, under Compute, Email
Service, Email Routing:

1. In Settings, add the subdomain `in.hirebucky.com` with the DNS records it proposes, and turn on
   [subaddressing](https://developers.cloudflare.com/email-service/configuration/email-routing-addresses/).
2. Add the address `bots@in.hirebucky.com` with the action to send to the Worker `gateway`.

`MAIL_ADDRESS` in the `vars` of `services/chat/wrangler.jsonc` names that address, with a `*` where each bot's address has
its own part. Without it, bots offer no mail address. To check, ask a bot for a mail address of its own and write to it: its
Connections show when something last came.

The privacy policy names `support@hirebucky.com`, so also add that address to the domain itself, with the action to forward
to a mailbox that a person reads.

## When a bot runs low on memory

On Linux, Box checks available RAM, including memory the VM can reclaim from its balloon, and the headroom
under each visible cgroup v2 memory limit that applies to Box. It ignores unrelated cgroup mounts. On machines
with at least 8 GiB it retires idle harnesses and suspends prewarming below 1 GiB. If less than 512 MiB remains
across successive readings, Box measures active harnesses and their descendants, checks again, then interrupts
the largest turn if it uses at least 512 MiB of anonymous RAM. These thresholds scale down on smaller machines.
Box rechecks the ancestry of child process groups, then kills those groups and the harness group so a child
that ignores SIGTERM cannot keep consuming memory. It waits three seconds before interrupting another turn.
The owner's Stop still uses the normal interrupt path.

Look for `box.memory_pressure` in the Box log. It records the turn, the limiting capacity, available memory and
the estimated size of that turn's process tree in MiB. A memory interruption reaches chat as an error with
`reason: "memory"`. Desk continues the latest owner request once in the same chat, including work left to
`/auto`. It asks the agent to check completed and still-running work, verify external actions before repeating
them, and use smaller batches. A second memory interruption waits for the owner to choose **Try again**.

Desk stores the retry on the turn while Box is unreachable. A queued message keeps its original ID. If the
session is still running when Box reconnects, the retry is cleared. If Box reports an interruption, Desk
creates one continuation. The owner can also retry an interrupted turn after reconnecting or reloading the
page. An unanswered request or a newer turn prevents recovery of an old request. Nothing goes on by itself after a
Stop, but the owner can press **Continue** beside it. Look for `chat.turn_resumed`, its reason (`interrupted`,
`memory` or `stopped`) and its attempt number. External actions cannot be rolled back or guaranteed to run once.

Deploy Chat before Box so the Desk understands the memory signal. Older boxes still support manual recovery
after a reported interruption. A machine that stays offline needs operator attention. Retrying never forces
a reboot or a change to compute limits.

Run a build, a test suite and browser checks in sequence first. Reuse a development server where possible.
If one step with one worker still exhausts memory, or serialization costs too much time, measure the same job on
a larger machine. Compare peak memory, completion time and total cost. Schedule any required cold start between
jobs after checking for unsaved work and independent services.

This is a best-effort safeguard. A burst can outrun polling. Box leaves separately launched services outside
the harness tree alone. Where the provider supports delegated cgroups, place heavy jobs and their services in
a bounded workload cgroup and keep Box and its launcher outside it. Leave room for the OS and control processes.

## Measure a day

After a day of normal use, read each project Sprite's cost in the Sprites dashboard's billing for the organization.
The budget (A17 in `docs/features/phase2-sprites/plan.md`) is that a Sprite left idle costs only its storage and a day
of use stays under $0.50 per Sprite; a day over it is a finding, not a pass. `sprite usage project-<name>` on the
control plane shows only a live sample of CPU and memory, not cost.
