# Check a repository

For a private checkout or a push using this bot's GitHub Connection, use `bucky://github.com/OWNER/REPO.git` as the remote URL. Public read-only clones use the standard HTTPS URL.

Use the selected GitHub origin and default branch. The bot needs write access to this repo through the GitHub connector. The owner reviews changes on GitHub. Check access with the package's REST helper, for example `python3 ~/.agents/abilities/coding/package/gh.py api repos/OWNER/REPO`.

For a private repo without GitHub rulesets, Bucky can manage the merge. Push a topic branch and publish with the [PR helper](../pull-request/SKILL.md). No native auto-merge, setup workflow or plan upgrade is needed for that path. Public preview URLs are visible to anyone with the link. Keep private code, secrets and customer data out of previews.

For a repo using GitHub auto-merge, the default branch needs a squash-only PR ruleset with up-to-date checks including land/policy and no app bypass.

If GitHub needs preparation, point the owner to Coding settings and its Enable button for this repository. Leave workflow files and branch protection to that flow. If a setup PR is open, share its link. Resume publishing once enabled. Planning, implementation and local tests can continue independently. For visual reviews see [preview](../preview/SKILL.md).
