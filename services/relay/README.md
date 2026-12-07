# Land relay

A Cloudflare Worker that receives the GitHub App's webhooks and does, in real time, the part of landing that needs no agent: it keeps a stack rebased, keeps the owner asked for review, and keeps the one merge request on the frontier. What needs an agent (a red check, a conflict GitHub cannot rebase, a review comment) it puts in an inbox, which a land runner reads: the owner's laptop in phase 1, the project's Sprite in phase 2.

It holds one secret, the webhook secret. GitHub tokens and the check of a machine's token are the gateway's, asked over a service binding (`GATEWAY`, the gateway's `GatewayRpc` entrypoint). Whenever a repository has inbox work a runner could take now, it tells chat over another (`CHAT`, chat's `ChatRpc`), whose Desk wakes the Sprite holding that repository in phase 2.

## How it divides the work

| File | What it owns |
| --- | --- |
| `src/webhook.ts` | Verifying a delivery and reading which pull request, commit, or branch it names. No decision. |
| `src/hub.ts` | `RepoHub`, one Durable Object per repository. A delivery only marks what to read again; the alarm is the one loop that reads GitHub and acts. It also offers the inbox each closed bot pull request whose preview is still up, from a `closed` delivery and a daily sweep of the 50 most recently closed, so a runner takes the preview down. |
| `src/preview.ts` | `previewLive`, the relay's reader of a pull request's `## Preview` mark, held with land's `policy.preview_mark` to `test/fixtures/preview_marks.json`. |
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

Then set the GitHub App's webhook URL to `https://<relay>/github/webhook` with the same secret.
