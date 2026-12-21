---
name: land-setup
description: Make a GitHub repository landable from a bot's Sprite in one step - clone it, write the CI that tests every pull request and the deploy that ships every merge, prove both run, then put land's merge gate on it as the land App. Use only when the owner types /land-setup <owner>/<name> in the chat client.
disable-model-invocation: true
---

# Land setup

The owner typed `/land-setup <owner>/<name>` in the chat client. That message, which only the chat service sees, lets this
bot set that repository up for one hour: the gateway hands this machine one setup token for it while it has no gate,
and stores deploy credentials as its secrets without showing them. After this, every change to the repository lands the
way the `land` skill lands it: a pull request, its CI, and auto-merge on green.

`LAND` means `python3 ../land/scripts/land.py`.

## Steps

1. **Take the repository.** The argument is `<owner>/<name>`; anything else, answer with the exact form and stop. Clone it
   to `~/work/<name>` with `git clone bucky://github.com/<owner>/<name>.git` for authenticated work through the gateway, or
   bring an existing clone to the default branch's tip. When the clone fails because the land App is not installed,
   give the owner the install link the error names and stop: that is the one step only they can take.
2. **Learn how it is built.** Read the manifests, lockfiles, the existing `.github/workflows/`, and the README for the
   install, test, lint, typecheck, and build commands, and for where it deploys (`wrangler.json*` or `wrangler.toml`:
   Cloudflare).
3. **Write the CI.** When no workflow already runs those commands on `pull_request`, write `.github/workflows/ci.yml`:
   - triggered on `pull_request` and on `push` to the default branch, with no `paths` or `branches` filter, because a
     required check that skips never reports and blocks every pull request;
   - `permissions: contents: read`, actions only from `actions/*`, the runtime version the repository pins;
   - one job per concern (`test`, `lint`, `typecheck`, `build`), each a short stable name, because each becomes a
     required check by that name.
   Run every command on this Sprite from a clean install. A command that fails on the default branch as it stands stays
   out of the CI, and the report says which and why: a check red from the start would block every pull request.
4. **Write the deploy.** When the repository deploys to Cloudflare, write `.github/workflows/deploy.yml`: on `push` to
   the default branch only (never `pull_request`, which must not reach the secrets), `permissions: contents: read`, a
   `concurrency` group that does not cancel, the build step the repository needs, then `npx wrangler deploy` with
   `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from `secrets`. Deploy anywhere else is left out; the report names
   what it would need.
5. **Commit.** One commit on the default branch, `ci: test every pull request and deploy every merge` (or the half you
   wrote). Nothing is pushed by hand.
6. **Set it up.** From the clone, run
   `LAND setup --repo <owner>/<name> --as-app --apply --check <job> [--check <job> ...] [--deploy cloudflare]`, with one
   `--check` per CI job as GitHub names it (`<job name>`, or `<job name> (<matrix value>)` for a matrix), and
   `--deploy cloudflare` when step 4 wrote a deploy. It stores the deploy secrets first, pushes your commit as a
   fast-forward, then puts the gate on: the ruleset, squash-only auto-merge, the labels, and `land/policy`. Last, it adds
   the repository to this Sprite's land runner, so the Desk sends it the repository's land work. When it
   refuses, fix what it names and run it again within the hour; past the hour, ask the owner to type the command again.
   A repository that is gated already is refused: a change to its gate is a pull request the owner reviews.
7. **Watch the first run.** Read the runs your push started with a read token from the gateway:
   `GH_TOKEN=$(printf 'protocol=https\nhost=github.com\npath=<owner>/<name>.git\n' | LAND credential get | sed -n 's/^password=//p') gh run list -R <owner>/<name>`,
   and `gh run watch` each until it finishes. Fix a red one with a normal landing: commit on a branch and `LAND next`.

## Reply

In a few lines: the checks every pull request now must pass, where a merge deploys (or why it does not), anything left
out of CI and why, and that from now on the owner asks for a change and says `/land`.
