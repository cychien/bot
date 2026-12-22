# Check a repository

Check `list_settings({"kind":"connector","key":"github"})` for the current bot's `repos`. Match the requested name to a single `slug`. If several owners match, ask which one. Reuse the local checkout or clone the selected repository with `git clone bucky://github.com/OWNER/REPO.git`. Public read-only clones can use standard HTTPS.

Local edits and tests can proceed with read access. Before pushing or opening a PR, require `access: "write"` for that slug. If missing, paused or read-only, share the returned `setupUrl` and ask the owner to enable GitHub, select **Can push** for this repository and save. Recheck after the change. If access cannot be verified, report that and keep the work local.

Get repository metadata such as the default branch with `python3 ~/.agents/abilities/coding/package/gh.py api repos/OWNER/REPO`. The REST response reflects a per-request read token. Use Bucky's grant to determine write access. Skip local `gh auth` and Sprite connector setup.

For a private repo without GitHub rulesets, Bucky can manage the merge. Push a topic branch and publish with the [PR helper](../pull-request/SKILL.md). No native auto-merge, setup workflow or plan upgrade is needed for that path. Public preview URLs are visible to anyone with the link. Keep private code, secrets and customer data out of previews.

For a repo using GitHub auto-merge, the default branch needs a squash-only PR ruleset with up-to-date checks including land/policy and no app bypass.

If GitHub needs preparation, point the owner to Coding settings and its Enable button for this repository. Leave workflow files and branch protection to that flow. If a setup PR is open, share its link. Resume publishing once enabled. Planning, implementation and local tests can continue independently. For visual reviews see [preview](../preview/SKILL.md).
