---
name: make-preview
description: "Give a repository a preview for each pull request that asks for one: a service per target on the project's Sprite, booted from the pull request's own tree in a jail, seeded through the app's own code, opened in a real browser by land, linked and photographed on the pull request, and taken down when it closes. Writes the app's side (preview flag, boot-time environment check, seed, sign-in route, health route) and `.preview/app.json`, migrates a repository off Fly previews, and proves the preview with screenshots before anything is committed. Use for /make-preview, to set a repository's previews up or move them off Fly, or to bring `.preview/` current; run once per repository, daily use needs no skill."
disable-model-invocation: true
---

# Make preview

**A preview that is right today and wrong after the next feature is worse than none.** So this playbook leaves the repository with a declaration of what its preview needs, kept beside the code, and a `preview/boot` check that fails in the pull request that breaks it.

`MAKE` means `python3 <this skill's folder>/scripts/install.py`. A person types it as `skit make-preview`. Paths like `../how/SKILL.md` point to skills installed beside this one. Run it on the project's Sprite (`ssh project-<name>`), where the previews boot: `keys` and `prove` work only there.

Whatever a script can guarantee is the script's job. Land boots, photographs, comments, and takes down every preview without you. You judge what no script can: what this app needs to boot, what its seed should hold, which pages prove a feature, and whether a screenshot shows a working page.

Open a todolist whose first items are the steps below, copied in verbatim, before any task-specific todos. The `guard` skill's `todo from make-preview` does this; without guard, use your agent's todo tool. A step you choose not to do stays in the list with a one-line `skip: <reason>`.

1. Run `MAKE status` and read `assets/repository/.preview/README.md`, the contract between an app and its preview. `status` prints what the repository lacks, in order; when it prints nothing, the previews are set up and current, and you are done. Previews need the land gate first: without it, give the owner `skit land setup`, their command, and stop.
2. Ground the app with the **how** skill (`../how/SKILL.md`): how each deployable installs and starts and what must be up before it serves, every environment variable it reads and where it validates them, how a user signs in, how migrations run, and which third-party services it calls. Mandatory, because a preview built on a guess about the boot order fails on the first real pull request.
3. Settle what only the owner knows: for each third-party service, whether a preview gets a test-mode key or runs with it switched off. Ask the owner in this conversation, all at once. In an autonomous run, route it instead through the `autorun` skill's `ask --kind direction` with your pick (every service off).
4. Run `MAKE write [--key <NAME> ...]`. It deletes what Fly previews needed (the `land-preview` workflow, `.preview/control/`, the Dockerfile and Caddyfile), turns a version 1 `.preview/app.json` into version 2 or scaffolds one, writes `.preview/README.md` and the AGENTS.md rule, and for each test key a `NAME=` line in `.env.preview.example`, and ignores `.env.preview`: replace the comment above each line with where the owner gets that service's test-mode value (the dashboard page, the setting to pick).
5. Write the app's side of the contract in the app's own code and conventions, with its own tests: the preview flag and the refusal to boot with it in production, the environment schema checked at boot, the health route, the public origin read from `PREVIEW_ORIGIN`, the sign-in route `<sign_in_path>?next=<path>` that exists only under the flag (a test proves it creates no session without it), the labels that say a service is off, and a Vite server's `allowedHosts`.
6. Write the seed: one entry point that fills an empty database through the app's typed code, a base seed with the review account, and one scenario for each feature that shows nothing without data of its own. Never production data.
7. Fill `.preview/app.json` per the README, replacing every `<...>` placeholder: each target's `install`, its `prepare`, `seed`, and `serve` stages, health and sign-in paths, environment, and scenarios.
8. Prove it. When `.env.preview.example` lists keys, fill `.env.preview` with test values and run `MAKE keys`. Stage everything and run `MAKE prove --shot <path> [<selector>]` (with `--signed-out` for an auth page). It boots the staged tree as a throwaway preview on this Sprite through the same runtime land uses, photographs your shots and every scenario, prints each image's path, and takes the preview down. Then open every screenshot and judge it: the seeded page, signed in, with real-looking data, not an error page, a sign-in form, or an empty state. Mandatory, because nothing is committed before the preview was seen working. A failure names its stage and log; fix that stage and run it again.
9. Break it on purpose, once per kind of drift, and see `MAKE prove` fail with a reason an agent could act on: a variable the app reads with no value, a migration the seed does not fit, a service `prepare` does not start, a scenario page that throws. Revert each. A drift that passes is a hole in the app's side, usually a page that renders an error with status 200; close it there.
10. Commit on a branch: the app's side first, `.preview/` and the rule last, per the **open-pr** skill (`../open-pr/SKILL.md`).
11. Open the pull request with the `land` skill: `land next --title ... --body-file ... --no-preview "make-preview prove photographed this setup"`. A branch that deletes the `land-preview` workflow is pushed with the owner's own git, since GitHub refuses the bot a workflow change; `next` does that itself while the deletion is its only workflow change. Never push it yourself. The pull request waits for the owner's approval on GitHub, because it changes a gate path, then merges on green. Once `.preview/app.json` version 2 is on the default branch, previews are on: `land/policy` reads the land App's `preview/boot` for every pull request that asks for shots.
12. Tell the owner how to give the test keys, when `.env.preview.example` lists any: copy it to `.env.preview` on the project's Sprite, fill each value, and run `skit make-preview keys`. Until then each service runs switched off, which the preview's comment names.

## Running it again

The setup can fall behind the app between previews: a variable, service, migration, or page an earlier pull request added without updating `.preview/`. A rerun brings it back:

1. `MAKE status` lists what is missing or stale.
2. Stage the tree and run `MAKE prove` once, and read where it fails: the failing stage names what fell behind. Ground what changed since the setup with the **how** skill when the failure does not say.
3. Fix the app's side, the seed, and `.preview/app.json` for what step 2 found.
4. Steps 8 to 12 follow. A run where status lists nothing and the proof passes changes nothing.

## What daily use looks like

Nobody runs this skill for a feature. A pull request that needs a new variable, service, or scenario changes `.preview/app.json` and the seed itself, told to by the rule `write` put in AGENTS.md and held to it by `preview/boot`. The agent landing it asks the `land` skill for the owner's review and a preview with `--shot` when a design or content change matters, or skips both with `--no-preview`; when a boot fails because the setup fell behind, `/make-preview` brings it up to date.
