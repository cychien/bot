# skills

Agent skills that work in Claude Code, Codex, Cursor, Gemini CLI, GitHub Copilot, and any other agent that reads the [Agent Skills](https://agentskills.io) format. Each lives at `skills/<category>/<name>/SKILL.md`.

**[switchboard](./skills/switchboard/)**

- [justin-do](./skills/switchboard/justin-do/) - take any task, decide whether it runs autonomously or interactively, and route it to its category's switchboard. Holds what every category shares.

**[eng](./skills/eng/)** - software engineering

- [eng-do](./skills/eng/eng-do/) - the engineering switchboard: routes engineering work to its playbook
- [principles](./skills/eng/principles/) - the engineering principles playbooks read before they design or build
- [code-comments](./skills/eng/code-comments/) - how code is commented in every file a playbook produces
- [plan-feature](./skills/eng/plan-feature/) - plan a big or vague feature: requirements and what proves them, the riskiest unknowns settled, one living spec and a skeleton, phases
- [feature](./skills/eng/feature/) - build big new or changed behavior: settle what proves it, design, build with its tests, run it where users meet it and from a fresh install, a cross-family review and one fix review, open a PR; builds every phase of a plan-feature plan in one session, one stacked PR per phase
- [quick-feature](./skills/eng/quick-feature/) - build a small change about as fast as asking an agent: do it yourself, test it, run it once, open a PR; no design step or review
- [bug-fix](./skills/eng/bug-fix/) - fix a bug: reproduce on main, find the root cause from runtime evidence, review the fix before one e2e run, land the failing repro before the fix
- [perf-issue](./skills/eng/perf-issue/) - fix a slowness against a vetted baseline, cheapest performance mantra first
- [hillclimb](./skills/eng/hillclimb/) - improve one metric against a target: frozen harness, keep or revert, decision log
- [open-pr](./skills/eng/open-pr/) - open PRs as small ordered commits with a one-minute description, failing checks on top and a `do not merge` label
- [how](./skills/eng/how/) - explain how a subsystem works, and test a verification plan's premises against the code
- [why](./skills/eng/why/) - find the rationale behind code from history, tickets, docs, and chat
- [architect](./skills/eng/architect/) - design types and module structure across several models and deliver a skeleton patch that typechecks
- [prototype](./skills/eng/prototype/) - settle a design or behavioral decision with throwaway variants observed on the real surface
- [interrogate](./skills/eng/interrogate/) - adversarial review of changes by several models
- [verify](./skills/eng/verify/) - prove a change works: a plan of checkable predicates, scripts dry-run on the base, a review before one e2e run by an independent verifier, an evidence audit
- [create-verification-skill](./skills/eng/create-verification-skill/) - generate a project-local `verify-<app>` skill that launches and drives the app
- [maintain-verification-skill](./skills/eng/maintain-verification-skill/) - keep a verification skill and its feature map honest as the app changes
- [benchmark-checklist](./skills/eng/benchmark-checklist/) - vet a performance number before you report or act on it, measured on read-only production when available
- [blast-radius](./skills/eng/blast-radius/) - find what a change breaks beyond its diff, and prove the fact it is safe because of
- [no-comments](./skills/eng/no-comments/) - strip comments that should be code
- [technical-writing](./skills/eng/technical-writing/) - the standard for docs, PR descriptions, and commit messages

**[writing](./skills/writing/)**

- [writing-do](./skills/writing/writing-do/) - the writing switchboard
- [rewrite](./skills/writing/rewrite/) - rewrite a draft so it is clear, succinct, and worth reading to the end
- [feynman](./skills/writing/feynman/) - learn a topic, then outline an article to write about it yourself

**[everyday](./skills/everyday/)** - general skills, often called by other skills

- [everyday-do](./skills/everyday/everyday-do/) - the switchboard for tasks that belong to no other category
- [reply](./skills/everyday/reply/) - how to write the reply at the end of a task
- [teach](./skills/everyday/teach/) - explain a body of work plainly so a person actually understands it
- [unslop](./skills/everyday/unslop/) - cut AI tells from writing

**[orchestrator](./skills/orchestrator/)** - coordinating multiple agents across a task

- [orchestrator-do](./skills/orchestrator/orchestrator-do/) - the orchestration switchboard: model roles, the model config, and orchestration playbooks
- [setup-orchestrator](./skills/orchestrator/setup-orchestrator/) - choose the agent, model, and effort for each role from the user's subscriptions
- [update-orchestrator](./skills/orchestrator/update-orchestrator/) - move the model config onto newly released models, keeping subscriptions and role shape
- [salvo](./skills/orchestrator/salvo/) - run one task on several models in parallel
- [arena](./skills/orchestrator/arena/) - several candidates at one task, a cross-judge, then pick a base and graft
- [guard](./skills/orchestrator/guard/) - hard rules that enforce skill conventions through hooks: ordered playbook steps with read tokens and gates, short hand-backs, a watchdog that asks about silent background jobs, usage-limit fallback, a spend gate that leaves every paid call to the user, no em dash, PR rules
- [autorun](./skills/orchestrator/autorun/) - autonomous mode: keep an agent working until the task is verifiably done, enforced by hooks

**[seo](./skills/seo/)** - search engine optimization, every number from a live API and every paid or publishing step approved by the user

- [seo-data](./skills/seo/seo-data/) - the shared data layer: account credentials, Search Console, Google Ads, DataForSEO, and autocomplete fetches saved in the project's `.seo/`, behind guard's spend gate
- [seo-site](./skills/seo/seo-site/) - a site's SEO profile: `.seo/site.md` (business, product facts, voice, proof, house rules, how pages are built and published) and the page inventory
- [keyword-research](./skills/seo/keyword-research/) - find, measure, cluster, and prioritize the keywords a site should target, refreshed in place and checked against the saved API responses
- [seo-brief](./skills/seo/seo-brief/) - plan one page: create or optimize, the live top 10, the brief and results-page analysis, the user's approval
- [seo-write](./skills/seo/seo-write/) - write the page in the project from its approved brief, with brand facts, real images, internal links, and a diff gate
- [seo-tech-check](./skills/seo/seo-tech-check/) - what Google receives: raw HTML, canonical, hreflang, structured data, sitemap, inbound links, index status
- [seo-review](./skills/seo/seo-review/) - an independent editor review in a fresh session, with evidence-based defects and a two-round repair limit
- [seo-page](./skills/seo/seo-page/) - one page end to end: brief, write, check, review, repair, publish with approval, follow-ups
- [seo-monitor](./skills/seo/seo-monitor/) - the weekly Search Console review: lost rankings against lost clicks, new top-10 queries, follow-ups, actions

**[skill-master](./skills/skill-master/)** - authoring and improving skills

- [skill-master-do](./skills/skill-master/skill-master-do/) - the skill-authoring switchboard
- [create-skill](./skills/skill-master/create-skill/) - create a new skill or improve an existing one
- [eval-skill](./skills/skill-master/eval-skill/) - test whether a skill changes agent behavior with a blind experiment
- [reflect](./skills/skill-master/reflect/) - turn a finished session into approved skill edits, plus a backlog of rules that need a hard check

## Install

```
npx skills add cychien/skills -g --skill '*'
```

This installs every skill for each agent it finds on your machine. Install the whole set, because some skills load others (`feynman` loads `teach`, `eval-skill` drives `salvo`, `justin-do` loads each category's switchboard, and those load their category's skills). Drop `-g` to install into the current project instead.

`autorun` also needs its hooks registered once per machine (they also run `guard`'s rules): `python3 ~/.agents/skills/autorun/scripts/autorun.py install` (the path of wherever the skill was installed).

## Update

Rerun the install command. It updates every skill and adds new ones. `npx skills update -g` updates installed skills only.

## Authoring

Installers drop the category folder, so:

- Skill names are unique across categories.
- A skill reaches an auto-invocable skill by name ("load the `teach` skill"). It reaches a manual-only skill, which agents cannot see, by its path beside it once installed ("read `../how/SKILL.md`").
- A manual-only skill also needs `agents/openai.yaml` setting `policy.allow_implicit_invocation: false`, so Codex treats it as manual-only too.

`python3 scripts/validate.py` checks all of this, and `python3 -m unittest discover -s tests` runs the script tests. Both run in CI.
