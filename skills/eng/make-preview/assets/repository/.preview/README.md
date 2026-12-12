# Preview contract

Each pull request that asks for a preview boots on the project's Sprite from the pull request's own tree, under
`.preview/app.json` version 2. Land runs it: `land next --shot` boots the head, photographs the pages, posts the link and
the images on the pull request, and reports `preview/boot`. The preview is taken down when the pull request closes.

## app.json

```
{ "version": 2,
  "targets": [ { "name": "app", "dir": ".", "install": "npm ci",
    "boot": { "prepare": "...", "seed": "...", "serve": "npm run dev -- --host 0.0.0.0 --port $PORT" },
    "health_path": "/", "sign_in_path": "/preview/sign-in",
    "environment": { "NAME": {"value": "..."} | {"test_key": "KEY"} | {"off": true} },
    "scenarios": [ {"name": "...", "path": "/..."} ], "landing_scenario": "..." } ] }
```

- Each target is one service with a URL of its own; the first is the default for a shot and the link. Name another
  target's page with `--shot <target>:/path`.
- `install` runs once per head in the target's `dir`; `prepare`, `seed`, then `serve` (in the foreground, on `$PORT`)
  run on every boot under `/bin/sh`, in a jail with no access to the Sprite's home, secrets, or API. A stage that exits
  non-zero fails the preview naming that stage, and the previous head keeps serving.
- Every environment value is literal seed or test data, a test key, or off (left unset). A test key's value comes from
  `.env.preview` on the Sprite (`skit make-preview keys`); with no value its service runs switched off, and the preview's
  comment says so. The preview itself sets `PREVIEW=1`, `PREVIEW_REVISION`, `PREVIEW_ORIGIN` (the target's own
  `https://` origin), `PORT`, and `HOME`; `app.json` may not set them.

## The app's side

- The app validates its complete configuration at boot and refuses preview mode in production. Each switched-off
  integration is labelled where the UI uses it.
- Migrate and seed fresh storage on every boot, through the app's own typed code, then serve: a base seed with the review
  account and one scenario per feature that shows nothing without data of its own. Never production data.
- The health route answers only after migration, seed, and service readiness. The front proxy stamps every answer with
  `X-Preview-Revision` and `X-Robots-Tag: noindex`, and serves `robots.txt`.
- A preview-only sign-in route, `<sign_in_path>?next=<path>`, accepts a same-origin path, signs the seeded reviewer in,
  and redirects there. The app registers it only in preview mode, so without the flag it creates no session.
- A Vite dev server allows the preview's host: `server.allowedHosts: ['.sprites.app']` (Vite 6 and later refuse a host
  they do not know).

## Repository instruction

A pull request that adds or changes a runtime variable, a service, an install or start command, a migration, or data a
feature needs updates `.preview/app.json` and the seed in the same pull request. Name the route and optional CSS selector
with `land next --shot` when a design or content change matters enough for the owner to review it, or give a specific
`--no-preview` reason otherwise.
