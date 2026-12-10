# Preview contract

The workflow runs the version of `control/` from the default branch. Changes in `app.json`, the Dockerfile, and the app's own scripts are inputs from the exact PR commit. `control/repository.json` belongs to the owner. The Fly organization is isolated from production. GitHub Actions uses Python 3 on Ubuntu and Playwright with Chrome for browser checks. The Fly image runs the app's native build and boot scripts, and has no Python requirement.

## App

- The Dockerfile delegates to the repository's own commands. Separate the runtime, the lockfile and workspace manifest dependency layer, and the source layer. Source builds run remotely with no secrets. Read each service version from the production pin in the same tree. Use the preview-specific node-server adapter when a Cloudflare binding has no Node equivalent.
- `app.json` declares one or more targets (an app, its website), each with its Dockerfile, build context, port, RAM, production pins, boot stages (`prepare`, `seed`, `serve`, or null for the image's own command), health, sign-in, env and scenarios. Each target gets its own Fly app per PR; the first is the default for a shot and the link. The control plane validates path, resource and key bounds. Every env value is literal seed/test data (`{"value": "..."}`), a reference to an allowlisted preview test key (`{"test_key": "NAME"}`, its value from the `PREVIEW_TEST_VALUES` secret), or explicitly off (`{"off": true}`, left unset). A pull request that adds a test key runs it off in its own preview, because the default branch's `repository.json` does not allow it until the pull request merges. The preview itself sets `PREVIEW=1`, `PREVIEW_REVISION`, `PREVIEW_ORIGIN` (the target's own `https://` origin, the app's public origin), and `PORT`; `app.json` may not set them. The app validates the complete configuration before boot and rejects preview mode in production. Each off integration is labelled on the affected UI. Public pages and responses carry `noindex`; use no real account, customer secret, or production storage.
- Start the local services, migrate, apply the base seed and each declared scenario through typed app code, and then serve. Each scenario has a unique name and its own same-origin page. Migrate and seed fresh storage for each deployment generation. Fail startup if any required seed fails. Persist a successful generation marker only within that Machine's root filesystem so a resume retains reviewer edits until redeploy. With `boot`, the Machine runs `prepare`, `seed`, then `serve` (in the foreground) under `/bin/sh` on every cold start and is never restarted after one fails; a stage that exits non-zero fails the preview naming that stage. Static sites set `boot` to null and run the real site against its preview build.
- The health route must answer success only after migration, seed and service readiness. It returns the exact `PREVIEW_REVISION` as `X-Preview-Revision`. The browser also checks rendered pages after hydration. An app with asynchronous readiness exposes a stable ready sentinel. Static pages are ready when their document loads.
- A preview-only sign-in handler, `<sign_in_path>?next=<path>`, accepts a canonical same-origin path, establishes a session for the seeded reviewer, and redirects there; the preview's link and the reviewer's screenshots open through it. It is deliberately public with seeded data, and the app only registers it in preview mode, so without the flag it creates no session. Static sites have no sign-in route. Auth PRs request signed-out evidence via `--preview-signed-out`; scenario smoke checks still use the seeded reviewer when one exists.

For tallyo, the `app` target uses Parlor's node-server build, PGlite, and ClickHouse from the production pin, in one 2 GB Machine; its `website` is a second, static target. Name a website page with `--shot website:/pricing`. A static site builds with its own commands in a build stage and serves the output with Caddy and `.preview/Caddyfile`, which sets `X-Preview-Revision` from `PREVIEW_REVISION` and `noindex` on every response; its `health_path` is `/`.

## Repository instruction

When changing a runtime variable, service, build or startup command, migration, or data a feature needs, update the preview contract and app adapters in the same PR. Add a scenario when the base seed does not show the feature. Name the route and optional CSS selector with `land next --shot` when a design or content change matters enough for the owner to review it, or give a specific `--no-preview` reason otherwise. In a PR opened outside land, the owner's generated `control/preview_request.py` encoder prints the description block from those same flags.

## Installing and updating

The owner turns previews on with one line, `skit land preview enable`, run in the repository's checkout. That command:

- starts an agent that runs make-preview in a new worktree, unless a branch `make-preview prove` passed on is already waiting;
- opens the pull request that installs the branch, with the owner's login, so it merges once its checks pass;
- stores `PREVIEW_FLY_TOKEN`, from the owner's flyctl login, when the repository lacks it, and `PREVIEW_TEST_VALUES` for the keys given with `--key`;
- makes `preview/boot` a required check.

`skit land preview update` brings the previews current the same way, and `skit land preview` prints their state: the variables the preview switches off, the test keys and whether their values are stored, and the vendored files older than make-preview. `skit land preview keys` sets the test values again.
