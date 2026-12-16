# Gateway

A Cloudflare Worker that holds the credentials of paid services, so no agent on any machine, laptop or cloud sandbox, ever holds them. A skill asks the gateway to run one call from a fixed menu; the gateway checks the call's fields, prices it itself, and runs it only when the owner allowed it with a passkey. Every call lands in an audit table and in Workers Logs.

It serves the `seo-data` skill: DataForSEO, which is paid, and Google Search Console and Google Ads, which are free. It also holds the private key of the GitHub App that the `land` skill pushes and opens pull requests as, and gives a machine a short-lived token for one repository (see "GitHub tokens for land"). For Google it holds the OAuth client and a refresh token whose Ads scope could also change the Ads account, so it offers only read-only calls: Search Console's sites, performance query, and URL inspection, and Google Ads' accessible accounts, query, keyword ideas, and historical metrics.

## Who allows what

- **One call at a time, by default.** A paid call answers `402` with an approval link and pushes it to the owner's phone. The owner opens it and approves with a passkey (Touch ID, Face ID); the agent reruns the same request and it runs once. A denied request stays denied.
- **A whole autonomous run.** When an autonomous run that needs paid calls or a user-only command starts, autorun asks the gateway for a grant: the most the run may spend and which calls that counts, and the exact commands only the owner may allow, such as the deploy that publishes the work. A grant for spending alone needs no review: it is active at once, held by the daily budget for all runs below. A grant that names a command waits for the owner, who sees all of it on the grant's page, beside the price of each call, and allows or declines it as a whole; the gateway stores it with the request, so nothing can change it afterwards. Autorun's hooks let an allowed command through only while the grant is active and only exactly as written. An active grant lets that run's calls go through without asking, up to that amount, until the run ends: `done`, `stop`, or the owner leaving autonomous mode ends it, and so can the owner on the admin page. There is no time limit. The run proves it is the run with a run token, which works only while its grant is active.

For every paid service, a bot token can only ask, so an agent that reads it gains nothing. The GitHub route is the one exception: it hands the machine a credential, so what that credential can do is bounded by GitHub itself and is the same whoever asks (see "GitHub tokens for land"). Approving on the gateway's own pages needs the owner's passkey with user verification, which nothing on the machine can produce: an agent that drives the browser can click buttons, but not press Touch ID. A card in the chat client is decided with a tap, under the session the device signed in with its passkey: the owner chose (2026-12-14) to review every call there without a passkey each time, accepting that whatever drives a signed-in client could tap it, and the ledger records which device decided. For the same reason, adding a passkey needs an existing one, so nothing that drives the browser can enroll a virtual authenticator of its own. A grant's amount is stored when the run asks, and an approval carries no amount, so a page edited afterwards cannot change what was allowed.

The gateway cannot tell an interactive session from an autonomous one by what an agent says, so the mode is the owner's own act: a run spends without asking only after the owner allowed that run.

## How a call runs

1. The skill sends one task to `POST /v1/<dataforseo or google>/<operation>` with the machine's bot token (`Authorization: Bearer sg_...`) and, inside a run the owner allowed, the run token (`X-Bot-Run: sr_...`).
2. The gateway rejects any field, size, or operation outside the menu (`GET /v1/operations` lists it), then prices the call from its own table.
3. If the owner approved this exact request, or the run's grant has room for its price, the gateway reserves the price in the ledger (a Durable Object, so parallel calls cannot overspend), calls DataForSEO with the credentials only it holds, and charges what DataForSEO reports.
4. Otherwise it answers `402` with the approval link.
5. If the request went out and its answer was lost (a reset or a timeout), the provider may have run it: the gateway counts it at its estimate, records it as neither ok nor failed, and answers `424 upstream_uncertain`, a status `gateway.py` does not retry. Nothing sends it again on its own.

All runs together may spend a daily budget, `RUN_DAILY_BUDGET_USD` ($5 in `wrangler.jsonc`), or the daily limit the owner sets on `/admin` in its place. Past it, a run's call asks for the owner's approval like any other; approved one-off calls are outside it. With neither set, a spending grant waits for the owner's review too.

The owner's other Workers call the same path over a service binding, `GatewayRpc` (`src/rpc.ts`, its types in `src/contract.ts`): `call` decides exactly as the route does (`src/call.ts` is the one decider for both), and also `operations`, `decision`, `requestGrant`, `spending`, `machineToken`, and `installationToken`. A ticket opened over RPC is bound: only that caller's explicit `redeem` of that ticket, for the same machine and the same request, uses it, so an identical request from another path cannot take an approval a paused execution waits on. Every approval request and decision goes to chat (`NOTICES`), as a card in the chat of the bot that asked; an approve link always points at `GATEWAY_ORIGIN`, the host the passkeys' RP ID covers.

## Set up

From this folder, with Node 22 or newer:

```
npm ci
npm test
npx wrangler deploy
```

Every route refuses until it is configured: client calls need a token, the owner's pages need Access, approvals need a passkey, and DataForSEO and Google calls need their credentials.

