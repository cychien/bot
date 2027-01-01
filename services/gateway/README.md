# Gateway

The Gateway runs connector calls for a bot using credentials stored in its account's Vault. The Ledger records calls, approvals and spending per account.

## Workspace calls

Tools resolves the bot token with the Gateway and sends the account, machine and credential digest over the service binding. `GatewayRpc.call` validates the task against `src/operations.ts`, resolves the bot and asks its Vault for the product grant. Only Gmail, Calendar and Drive are in this menu. Google sign-in is separate from the Google Workspace connector.

The legacy HTTP routes for Search Console, Google Ads and DataForSEO have been removed. Their operations are unavailable over RPC, including to old Tools sessions. A ticket or grant cannot enable a retired operation. Before retiring an old deployment, remove any `GOOGLE_REFRESH_TOKEN`, `DATAFORSEO_LOGIN` and `DATAFORSEO_PASSWORD` secrets from its Worker environments. Keep the Workspace and sign-in OAuth clients.

## GitHub connector

A bot uses the Git and REST proxies. Its account must have linked the installation and have a current GitHub sign-in matching the installer. The Vault uses the [user access token repository list](https://docs.github.com/en/rest/apps/installations#list-repositories-accessible-to-the-user-access-token) for the picker, saving grants, proxy requests, webhook delivery and Coding follow-ups. The picker shows repositories with confirmed pull permission. Granting write also requires push permission. The lookup is bounded to ten pages of 100 repositories and access outside those pages is denied.

Before using an installation token, the proxy checks the saved bot grant, current user permissions, repository ID and name, and whether the connector is enabled. A cached installation token never replaces this check. When GitHub cannot verify access, Gateway denies the request. An installation missing a verified installer must be reconnected.

Writes require the branch ruleset except on private repositories with no active branch rules or an explicit GitHub plan restriction. For those repositories the [Coding connector](../../abilities/coding/README.md) limits pushes to topic branches, restricts REST writes to PR creation, title and body edits and issue comments, and handles merges internally. The bot never receives the installation token.

## Machine token migration

The founder Ledger stores a role with each new machine credential. A bot binding takes precedence over the machine name. Only owner machines can issue Sprite tokens. Only owner and project machines can use the legacy GitHub routes. Older tokens with a bot binding or a dedicated bot name have bot scope. Unclassified tokens keep ordinary access but cannot use the legacy GitHub routes, Git proxy or Sprite issuance. Reissue affected owner and project tokens from `/admin` before relying on these privileges. Revoking a token ends its grants and expires outstanding approvals.

## Approvals

The Ledger binds a paid request to its machine and task. A bound caller redeems the approved ticket once by ID. Outstanding reservations count against the grant and daily limit until settlement. A request that may have reached the provider is recorded as uncertain and charged at its estimate. The current Workspace menu has no paid operations.

## Set up

From this folder, with Node 22 or newer:

```
npm ci
npm test
npx wrangler deploy
```

Client calls need a token. The owner's pages require Access and approvals on those pages require a passkey.

**Secrets.** Set each with `npx wrangler secret put <NAME>`:

| Name | Value |
|---|---|
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | OAuth client for account-specific Google Workspace grants |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_APP_SLUG` | GitHub App OAuth client and installation link |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` | Bucky GitHub App ID and private key. Use the PEM file from GitHub (`npx wrangler secret put GITHUB_APP_PRIVATE_KEY < app.pem`) or a PKCS#8 PEM. |
| `LAND_GITHUB_APP_ID`, `LAND_GITHUB_APP_PRIVATE_KEY` | Optional separate private GitHub App for the original land runner and founder library. Use a distinct App ID and key. |
| `SPRITES_TOKEN` | The Sprites organization's own token (`npx wrangler secret put SPRITES_TOKEN < <file>`): `/v1/sprites/url-auth` sets a project Sprite's preview URLs public with it, which no token limited to one Sprite may do |
| `TIMEZONE` | The IANA zone the admin pages count days in, such as `Asia/Taipei` (default UTC) |
| `ACCESS_TEAM_DOMAIN` | Your Zero Trust team domain, such as `myteam.cloudflareaccess.com` |
| `ACCESS_AUD` | The Access application's Audience (AUD) tag |
| `ADMIN_EMAILS` | The emails allowed to approve and administer, comma-separated. The first Google sign-in with one of them (a verified email) lands in the founder account |
| `TOKEN_KEYS` | The keys that sign bot tokens for accounts other than the founder's, newest first: `k1:<base64url of 32 random bytes>` (`openssl rand -base64 32 \| tr '+/' '-_' \| tr -d =`); add a new key in front to rotate, and drop the old one once every bot was reissued |
| `STATE_KEY` | A random secret (`openssl rand -base64 32`) signing the sign-in state Google carries back |
| `GOOGLE_SIGNIN_CLIENT_ID`, `GOOGLE_SIGNIN_CLIENT_SECRET` | Google sign-in's own OAuth client (Google Cloud console, Credentials, OAuth client ID, type Web application), with the authorized redirect URI `https://app.hirebucky.com/v1/client/signin/callback`; apart from the Google connector's client |

**Cloudflare Access.** In the Cloudflare dashboard, open Zero Trust, then Access, Applications, and add a self-hosted application. Give it two destinations on `gateway.hirebucky.com`, one with the path `admin` and one with the path `approve`, and an Allow policy that includes your email. Leave `/v1` unprotected: machines reach it with their tokens. Copy the application's AUD tag and your team domain into the secrets above. The Worker verifies the Access token itself too.

**Passkey.** Open `https://gateway.hirebucky.com/admin` and register this device's passkey. The first one needs only the Access sign-in; every later one, such as your phone's, needs one you already have. A passkey belongs to the RP ID, `hirebucky.com` (`RP_ID`), so the client at `app.hirebucky.com` signs in with the same passkeys, and passkeys registered on the old `workers.dev` pages are not offered here: deploy once with a new `PASSKEY_RESET` to register a first one. After losing every passkey, deploy once with `npx wrangler deploy --var PASSKEY_RESET:<today>`: the next `/admin` visit forgets every passkey, and the first one registers again on the Access sign-in alone. A later deploy without the flag keeps the passkeys, and the same value never resets twice.

**Machines.** On `/admin`, create one bot token per machine, then connect the machine with `python3 <guard>/scripts/guard.py gateway connect --url <gateway> --token <token>`. It keeps them in `~/.agents/gateway/config.json`; a cloud sandbox gets `BOT_GATEWAY_URL` and `BOT_TOKEN` instead, and its run token as `BOT_RUN_TOKEN`. Remove `DATAFORSEO_LOGIN` and `DATAFORSEO_PASSWORD` from every machine. Revoking a machine's token on `/admin` also ends its open grants and expires its open tickets, so a token issued again under the same name starts with no approval; the ledger checks the token behind every call, so a Worker that cached it spends nothing with it.

**Invites and the waitlist.** Bucky is invite-only. On `/admin`, under Invites, make an invite named for the person it is for and send them its link, `APP_ORIGIN/?invite=<code>` (`APP_ORIGIN` is a var in `wrangler.jsonc`). It signs one person up with Google, once, within 14 days, into a new account; the table shows when it was used, and Revoke ends an unused one. Whoever signs in with Google without an invite joins the waitlist instead, once per Google account. Let in makes an invite only that Google account can use and emails them the way in: a link to Bucky on the web, and `APP_ORIGIN/mac`, where the Mac app is downloaded. Signing in with that Google account works in both. The table says when the email went out, or why it did not: the invite is good either way, and Send tries again. Every email starts the 14 days anew. An invite nobody used in time puts its person back in their old place in line. Places, unset for no limit, is how many accounts that pay for no plan and open invites there may be in all: once they are taken, no more invites can be made, and those already made stay good.

**Announcements.** On `/admin/announcements`, write what is new: a title, a summary for the card, and if you like a picture and details in Markdown for the What's new page. A saved draft shows in Bucky to the founder account alone. Publish shows it to everyone who joined before it, on a card they put away once for all their devices, for 30 days; the What's new page keeps every published one. A published one can be corrected without coming up again, and Withdraw (收回) takes it out of both places.

**The beta.** It runs from the first deploy (migration `0005_beta.sql`): every account that pays for no plan is on Plus, nobody is asked to pay, and only an admin can invite. A new number of hours for Plus reaches them at once, while a month someone paid for keeps the hours it opened with. End the beta, on `/admin`, moves those accounts to Free at once. They start with a whole month of Free's hours, bots at work past Free's three finish first, and nothing they made is deleted. The same button starts it again.

**Email.** The gateway sends through [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/) (the `EMAIL` binding), from `EMAIL_FROM` in `wrangler.jsonc`. Set it up once: in the Cloudflare dashboard, open Compute, Email Service, Email Sending, choose Onboard Domain and `hirebucky.com`, and let it add its DNS records. Writing to people outside the Cloudflare account needs the Workers Paid plan. Until both are in place, `/admin` shows Cloudflare's refusal on each invite. The domain takes no mail, so nobody reads a reply. A local run sends nothing: wrangler prints each email and keeps it in a file.

**Billing.** Polar sells Plus, and is the merchant of record. While these are unset, or the beta runs, nothing is for sale: every account stays on Free, or on the beta's Plus (the founder's is unmetered), and a bot that runs out of compute hours waits for the next month.

