---
name: make-preview
description: "Give a repository a preview for each pull request that asks for one: a Fly app per target built from the pull request's own tree, seeded through the app's own code, opened in a real browser by the required `preview/boot` check, linked and photographed on the pull request, and destroyed when it closes. Writes the app's side (preview flag, boot-time environment check, seed, sign-in route, health route), vendors the workflow and its control scripts, and proves the preview with screenshots before anything is committed. Use for /make-preview, to set a repository's previews up, or to update its vendored files; run once per repository, daily use needs no skill."
disable-model-invocation: true
---

# Make preview

**A preview that is right today and wrong after the next feature is worse than none.** So this playbook leaves the repository with a declaration of what its preview needs, kept beside the code, and a required check that fails in the pull request that breaks it.

`MAKE` means `python3 <this skill's folder>/scripts/install.py`. A person types it as `skit make-preview`. Paths like `../how/SKILL.md` point to skills installed beside this one.

Steps 5 and 6 are skipped for a static site: its target sets `boot` and `sign_in_path` to null.

Whatever a script can guarantee is the script's job. `MAKE vendor` writes the workflow and `.preview/control/`, and they deploy, wait, photograph, comment, and destroy without you. You judge what no script can: what this app needs to boot, what its seed should hold, which pages prove a feature, and whether a screenshot shows a working page.

Open a todolist whose first items are the steps below, copied in verbatim, before any task-specific todos. The `guard` skill's `todo from make-preview` does this; without guard, use your agent's todo tool. A step you choose not to do stays in the list with a one-line `skip: <reason>`.

1. Run `MAKE status` and read `assets/repository/.preview/README.md`, the contract between an app and its preview. `status` prints what the repository lacks, in order; when it prints nothing, the previews are installed and current, and you are done. When the repository has no land gate, say so first: without it a pull request could change the control scripts that hold the Fly token, so `status` refuses to go on.
2. Ground the app with the **how** skill (`../how/SKILL.md`): how each deployable builds and starts and what must be up before it serves, every environment variable it reads and where it validates them, how a user signs in, how migrations run, which third-party services it calls, and where production pins the versions of the services it runs. Mandatory, because a preview built on a guess about the boot order fails on the first real pull request.
3. Settle what only the owner knows: the app name prefix, the Fly organization that holds previews (one for every repository, apart from production), the region, and for each third-party service whether a preview gets a test-mode key or runs with it switched off. In an autonomous run, route these through the `autorun` skill's `ask --kind direction` with your pick (the repository's name, the organization another repository's `.preview/control/repository.json` names, every service off).
4. Run `MAKE vendor --name <prefix> --org <org> [--region <r>] [--key <NAME> ...]`. Do not edit what it writes under `.preview/control/` or the workflow.
5. Write the app's side of the contract in the app's own code and conventions, with its own tests: the preview flag and the refusal to boot with it in production, the environment schema checked at boot, the health route that reports `PREVIEW_REVISION`, the `noindex` header, the public origin read from `PREVIEW_ORIGIN`, the sign-in route `<sign_in_path>?next=<path>` that exists only under the flag (a test proves it creates no session without it), and the labels that say a service is off.
6. Write the seed: one entry point that fills an empty database through the app's typed code, a base seed with the review account, and one scenario for each feature that shows nothing without data of its own. Never production data.
7. Write each target's Dockerfile and `.preview/app.json` per the README: three layers (runtime, dependencies keyed by the lockfile, source), the repository's own scripts, service versions read through `pins` from the production pin. A static site sets `boot` and `sign_in_path` to null; an app with its services in one container gives `prepare`, `seed`, and `serve`.
8. Stage everything and run `MAKE prove --shot <path> [<selector>]` (with `--signed-out` for an auth page) with `FLY_API_TOKEN` set to a token of the previews organization (else flyctl's own login), `PREVIEW_TEST_VALUES` set to the JSON of the test keys when `app.json` names any, and `PREVIEW_BROWSER_PYTHON` set to a Python with `.preview/control/requirements-browser.txt` installed and `playwright install chromium` run. It releases the staged tree to throwaway apps with the workflow's own code and destroys them after. Then open every screenshot it prints and judge it: the seeded page, signed in, with real-looking data, not an error page, a sign-in form, or an empty state. Mandatory, because nothing is committed before the preview was seen working. A failure names its stage; fix that stage and run it again.
9. Break it on purpose, once per kind of drift, and see `MAKE prove` fail with a reason an agent could act on: a variable the app reads with no value, a migration the seed does not fit, a service `prepare` does not start, a scenario page that throws. Revert each. A drift that passes is a hole in the app's side, usually a page that renders an error with status 200; close it there.
10. Commit on a branch: the app's side first, the vendored files last, per the **open-pr** skill (`../open-pr/SKILL.md`).
11. Hand the branch to the owner with one line, `skit make-preview install --apply`: it refuses a test value shaped like a live key, then stores the Fly token and the test keys as repository secrets, pushes the branch, and opens the pull request with the owner's login, none of which the bot may do. Do not push it yourself.
12. Once that pull request merges, give the owner `skit make-preview configure-actions --apply`, which runs land setup to add `preview/boot` to the required checks. An older gate needs it twice: the first run updates the pasted policy and the refresh workflow, the second the config and the ruleset.

## Running it again

Previews deploy only for the pull requests that ask for one, so the setup can fall behind the app between deploys: a variable, service, migration, or page an earlier pull request added without updating `.preview/`. A rerun brings it back:

1. `MAKE status` lists what changed in this skill: newer control scripts or workflow, a test key `app.json` names that the repository does not hold.
2. `MAKE vendor` with no flags, which keeps the owner's answers and updates only the vendored files, then stage it and run `MAKE prove` before changing anything else, and read where it fails: its stage names what fell behind. Ground what changed since the setup with the **how** skill when the failure does not say.
3. Fix the app's side, the seed, and `.preview/app.json` for what step 2 found.
4. Steps 8 to 11 follow: prove the staged tree and judge every screenshot, break it once per kind of drift you fixed, commit, and hand the owner `install --apply`. A run where status lists nothing and the proof passes changes nothing.

## What daily use looks like

Nobody runs this skill for a feature. A pull request that needs a new variable, service, or scenario changes `.preview/app.json` and the seed itself, told to by the rule `vendor` put in AGENTS.md and held to it by `preview/boot`. The agent landing it asks the `land` skill for the owner's review and a preview with `--shot` when a design or content change matters, or skips both with `--no-preview`; when a deploy fails because the setup fell behind, `/make-preview` brings it up to date.
