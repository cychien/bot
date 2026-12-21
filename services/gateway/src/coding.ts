import policy from "../../../.github/workflows/land-policy.yml";
import refresh from "../../../.github/workflows/land-refresh.yml";
import type { CodingRepository } from "./connector";
import { ACTIONS_APP_ID, REQUIRED_CHECK, expect, gate, github, type RepoName } from "./github";

type Plan = Extract<CodingRepository, { state: "enable" }>;
type Context = { repo: RepoName; id: number; owner: string; login: string; read: string; appId: string };
type Info = {
  id: number; default_branch: string; permissions?: { admin: boolean }; archived?: boolean;
  allow_auto_merge?: boolean; allow_squash_merge?: boolean;
};
type Branch = { commit: { sha: string; commit: { tree: { sha: string } } }; protected: boolean };
type File = { path: string; content: string };

const blocked = (message: string): CodingRepository => ({ state: "blocked", message });
const title = "Enable pull request checks for Bucky";
const checkName = "Bucky pull requests";

function ruleset() {
  return {
    name: checkName, target: "branch", enforcement: "active", bypass_actors: [],
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
    rules: [
      { type: "pull_request", parameters: {
        allowed_merge_methods: ["squash"], required_approving_review_count: 0, dismiss_stale_reviews_on_push: false,
        require_code_owner_review: false, require_last_push_approval: false, required_review_thread_resolution: false,
      } },
      { type: "required_status_checks", parameters: {
        strict_required_status_checks_policy: true, do_not_enforce_on_create: false,
        required_status_checks: [{ context: REQUIRED_CHECK, integration_id: ACTIONS_APP_ID }],
      } },
    ],
  };
}

function workflows({ appId, login }: Context): File[] {
  if (!/^[1-9]\d*$/.test(appId)) throw new Error("Missing GitHub App ID.");
  const render = (template: string) => {
    if (!/LAND_APP_ID: "\d+"/.test(template)) throw new Error("Invalid workflow template.");
    return template.replace(/LAND_APP_ID: "\d+"/, `LAND_APP_ID: "${appId}"`);
  };
  return [
    { path: ".github/workflows/land-policy.yml", content: render(policy) },
    { path: ".github/workflows/land-refresh.yml", content: render(refresh) },
    { path: ".github/land.json", content: JSON.stringify({ version: 1, mode: "gated", checks: [], reviewers: [login], design: [], content: [] }, null, 2) + "\n" },
  ];
}

function managedWorkflow(text: string) {
  return text.trim()
    .replace("          GATE_VERSION = 1\n", "          GATE_VERSION = 2\n")
    .replace(/^[ ]+LAND_APP_ID: "\d+"\n/m, "")
    .replace("    env:\n    runs-on:", "    runs-on:")
    .replace(/      && \(github.event_name != 'check_run'\n          \|\| \(github.event.check_run.name == 'preview\/boot' && github.event.check_run.app.id == \d+\)\)/,
      "      && (github.event_name != 'check_run' || github.event.check_run.name == 'preview/boot')")
    .replace("        if: github.event_name != 'check_run' || github.event.check_run.app.id == fromJSON(env.LAND_APP_ID)\n", "");
}

