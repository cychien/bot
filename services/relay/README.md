# Land relay

A Cloudflare Worker that receives the GitHub App's webhooks and does, in real time, the part of landing that needs no agent: it keeps a stack rebased, keeps the owner asked for review, and keeps the one merge request on the frontier. What needs an agent (a red check, a conflict GitHub cannot rebase, a review comment, and a merge the session that landed it may wait on) it puts in an inbox, which a land runner reads: the owner's laptop in phase 1, the project's Sprite in phase 2.

The relay routes deliveries by webhook signature. Bucky events go to Gateway for account and bot authorization. Only events signed by the separate private land App enter the legacy queue. Gateway holds the GitHub tokens and checks each machine's token over the `GATEWAY` service binding. The legacy inbox wakes runners through `CHAT`.

## How it divides the work

| File | What it owns |
| --- | --- |
| `src/webhook.ts` | Verifying a delivery and reading which pull request, commit, or branch it names. No decision. |
| `src/hub.ts` | `RepoHub`, one Durable Object per repository. A delivery only marks what to read again; the alarm is the one loop that reads GitHub and acts. |
| `src/drive.ts` | The rule, and its one home: which agentless actions a landing needs now. `land.py next` never arms, merges, or rebases a stack on GitHub. Its cases are `test/fixtures/drive_cases.json`. |
| `src/github.ts` | One read that gives every landing of a repository, and one `apply` per action. |
| `src/inbox.ts` | `Inbox`, the queue of pull requests that need an agent: one item per pull request, leased to a runner that names its repositories. Its alarm tells chat again when a released item or an expired lease comes due. |

The relay never decides whether an approval counts (it reads the `land/policy` check) or what an agent should do (`land.py next` decides, on the runner).

## Set up

From this folder, with Node 22 or newer, after the gateway and chat are deployed:

```
npm ci
npm test
npx wrangler deploy
npx wrangler secret put GITHUB_WEBHOOK_SECRET
```

Set the Bucky GitHub App's webhook URL to `https://<relay>/github/webhook` with the same secret.

If you still run the original private land App, use the same endpoint with its own secret. Store it with `npx wrangler secret put LAND_GITHUB_WEBHOOK_SECRET` and set its [separate App credentials](../gateway/README.md#github-tokens-for-land) on Gateway. Reusing one secret for both Apps disables webhook processing.

For Coding, subscribe to pull requests, pull request reviews, pull request review comments, issue comments, checks (runs and suites), workflow runs, commit statuses and pushes. The relay forwards signed events to the account Gateway. Coding tracks PRs published by a connected bot, separately from the land runner.