| Secret | Value |
|---|---|
| `POLAR_TOKEN` | An organization access token with the scopes `checkouts:write`, `customer_sessions:write` and `events:write` |
| `POLAR_PLUS_PRODUCT` | The id of a product that costs $20 every month, plus a metered price of $0.20 a unit, capped at $100 |
| `POLAR_WEBHOOK_SECRET` | The secret of a webhook endpoint at `https://gateway.hirebucky.com/hooks/polar`, format Raw, API version 2026-10, with the event `subscription.updated` |

The metered price is for extra hours. Its meter takes the events named `extra_compute` and sums `hours`. An account's owner turns extra hours on and picks the most they may cost a month: up to $20 at first, up to $100 once a renewal was paid. The Ledger stops the bots at that limit, because Polar never does, and sends each settled hour's part once (`extra_uses`), again after ten minutes when Polar did not take it. Polar puts it on the next invoice. What is used in about the last four hours before a cancelled Plus ends comes too late for one and is not charged.

What each plan includes is in `src/meter.ts`, and the price there is only what the client says: change both together. A plan follows its subscription's newest state, whatever order the webhooks arrive in. Keep one subscription per customer in Polar's settings.

## Telemetry

The `telemetry` Worker (`services/telemetry`) owns the D1 `events` table. Every call the gateway makes, to Google or GitHub, is sent there over the `TELEMETRY` binding as one `gateway.call` record, off the call's path: a record telemetry cannot take is logged as `gateway.telemetry_failed` and never fails the call. `POST /otlp/v1/logs` here still takes a machine's OTLP logs under its bot token and forwards them, same body, to telemetry under the machine's name, until every machine sends to telemetry itself.