**Secrets.** Set each with `npx wrangler secret put <NAME>`:

| Name | Value |
|---|---|
| `DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD` | DataForSEO's API login and password (dashboard, API Access) |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` | The Google OAuth desktop client and the refresh token `seo_data.py connect google` obtains (seo-data's `references/setup.md`) |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` | The land App's id and its private key, the PEM file exactly as GitHub downloads it (`npx wrangler secret put GITHUB_APP_PRIVATE_KEY < app.pem`); a PKCS#8 PEM works too |
| `SPRITES_TOKEN` | The Sprites organization's own token (`npx wrangler secret put SPRITES_TOKEN < <file>`): `/v1/sprites/url-auth` sets a project Sprite's preview URLs public with it, which no token limited to one Sprite may do |
| `GOOGLE_ADS_VERSION` | Optional: the Google Ads API version, such as `v26`, when Google sunsets the gateway's default |
| `TIMEZONE` | The IANA zone the admin page counts days in, such as `Asia/Taipei` (default UTC) |
| `ACCESS_TEAM_DOMAIN` | Your Zero Trust team domain, such as `myteam.cloudflareaccess.com` |
| `ACCESS_AUD` | The Access application's Audience (AUD) tag |
| `ADMIN_EMAILS` | The emails allowed to approve and administer, comma-separated. The first Google sign-in with one of them (a verified email) lands in the founder account |
| `TOKEN_KEYS` | The keys that sign bot tokens for accounts other than the founder's, newest first: `k1:<base64url of 32 random bytes>` (`openssl rand -base64 32 \| tr '+/' '-_' \| tr -d =`); add a new key in front to rotate, and drop the old one once every bot was reissued |
| `STATE_KEY` | A random secret (`openssl rand -base64 32`) signing the sign-in state Google carries back |
| `GOOGLE_SIGNIN_CLIENT_ID`, `GOOGLE_SIGNIN_CLIENT_SECRET` | Google sign-in's own OAuth client (Google Cloud console, Credentials, OAuth client ID, type Web application), with the authorized redirect URI `https://app.hirebucky.com/v1/client/signin/callback`; apart from the Google connector's client |

**Cloudflare Access.** In the Cloudflare dashboard, open Zero Trust, then Access, Applications, and add a self-hosted application. Give it two destinations on `gateway.hirebucky.com`, one with the path `admin` and one with the path `approve`, and an Allow policy that includes your email. Leave `/v1` unprotected: machines reach it with their tokens. Copy the application's AUD tag and your team domain into the secrets above. The Worker verifies the Access token itself too.

**Passkey.** Open `https://gateway.hirebucky.com/admin` and register this device's passkey. The first one needs only the Access sign-in; every later one, such as your phone's, needs one you already have. A passkey belongs to the RP ID, `hirebucky.com` (`RP_ID`), so the client at `app.hirebucky.com` signs in with the same passkeys, and passkeys registered on the old `workers.dev` pages are not offered here: deploy once with a new `PASSKEY_RESET` to register a first one. After losing every passkey, deploy once with `npx wrangler deploy --var PASSKEY_RESET:<today>`: the next `/admin` visit forgets every passkey, and the first one registers again on the Access sign-in alone. A later deploy without the flag keeps the passkeys, and the same value never resets twice.

**Machines.** On `/admin`, create one bot token per machine, then connect the machine with `python3 <guard>/scripts/guard.py gateway connect --url <gateway> --token <token>`. It keeps them in `~/.agents/gateway/config.json`; a cloud sandbox gets `BOT_GATEWAY_URL` and `BOT_TOKEN` instead, and its run token as `BOT_RUN_TOKEN`. Remove `DATAFORSEO_LOGIN` and `DATAFORSEO_PASSWORD` from every machine. Revoking a machine's token on `/admin` also ends its open grants and expires its open tickets, so a token issued again under the same name starts with no approval; the ledger checks the token behind every call, so a Worker that cached it spends nothing with it.

**Invites.** Bots is invite-only. On `/admin`, under Invites, make an invite named for the person it is for and send them its link, `APP_ORIGIN/?invite=<code>` (`APP_ORIGIN` is a var in `wrangler.jsonc`). It signs one person up with Google, once, within 14 days, into a new account on the free plan; the table shows when it was used, and Revoke ends an unused one.

Also set a daily spending limit in DataForSEO's own dashboard. It is the only limit that holds even if the gateway were wrong.

## Telemetry

The `telemetry` Worker (`services/telemetry`) owns the D1 `events` table. Every call the gateway makes, to DataForSEO, Google, or GitHub, is sent there over the `TELEMETRY` binding as one `gateway.call` record, off the call's path: a record telemetry cannot take is logged as `gateway.telemetry_failed` and never fails the call. `POST /otlp/v1/logs` here still takes a machine's OTLP logs under its bot token and forwards them, same body, to telemetry under the machine's name, until every machine sends to telemetry itself.

## GitHub tokens for land

