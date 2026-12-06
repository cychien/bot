# skills

Agent skills that work in Claude Code, Codex, Cursor, Gemini CLI, GitHub Copilot, and any other agent that reads the [Agent Skills](https://agentskills.io) format. Each lives at `skills/<category>/<name>/SKILL.md`. Call a playbook by its name, as in `/bug-fix`; auto-invocable skills also load on their own when a task matches.

**[eng](./skills/eng/)** - software engineering

- [code-comments](./skills/eng/code-comments/) - how code is commented in every file a playbook produces
- [plan-feature](./skills/eng/plan-feature/) - plan a big or vague feature: requirements and what proves them, the riskiest unknowns settled, one living spec and a skeleton, phases
- [feature](./skills/eng/feature/) - build big new or changed behavior: settle what proves it, design, build with its tests, run it where users meet it and from a fresh install, a cross-family review and one fix review, then land it when the user asks; builds every phase of a plan-feature plan in one session, one pull request per phase, each landed before the next opens
- [quick-feature](./skills/eng/quick-feature/) - build a small, simple change about as fast as asking an agent: do it yourself, test it, run it once, land it when the user asks; no design step or review
- [bug-fix](./skills/eng/bug-fix/) - fix a bug: reproduce on main, find the root cause from runtime evidence, review the fix before one e2e run, land the failing repro before the fix
- [perf-issue](./skills/eng/perf-issue/) - fix a slowness against a vetted baseline, cheapest performance mantra first
- [hillclimb](./skills/eng/hillclimb/) - improve one metric against a target: frozen harness, keep or revert, decision log
- [open-pr](./skills/eng/open-pr/) - shape a pull request as small ordered commits with a one-minute description and failing checks on top, for the `land` skill to open and merge
- [how](./skills/eng/how/) - explain how a subsystem works, and test a verification plan's premises against the code
- [why](./skills/eng/why/) - find the rationale behind code from history, tickets, docs, and chat
- [architect](./skills/eng/architect/) - design types and module structure across several models and deliver a skeleton patch that typechecks
- [prototype](./skills/eng/prototype/) - settle a design or behavioral decision with throwaway variants observed on the real surface
- [interrogate](./skills/eng/interrogate/) - adversarial review of changes by several models
- [verify](./skills/eng/verify/) - prove a change works: a plan of checkable predicates, scripts dry-run on the base, a review before one e2e run by an independent verifier, an evidence audit
- [benchmark-checklist](./skills/eng/benchmark-checklist/) - vet a performance number before you report or act on it, measured on read-only production when available
- [blast-radius](./skills/eng/blast-radius/) - find what a change breaks beyond its diff, and prove the fact it is safe because of
- [no-comments](./skills/eng/no-comments/) - strip comments that should be code
- [technical-writing](./skills/eng/technical-writing/) - the standard for docs, PR descriptions, and commit messages

**[writing](./skills/writing/)**

- [rewrite](./skills/writing/rewrite/) - rewrite a draft so it is clear, succinct, and worth reading to the end

**[general](./skills/general/)** - general-purpose skills

- [teach](./skills/general/teach/) - explain a body of work plainly so a person actually understands it

**[seo](./skills/seo/)** - search engine optimization, every number from a live API and every paid or publishing step approved by the user

- [seo-data](./skills/seo/seo-data/) - the shared data layer: account credentials, Search Console, Google Ads, DataForSEO, and autocomplete fetches saved in the project's `.seo/`, behind guard's spend gate
- [seo-site](./skills/seo/seo-site/) - a site's SEO profile: `.seo/site.md` (business, product facts, voice, proof, house rules, how pages are built and published) and the page inventory
- [keyword-research](./skills/seo/keyword-research/) - find, measure, cluster, and prioritize the keywords a site should target, refreshed in place and checked against the saved API responses
- [seo-brief](./skills/seo/seo-brief/) - plan one page: create or optimize, the live top 10, the brief and results-page analysis, the user's approval
- [seo-write](./skills/seo/seo-write/) - write the page in the project from its approved brief, with brand facts, real images, internal links, and a diff gate
- [seo-tech-check](./skills/seo/seo-tech-check/) - what Google receives: raw HTML, canonical, hreflang, structured data, sitemap, inbound links, index status
- [seo-review](./skills/seo/seo-review/) - an independent editor review in a fresh session, with evidence-based defects and a two-round repair limit
- [seo-page](./skills/seo/seo-page/) - one page end to end: brief, write, check, review, repair, publish with approval (through a pull request the user reviews, where the repository lands that way), follow-ups
- [seo-monitor](./skills/seo/seo-monitor/) - the weekly Search Console review: lost rankings against lost clicks, new top-10 queries, follow-ups, actions

**[shared](./skills/shared/)** - what every skill builds on: the rules it runs under, enforced by hooks rather than prompts so an agent cannot skip them, running work on several models, which model fills each role, the principles skills design by, and how every skill writes for the user

- [guard](./skills/shared/guard/) - an agent works a skill's steps in order and cannot skip or close one without its proof or check script, every paid call (and every action only the user may approve, such as publishing) waits for the user's own approval through the spend gate, a silence sentinel over background work, usage-limit fallback, no em dash, and the PR rules
- [sentinel](./skills/shared/sentinel/) - wait in the background without spending tokens and wake the agent when it must act: a local job gone silent, CI finishing, a command's result changing
- [hook-runtime](./skills/shared/hook-runtime/) - the one hook registration per agent that runs every installed skill's hook rules, with install, check, and uninstall
- [autorun](./skills/shared/autorun/) - autonomous mode: an agent keeps working until the task is verifiably done and never waits for the user; a stronger model decides its questions, irreversible actions are left for the user, and the final report lists both, for when the user is away
- [land](./skills/shared/land/) - finished work goes from commit to merged pull request without the user: a bot opens the PR, GitHub's ruleset and auto-merge decide the merge, CI failures, conflicts, and review comments get two fix rounds, and design or content changes wait for the user's review with a preview link; until the user says commit, open a PR, merge, or ship, hooks keep an agent from pushing, opening a PR, or merging, and in a repository that has not run land's setup the work stays committed on a branch, whatever the user says
- [salvo](./skills/shared/salvo/) - run one task on several models in parallel
- [arena](./skills/shared/arena/) - several candidates at one task, a cross-judge, then pick a base and graft
- [setup-config](./skills/shared/setup-config/) - set up or update the agent, model, and effort for each role from the user's subscriptions, move them onto newly released models, and set the daily budget autonomous runs may spend
- [image-gen](./skills/shared/image-gen/) - generate illustrations, covers, and hero art through Codex's image_gen tool, briefed and judged like a visual designer
- [telemetry](./skills/shared/telemetry/) - every agent's hook events as names and numbers in the gateway's database, for reflect to learn from across sessions and machines
- [leftovers](./skills/shared/leftovers/) - find and stop the processes a session left running: servers, watchers, builds, and agent runs
- [principles](./skills/shared/principles/) - the engineering principles skills read before they design or build
- [reply](./skills/shared/reply/) - how to write the reply at the end of a task
- [unslop](./skills/shared/unslop/) - cut AI tells from writing

**[skill-master](./skills/skill-master/)** - authoring and improving skills

- [create-skill](./skills/skill-master/create-skill/) - create a new skill or improve an existing one
- [eval-skill](./skills/skill-master/eval-skill/) - test whether a skill changes agent behavior with a blind experiment
- [reflect](./skills/skill-master/reflect/) - read a finished session's timeline and fix the skills that cost it time, from repeated calls to polling

## Install

Install with `skit`, this repository's installer. It needs only `python3` (3.9+) and `git`:

```
curl -fsSL https://raw.githubusercontent.com/cychien/skills/main/install.py | python3 - seo
```

Name bundles (the folders above: `eng`, `seo`, `writing`, ...), single skills, or `all`. The `shared` bundle comes with every install, because the other skills build on it. skit puts the skills in `~/.agents/skills`, which Codex, Cursor, and Gemini CLI read, links each one into `~/.claude/skills` for Claude Code, and registers the hooks that `guard`, `autorun`, and `land` enforce their rules through. It installs for the agents it finds; `--agent claude --agent codex` picks them, and `--no-hooks` leaves every agent config alone. The command also puts `skit` in `~/.local/bin`. skit is the one command for everything in this repository: besides installing, it runs the commands skills ship in their `bin/` folders, such as `skit land setup` for the land skill's CLI.

## Update and check

```
skit install writing    # add a bundle or a skill
skit update             # fetch the newest skills: new ones arrive, changed ones update, deleted ones go
skit doctor             # what is broken, and the command that fixes it
skit list --available   # what is installed, and every bundle
skit remove writing     # remove a bundle or a skill selected by name
skit uninstall          # remove every skill, link, and hook skit installed
```

A skill you edit after installing keeps your edit through updates until the source changes that skill too; then `skit update` stops and names it, and `--force` backs up your edit before taking the source's version. skit never replaces a skill it did not install unless `--force` is given, and backs that up too.

To work on the skills themselves, install your working tree by link, so every edit is live: `python3 install.py --source . --link all`.

## Gateway for paid services

`services/gateway/` is a Cloudflare Worker that holds the credentials of paid services (DataForSEO today), so no agent ever holds them: skills ask it to run calls from a fixed menu, it prices each call itself, and runs it only when the owner approved that call with a passkey or allowed the autonomous run it belongs to, until that run ends. It also holds the private key of the `land` skill's GitHub App, and mints short-lived tokens for one repository at a time, with write access only to a repository behind land's merge gate. [services/gateway/README.md](./services/gateway/README.md) has the setup.

## Authoring

Installers drop the category folder, so:

- Skill names are unique across categories, and no skill shares its name with a category or is named `all`, so `skit install <name>` means one thing.
- A skill can count on the skills in its own category and in `shared`, the ones skit installs with it. A skill that skills in several categories rely on belongs in `shared`.
- A skill reaches an auto-invocable skill by name ("load the `teach` skill"). It reaches a manual-only skill, which agents cannot see, by its path beside it once installed ("read `../how/SKILL.md`").
- A manual-only skill also needs `agents/openai.yaml` setting `policy.allow_implicit_invocation: false`, so Codex treats it as manual-only too.

`python3 scripts/validate.py` checks all of this, and `python3 scripts/test.py` runs the script tests in parallel, one process per batch of a test class. Both run in CI.