## GitHub tokens for land

Legacy machine and relay token requests use only `LAND_GITHUB_APP_ID` and `LAND_GITHUB_APP_PRIVATE_KEY`. Leaving these unset disables legacy access. Keep the private App installed only on the founder's repositories. Configure its separate [relay secret](../relay/README.md#set-up) to keep receiving legacy events.

`POST /v1/sprites/url-auth` with `{"sprite": "project-<name>", "service": "<repo>-pr-<n>[-<target>]", "auth": "public" | "sprite"}` and a bot token named after that Sprite sets that one preview service's URL on it, and answers `{sprite, service, auth}`, or 404 `service_not_found`. The Sprite is the token's name: a request naming another answers 403 `wrong_sprite` before anything changes, and the service must be a preview's, so a project's machine reaches no other Sprite and no other URL.

`POST /v1/sprites/token` with `{"sprite": "project-<name>"}` and one of the owner's own machine tokens issues that Sprite's bot token and answers 201 `{sprite, token}` (`Cache-Control: no-store`), so `project.py new` needs no trip to `/admin`. A Sprite's own token (a name starting `project-`) is refused with 403, so no project mints another's identity, and a name that already has a token answers 409 `exists`, so a live Sprite keeps its token; revoking it on `/admin` frees the name.

`POST /v1/github/installation-token` with `{"repo": "<owner>/<name>", "access": "read" | "write"}` and an owner or project machine token answers `{token, expires_at, bot, repo, access, permissions}`. The token is a GitHub App installation token: it works for that one repository and expires within the hour. The route takes no other field, so a request cannot name permissions or a second repository.

- **Where.** Only a repository the owner installed the App on; anything else answers `404 not_installed`. The App is private, so it installs only on the owner's account, and its installation list is the gateway's allowlist.
- **`read`** carries read access to contents, pull requests, checks, statuses, and Actions. The land skill's probes and `land.py setup`'s check that the App is installed use it.
- **`write`** adds write access to contents, pull requests, and issues: enough to push a branch, open and label a pull request, and arm auto-merge. The gateway hands it out only while the repository's default branch is behind one active ruleset that takes changes by pull request, squash only, requires an up-to-date `land/policy` from GitHub Actions, and that the App itself cannot bypass; otherwise it answers `409 not_gated` and names what is missing. It checks this against GitHub with the App's read token on every write request, cached token or not, so an owner who turns the ruleset off stops write tokens at the next request. So a write token exists only where GitHub itself refuses to merge past the gate.
- **Never.** No token can report a check or a status, rerun a workflow run, push a workflow file, or change repository settings, so no machine can turn its own gate green or take the gate away.

A read token cannot see a ruleset's bypass list, only whether its own App may bypass, so an admin-role bypass is not the gateway's to see: `land.py setup` writes the bypass list empty and reports any entry it finds.

The route is free and needs no approval, as the Google calls do. It records a `gateway.call` row with the repository as its subject and never the token, and it never relays GitHub's answer verbatim, because on success that answer is the secret.