async function filesAt(ctx: Context, base: string, sha: string, updatesOnly = false) {
  const changes: File[] = [];
  for (const file of workflows(ctx)) {
    if (updatesOnly && file.path.endsWith(".json")) continue;
    const response = await github(`${base}/contents/${file.path}?ref=${sha}`, ctx.read);
    if (response.status === 404) {
      if (!updatesOnly) changes.push(file);
      continue;
    }
    const value = await expect<{ type: string; encoding: string; content: string }>(response, file.path);
    const text = value.type === "file" && value.encoding === "base64"
      ? new TextDecoder().decode(Uint8Array.from(atob(value.content), c => c.charCodeAt(0))) : "";
    if (text.trim() === file.content.trim()) continue;
    if (file.path.endsWith(".yml")) {
      if (managedWorkflow(text) === managedWorkflow(file.content)) {
        changes.push(file);
        continue;
      }
      if (updatesOnly) {
        const ids = text.matchAll(/(?:LAND_APP_ID:\s*["']?|github\.event\.check_run\.app\.id\s*==\s*)(\d+)/g);
        if (Array.from(ids).every(match => match[1] === ctx.appId)) continue;
      }
    }
    if (file.path.endsWith(".json")) {
      try {
        const config = JSON.parse(text);
        const lists = ["checks", "reviewers", "design", "content"];
        const keys = ["version", "mode", ...lists, "preview", "preview_cleanup", "preview_timeout_s"];
        if (config.version === 1 && config.mode === "gated" && Object.keys(config).every(key => keys.includes(key)) &&
            lists.every(key => !(key in config) || (Array.isArray(config[key]) && config[key].every((v: unknown) => typeof v === "string" && v)))) continue;
      } catch {}
    }
    return blocked(`An admin needs to review the existing ${file.path}. Bucky left it unchanged.`);
  }
  return changes;
}

export async function codingRepository(ctx: Context, plan: Plan | null, finishOnly = false): Promise<CodingRepository> {
  const { repo, id, owner, read } = ctx;
  const base = `/repos/${repo.owner}/${repo.name}`;
  const request = async <T>(path: string, method = "GET", body?: unknown) =>
    expect<T>(await github(base + path, owner, { method, body }), "Repository setup");
  const info = await request<Info>("");
  if (info.id !== id || info.archived) return blocked("Check repository access. The repository moved or is archived.");
  const branch = info.default_branch;
  const status = await gate(repo, read, true);
  if (status.repoId !== id) return blocked("Repository access changed. Reconnect GitHub.");
  if (status.managed) return { state: "ready" };
  const settings = !info.allow_auto_merge || !info.allow_squash_merge;
  const protect = status.reason !== null;
  const updates = protect ? [] : await filesAt(ctx, base, encodeURIComponent(branch), true);
  if (!Array.isArray(updates)) return updates;
  const refresh = updates.length > 0;
  if (!settings && !protect && !refresh) return { state: "ready" };
  if (!info.permissions?.admin) return blocked("Ask a repository admin to enable pull requests for Bucky.");
  const current: Plan = { state: "enable", branch, protect, settings, ...(refresh && { refresh }) };
  if (!plan) return current;
  if (plan.branch !== branch || (protect && !plan.protect) || (settings && !plan.settings) || (refresh && !plan.refresh)) return blocked("Repository settings changed. Check again before enabling.");
  const branchPath = "/branches/" + encodeURIComponent(branch);
  if (protect || refresh) {
    const actions = await request<{ enabled: boolean }>("/actions/permissions");
    if (!actions.enabled) return blocked("Enable GitHub Actions for this repository first.");
    if (protect) {
      const existing = await request<{ name: string }[]>("/rulesets?includes_parents=false&per_page=100");
      if (existing.some(r => r.name === checkName)) return blocked("An admin needs to check the existing Bucky ruleset.");
    }
    const before = await request<Branch>(branchPath);
    const files = await filesAt(ctx, base, before.commit.sha, refresh);
    if (!Array.isArray(files)) return files;
    if (finishOnly && files.length) return blocked("The setup files changed. Check the merged pull request.");
    if (files.length) {
      const tree = await request<{ sha: string }>("/git/trees", "POST", {
        base_tree: before.commit.commit.tree.sha,
        tree: files.map(file => ({ ...file, mode: "100644", type: "blob" })),
      });
      const commit = await request<{ sha: string }>("/git/commits", "POST", { message: title, tree: tree.sha, parents: [before.commit.sha] });
      if (refresh || before.protected !== false) {
        const ref = "bucky/setup-" + crypto.randomUUID().slice(0, 12);
        await request("/git/refs", "POST", { ref: "refs/heads/" + ref, sha: commit.sha });
        const pr = await request<{ number: number }>("/pulls", "POST", { title, head: ref, base: branch, body: refresh ? "Updates Bucky’s review workflows for the current GitHub App." : "Adds the GitHub Actions review checks for Coding. Bucky will enable the ruleset after merge." });
        return { state: "review", number: pr.number };
      }
      await request("/git/refs/heads/" + branch.split("/").map(encodeURIComponent).join("/"), "PATCH", { sha: commit.sha, force: false });
    }
    const now = await request<Branch>(branchPath);
    const check = await filesAt(ctx, base, now.commit.sha, refresh);
    if (!Array.isArray(check) || check.length) return blocked("GitHub has not confirmed the setup files yet. Try again.");
  }
  const latest = await request<Info>("");
  if (latest.id !== id || latest.default_branch !== branch || latest.archived || !latest.permissions?.admin) return blocked("Repository access or default branch changed. Check again.");
  if (settings) await request("", "PATCH", { allow_auto_merge: true, allow_squash_merge: true });
  if (protect) await request("/rulesets", "POST", ruleset());
  const verified = await gate(repo, read);
  const saved = await request<Info>("");
  return verified.repoId === id && !verified.reason && saved.id === id && saved.default_branch === branch && saved.allow_auto_merge && saved.allow_squash_merge
    ? { state: "ready" } : blocked("GitHub has not confirmed the changes yet. Check again.");
}
