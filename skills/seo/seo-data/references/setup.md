# Connecting the data sources

Walk the user through the section for each missing source, in their language. An autonomous run never does this: it lists each missing source and its `connect` command in its final report and carries on with the sources that work. The user runs every `connect` command, with a `!` prefix in Claude Code, because the commands prompt for secrets or open a browser. Credentials are saved to `.env` in this skill's folder, beside `.env.example`, or with `--project` to the project's `.seo/.env`. Both are git-ignored and mode 600, so they survive a new session; `SEO_ENV_FILE` points the skill's file elsewhere and `doctor` prints the files in use. To fill one by hand instead, copy `.env.example` and fill in the values. A shell variable of the same name (`DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD`, `SEO_GOOGLE_CLIENT_ID`, `SEO_GOOGLE_CLIENT_SECRET`, `SEO_GOOGLE_REFRESH_TOKEN`, `SEO_GOOGLE_ADS_CUSTOMER_ID`, `SEO_GOOGLE_ADS_LOGIN_CUSTOMER_ID`) overrides both.

## DataForSEO (required)

It supplies keyword ideas, difficulty, intent, competitor keywords, live SERPs, and the second Google Ads volume reading. It is pay as you go.

1. Register at https://app.dataforseo.com/register. A new account gets $1 of trial credit, which covers a small test run. Top up at least $50 for real work.
2. Complete the account verification the dashboard asks for. Until it is done, every data call fails with status 40104; for a few minutes after, some calls still do, and rerunning them succeeds.
3. Open API Access in the dashboard and copy the API login and API password. The API password is generated and differs from the account password.
4. Run `python3 <skill folder>/scripts/seo_data.py connect dataforseo`. In a terminal it prompts for both. Through Claude Code's `!` prefix, which has no terminal to prompt in, it creates the config file readable only by the user and names it: the user fills in both values there, never in the conversation, and reruns the command. Either way it checks them by reading the balance.

## Google Ads API (optional, recommended)

It supplies the volume of record straight from Google's keyword planner, and keyword ideas. It is free.

1. In Google Cloud (https://console.cloud.google.com), create or pick a project and enable the Google Ads API under APIs & Services, Library.
2. Configure the OAuth consent screen. With a Google Workspace account, choose Internal. Otherwise choose External and publish the app to In production, because apps left in Testing get refresh tokens that expire after 7 days.
3. Create credentials: OAuth client ID, application type Desktop app. Download the JSON file.
4. Request Basic access to the Google Ads API for this project. It requires brand verification of the project. Explorer access, which Google grants automatically, cannot call the keyword planner. Since September 9, 2026, access belongs to the Cloud project and no developer token is needed. Until approval, calls fail with `CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION`; for a while after it, some still do, and rerunning them succeeds.
5. Have a Google Ads account the authorizing Google user can open. A manager account works. Note its 10-digit customer ID, shown at the top of the Google Ads UI.

## Google Search Console (optional, recommended)

It supplies the site's real queries, clicks, impressions, positions, and ranking pages. It is free, and it shares the OAuth client with Google Ads.

1. In the same Cloud project, enable the Google Search Console API. URL inspection uses the same API and scope.
2. Make sure the Google user who will authorize has access to the site's property in Search Console.

## Connect Google

Run `python3 <skill folder>/scripts/seo_data.py connect google --customer-id <Ads customer ID>`. It reads the newest `~/Downloads/client_secret_*.json`; pass `--client-secret <path>` for a file elsewhere, and never paste the file's contents into the conversation. Add `--login-customer-id <manager ID>` when access to the Ads account goes through a manager account. Leave out `--customer-id` to connect only Search Console. It prints the consent URL and tries to open it in the browser. Google warns that the app is unverified, because it is the user's own unreviewed app: choose Advanced, then continue to the project. After consent to both scopes, the browser lands on `127.0.0.1` and the command runs `doctor`.

`doctor` reports `google_ads error ... CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION` until Google approves step 4; Search Console works in the meantime.

With a skills gateway, Google's credentials belong on the gateway, not this machine, because the refresh token's Ads scope can also change the Ads account. After `connect google`, the user stores the three values as the gateway's secrets, from the gateway's folder: `npx wrangler secret put GOOGLE_CLIENT_ID`, then `GOOGLE_CLIENT_SECRET` and `GOOGLE_REFRESH_TOKEN`, each pasted from the `.env` `connect google` wrote (`SEO_GOOGLE_CLIENT_ID`, `SEO_GOOGLE_CLIENT_SECRET`, `SEO_GOOGLE_REFRESH_TOKEN`), and then deletes those three lines from the `.env`. The customer ids stay. `doctor` warns while any of the three is still on this machine.