Register the App with Contents, Pull requests and Issues read and write access, plus Commit statuses and Actions read access. Coding's preview reports need Checks write access. The [Coding repository settings](../../abilities/coding/README.md) also need Administration and Workflows write access on the App. Gateway uses the signed-in GitHub admin's user token for this setup after confirmation in the client. Ordinary installation tokens issued to bots retain the narrower permission sets above.

## Adding an operation

Add the Workspace product, field checks and target to `src/operations.ts`. The Gateway supplies the menu and schemas to Tools and Chat. Test allowed, paused, missing and revoked access through the service binding.

## What machines cost

Compute hours go by what a bot's machine costs: `HOUR_USD` of it is an hour (`src/meter.ts`). The pool reads the cost of every machine from Fly by the minute, and each account's Ledger keeps the part of its bots, from the time that counts toward the account.

- While machines run, the pool reads the last hour every three minutes, up to four minutes ago. An account whose time is used up by that has its bots stopped at once. Three hours after an hour ended, when Fly no longer changes its usage, its cost is read once more, for good.
- The same read stops a bot that used five compute hours in one go with nobody there, unless its owner set another limit, and has the Desk say so once a bot uses hours fast (`ALONE_MS` and `FAST` in `src/meter.ts`). Neither happens where compute time has no limit.
- Until its cost is known, time counts at the pace of the bot's latest ten minutes or more, and for a new bot by the clock. Permits go by the same pace, so near the end of a plan a bot that uses hours fast gets short ones.
- What an account stores counts together: its bots' disks, by the newest size Fly billed, and the files its chats still have, which the Desk tells (`accountData`). Past the plan's space (`spaceBytes` in `src/meter.ts`) the Desk tells the owner, and from three days later each GB uses 20 seconds of compute time a day, about what Fly charges for it. Nothing is deleted.
- `/admin/costs` shows by month what is final.
- A cell starts with the last seven days. An hour that could not be read or stored is tried again after ten minutes (`pool.costs_failed`), and later hours wait for it, so none is missing.
- Bots deleted before their machines were first recorded count as machines that belong to no bot.
- The prices are `RATES` in `src/machines/sprites.ts`. Change them there when [Fly's](https://fly.io/pricing) change; hours already recorded keep the price of their time.

## Who keeps using Bucky

`/admin/usage` answers in Chinese, for its one reader, whether the people invited keep coming back. For every account but the founder's it shows the messages sent each day, when in the day its machines were on and whether anybody wrote then, and on how many days it wrote in each week since it joined. The messages are telemetry's `chat.turn` rows, one for each message a person sent that started a reply: an automation's runs are not among them, nor is a message a bot took in while it was already at work. They outlive a deleted bot. The machine time is the Ledger's and includes automations.

## Changing the ledger

A deploy reaches the Worker at once, but the Durable Object can keep running the old code for a few minutes. Keep every change between them compatible both ways: add fields and columns, read a missing one as its default, and migrate the table in the Ledger's constructor with a guarded `ALTER TABLE`.

Before rolling back past the change that made tickets opened over RPC `bound`, deny each pending bound ticket (its page is linked from /admin) and wait until no approved one is left unused (tickets expire after 24 hours): older code matches approved tickets by request hash alone, so another machine's identical request could use one.

## Known limits

- Every agent on an authorized legacy owner or project machine can ask for a GitHub write token for a gated repository, with or without the land skill's CLI. It can then push branches, open pull requests, and add the label that waives the owner's review of one pull request, which is local trust by design. It cannot merge past the ruleset into the default branch. A machine where the owner's own `gh` login has admin rights is a larger risk than this token: that login can remove the ruleset.
- The ruleset guards only the default branch, and contents write reaches further. Measured on a sandbox with the App's write token: it pushes and deletes any other branch, pushes tags, creates a release with a new tag or on an existing one, and sends `repository_dispatch`. No narrower permission set helps, because pushing a branch needs the same contents write. A site that deploys from another branch, a tag, a release, or a dispatch can therefore ship without `land/policy`. A tag ruleset (restrict creation, update, and deletion on every tag, bypass for the Repository admin role) closes the tag part: the bot's tag pushes, its releases with a new tag, and its tag deletions are refused, while the owner still tags. It leaves other branches, releases on an existing tag, and dispatches open. `land.py setup` does not add it yet; add it by hand to a repository that deploys from tags.
- An agent on a machine with Cloudflare deploy rights (`wrangler login`) could deploy a different gateway. Keep deploy rights off machines where agents run, or deploy from CI.
- On one machine, every agent session can read an allowed run's token while the run lasts, so during a run the cap the owner set is what bounds it. A cloud sandbox per run isolates the token to that run.
