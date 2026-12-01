# Skills gateway

A Cloudflare Worker that holds the credentials of paid services, so no agent on any machine, laptop or cloud sandbox, ever holds them. A skill asks the gateway to run one call from a fixed menu; the gateway checks the call's fields, prices it itself, and runs it only when the owner allowed it with a passkey. Every call lands in an audit table and in Workers Logs.

It serves the `seo-data` skill: DataForSEO, which is paid, and Google Search Console and Google Ads, which are free. For Google it holds the OAuth client and a refresh token whose Ads scope could also change the Ads account, so it offers only read-only calls: Search Console's sites, performance query, and URL inspection, and Google Ads' accessible accounts, query, keyword ideas, and historical metrics.

## Who allows what

- **One call at a time, by default.** A paid call answers `402` with an approval link and pushes it to the owner's phone. The owner opens it and approves with a passkey (Touch ID, Face ID); the agent reruns the same request and it runs once. A denied request stays denied.
- **A whole autonomous run.** When an autonomous run that needs paid calls or a user-only command starts, autorun asks the gateway for a grant: the most the run may spend and which calls that counts, and the exact commands only the owner may allow, such as the deploy that publishes the work. The owner sees all of it on the grant's page, beside the price of each call, and allows or declines it as a whole; the gateway stores it with the request, so nothing can change it afterwards. Autorun's hooks let an allowed command through only while the grant is active and only exactly as written. One passkey approval lets that run's calls go through without asking, up to that amount, until the run ends: `done`, `stop`, or the owner leaving autonomous mode ends it, and so can the owner on the admin page. There is no time limit. The run proves it is the run with a run token, which only works once the owner allowed it.

A machine token can only ask, so an agent that reads it gains nothing. Approving needs the owner's passkey with user verification, which nothing on the machine can produce: an agent that drives the browser can click buttons, but not press Touch ID. For the same reason, adding a passkey needs an existing one, so nothing that drives the browser can enroll a virtual authenticator of its own. A grant's amount is stored when the run asks, and an approval carries no amount, so a page edited afterwards cannot change what was allowed.

The gateway cannot tell an interactive session from an autonomous one by what an agent says, so the mode is the owner's own act: a run spends without asking only after the owner allowed that run.

## How a call runs

1. The skill sends one task to `POST /v1/<dataforseo or google>/<operation>` with the machine token (`Authorization: Bearer sg_...`) and, inside a run the owner allowed, the run token (`X-Skills-Run: sr_...`).
2. The gateway rejects any field, size, or operation outside the menu (`GET /v1/operations` lists it), then prices the call from its own table.
3. If the owner approved this exact request, or the run's grant has room for its price, the gateway reserves the price in the ledger (a Durable Object, so parallel calls cannot overspend), calls DataForSEO with the credentials only it holds, and charges what DataForSEO reports.
4. Otherwise it answers `402` with the approval link.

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
| `GOOGLE_ADS_VERSION` | Optional: the Google Ads API version, such as `v26`, when Google sunsets the gateway's default |
| `NTFY_TOPIC` | A long random topic name; subscribe to it in the ntfy app to get approval pushes |
| `TIMEZONE` | The IANA zone the admin page counts days in, such as `Asia/Taipei` (default UTC) |
| `ACCESS_TEAM_DOMAIN` | Your Zero Trust team domain, such as `myteam.cloudflareaccess.com` |
| `ACCESS_AUD` | The Access application's Audience (AUD) tag |
| `ADMIN_EMAILS` | The emails allowed to approve and administer, comma-separated |

**Cloudflare Access.** In the Cloudflare dashboard, open Zero Trust, then Access, Applications, and add a self-hosted application. Give it two destinations on the Worker's hostname (switch to custom input for a `workers.dev` host), one with the path `admin` and one with the path `approve`, and an Allow policy that includes your email. Leave `/v1` unprotected: machines reach it with their tokens. Copy the application's AUD tag and your team domain into the secrets above. The Worker verifies the Access token itself too.

**Passkey.** Open `/admin` and register this device's passkey. The first one needs only the Access sign-in; every later one, such as your phone's, needs one you already have.

**Machines.** On `/admin`, create one token per machine, then connect the machine with `python3 <guard>/scripts/guard.py gateway connect --url <gateway> --token <token>`. It keeps them in `~/.agents/gateway/config.json`; a cloud sandbox gets `SKILLS_GATEWAY_URL` and `SKILLS_GATEWAY_TOKEN` instead, and its run token as `SKILLS_RUN_TOKEN`. Remove `DATAFORSEO_LOGIN` and `DATAFORSEO_PASSWORD` from every machine.

Also set a daily spending limit in DataForSEO's own dashboard. It is the only limit that holds even if the gateway were wrong.

## Telemetry

`POST /otlp/v1/logs` takes OpenTelemetry logs as http/json from a machine token: the `telemetry` skill's hook events, which carry the session's running token totals, or any other OTLP log source. Each record becomes one row of the `events` table in the D1 database `skills-telemetry`, with the common names and numbers in columns (event, session, agent, tool, skill, model, cost, tokens, duration, success) and the rest in `attrs`. Text attributes whose names suggest content (prompts, commands, inputs, outputs, emails) are dropped, so the table holds names and numbers only.

Create the database once, then put its id in `wrangler.jsonc` and apply the schema:

```
npx wrangler d1 create skills-telemetry
npx wrangler d1 migrations apply skills-telemetry --remote
```

Every call the gateway makes to DataForSEO or Google adds a `gateway.call` row too: the operation as `tool`, its actual cost (or the estimate when the provider reports none, and 0 for a failed or free call), its duration, its outcome, and the agent session the client named in `X-Skills-Agent` and `X-Skills-Session`, so a session's agent work and its paid calls join on the session id.

Read it with `npx wrangler d1 execute skills-telemetry --remote --command "SELECT ..."`.

## Adding an operation

Add it to `src/operations.ts`: the provider path, the fields it accepts with their checks, and the price as an upper bound. Then map the provider path to the operation name in `seo-data`'s `GATEWAY_OPERATIONS`, and add a test.

## Changing the ledger

A deploy reaches the Worker at once, but the Durable Object can keep running the old code for a few minutes. Keep every change between them compatible both ways: add fields and columns, read a missing one as its default, and migrate the table in the Ledger's constructor with a guarded `ALTER TABLE`.

## Known limits

- An agent on a machine with Cloudflare deploy rights (`wrangler login`) could deploy a different gateway. Keep deploy rights off machines where agents run, or deploy from CI.
- On one machine, every agent session can read an allowed run's token while the run lasts, so during a run the cap the owner set is what bounds it. A cloud sandbox per run isolates the token to that run.
