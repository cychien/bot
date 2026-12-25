# Show the current work

Use this when the user asks to see or try the current result. A preview request authorizes a demo link only. Leave the checkout, running dev server, Git branches and PRs alone.

1. **Pick the view.** Open the current app and identify the path, data and interaction that best show the change. If the user is looking at a dev server, use its app directory and startup command as the reference. Save the work to disk.
2. **Prepare a safe demo.** Anyone with the link can open it. Inspect the source, local files, server routes and data the app can reach. Use sample data and a disposable demo identity. Keep private files, production credentials, real writes and admin tools out. If necessary, prepare a sanitized copy in a separate folder. Never expose the original development port.
3. **Run from the app root** in the change's worktree. Replace the example path with the actual route. The helper snapshots current files including uncommitted changes and new, non-ignored files. It runs the app in an isolated Sprite service. Add `--target web` to select a named target.

```sh
node ~/.agents/abilities/coding/package/scripts/preview.ts --page /settings/profile
```

4. **Check the returned URL** in a fresh browser session. Confirm that the changed state is visible, assets load and the key interaction works. Check that the response's `x-preview-revision` matches the returned revision when diagnosing stale content. Handle missing test dependencies listed in `waiting` with demo data. Fix a failed boot or wrong page and rerun before sharing.
5. **Send the clickable link** with one sentence on what changed and what to try. Mention any simulated behavior. Each worktree has a link of its own. Rerun from the same folder to update it after edits. It shows a snapshot and does not live-reload. Each visit starts the bot's computer, which uses the owner's compute hours. After an hour of visits the link closes and the chat says so. Run the same command to open it for another hour if the user still needs it. Box reclaims it 24 hours after the last successful preview, on its next cleanup pass. To close it sooner, run the same command with `--stop` in place of `--page ...`.

## Start a custom app

The helper reads `.preview/app.json` v2 first, then an optional `--preview-config /path/to/file.json`, then detects common npm builds using Vite, Next.js or Astro. For other apps, inspect the scripts, lockfile and working directory. Prepare a temporary v2 file outside the checkout and pass it on each run. Serve a build, not a dev server: the live reload of a dev server keeps the computer on for as long as a tab shows the page. Adapt this Vite example.

```json
{
  "version": 2,
  "targets": [{
    "name": "web",
    "install": "npm ci",
    "boot": {
      "prepare": "npm run build",
      "serve": "__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=\"${PREVIEW_ORIGIN#https://}\" node_modules/.bin/vite preview --host 127.0.0.1 --port \"$PORT\" --strictPort"
    },
    "health_path": "/"
  }]
}
```

Serve on `$PORT` with `PREVIEW=1`. Choose a health path that returns 200. Use `boot.seed` or a demo-only `sign_in_path` that redirects to the requested path via `next` as needed. Drafts receive no saved repository test keys.

## When publishing a PR

Use the [PR helper](../pull-request/SKILL.md) with `--page`, the chosen target and any temporary config. It serves a clean copy of the exact commit for review. Check that link separately and keep the PR waiting if its requested preview is unavailable. Closing or merging the PR releases its own preview.