`POST /v1/sprites/url-auth` with `{"sprite": "project-<name>", "service": "<repo>-pr-<n>[-<target>]", "auth": "public" | "sprite"}` and a bot token named after that Sprite sets that one preview service's URL on it, and answers `{sprite, service, auth}`, or 404 `service_not_found`. The Sprite is the token's name: a request naming another answers 403 `wrong_sprite` before anything changes, and the service must be a preview's, so a project's machine reaches no other Sprite and no other URL.

`POST /v1/sprites/token` with `{"sprite": "project-<name>"}` and one of the owner's own machine tokens issues that Sprite's bot token and answers 201 `{sprite, token}` (`Cache-Control: no-store`), so `project.py new` needs no trip to `/admin`. A Sprite's own token (a name starting `project-`) is refused with 403, so no project mints another's identity, and a name that already has a token answers 409 `exists`, so a live Sprite keeps its token; revoking it on `/admin` frees the name.

`POST /v1/github/installation-token` with `{"repo": "<owner>/<name>", "access": "read" | "write"}` and a bot token answers `{token, expires_at, bot, repo, access, permissions}`. The token is a GitHub App installation token: it works for that one repository and expires within the hour. The route takes no other field, so a request cannot name permissions or a second repository.

- **Where.** Only a repository the owner installed the App on; anything else answers `404 not_installed`. The App is private, so it installs only on the owner's account, and its installation list is the gateway's allowlist.
- **`read`** carries read access to contents, pull requests, checks, statuses, and Actions. The land skill's probes and `land.py setup`'s check that the App is installed use it.
- **`write`** adds write access to contents, pull requests, and issues: enough to push a branch, open and label a pull request, and arm auto-merge. The gateway hands it out only while the repository's default branch is behind one active ruleset that takes changes by pull request, squash only, requires an up-to-date `land/policy` from GitHub Actions, and that the App itself cannot bypass; otherwise it answers `409 not_gated` and names what is missing. It checks this against GitHub with the App's read token on every write request, cached token or not, so an owner who turns the ruleset off stops write tokens at the next request. So a write token exists only where GitHub itself refuses to merge past the gate.
- **Never.** No token can report a check or a status, rerun a workflow run, push a workflow file, or change repository settings, so no machine can turn its own gate green or take the gate away.

A read token cannot see a ruleset's bypass list, only whether its own App may bypass, so an admin-role bypass is not the gateway's to see: `land.py setup` writes the bypass list empty and reports any entry it finds.

The route is free and needs no approval, as the Google calls do. It records a `gateway.call` row with the repository as its subject and never the token, and it never relays GitHub's answer verbatim, because on success that answer is the secret.

Register the App once from GitHub's settings as a private App with repository permissions Contents, Pull requests, and Issues at read and write, Checks, Commit statuses, and Actions at read, and no Workflows or Administration permission; install it on each repository that runs `land.py setup`.

## Adding an operation

Add it to `src/operations.ts`: the provider path, the fields it accepts with their checks, and the price as an upper bound. Then map the provider path to the operation name in `seo-data`'s `GATEWAY_OPERATIONS`, and add a test.

## Changing the ledger

A deploy reaches the Worker at once, but the Durable Object can keep running the old code for a few minutes. Keep every change between them compatible both ways: add fields and columns, read a missing one as its default, and migrate the table in the Ledger's constructor with a guarded `ALTER TABLE`.

Before rolling back past the change that made tickets opened over RPC `bound`, deny each pending bound ticket (its page is linked from /admin) and wait until no approved one is left unused (tickets expire after 24 hours): older code matches approved tickets by request hash alone, so another machine's identical request could use one.

## Known limits

- Every agent on a connected machine can ask for a GitHub write token for a gated repository, with or without the land skill's CLI. It can then push branches, open pull requests, and add the label that waives the owner's review of one pull request, which is local trust by design. It cannot merge past the ruleset into the default branch. A machine where the owner's own `gh` login has admin rights is a larger risk than this token: that login can remove the ruleset.
- The ruleset guards only the default branch, and contents write reaches further. Measured on a sandbox with the App's write token: it pushes and deletes any other branch, pushes tags, creates a release with a new tag or on an existing one, and sends `repository_dispatch`. No narrower permission set helps, because pushing a branch needs the same contents write. A site that deploys from another branch, a tag, a release, or a dispatch can therefore ship without `land/policy`. A tag ruleset (restrict creation, update, and deletion on every tag, bypass for the Repository admin role) closes the tag part: the bot's tag pushes, its releases with a new tag, and its tag deletions are refused, while the owner still tags. It leaves other branches, releases on an existing tag, and dispatches open. `land.py setup` does not add it yet; add it by hand to a repository that deploys from tags.
- An agent on a machine with Cloudflare deploy rights (`wrangler login`) could deploy a different gateway. Keep deploy rights off machines where agents run, or deploy from CI.
- On one machine, every agent session can read an allowed run's token while the run lasts, so during a run the cap the owner set is what bounds it. A cloud sandbox per run isolates the token to that run.
