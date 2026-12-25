import { homedir } from "node:os";
import { join } from "node:path";
import { freshFetch } from "../freshfetch.ts";
import { connect } from "./runtime.ts";
import { StateDir } from "./state.ts";
import type { Pull } from "../worktrees/worktrees.ts";

export async function pullClosed(gateway: URL, token: string, slug: string, pr: number): Promise<boolean> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(slug) || slug.split("/").some(s => s === "." || s === "..") || !Number.isSafeInteger(pr) || pr < 1) return false;
  const response = await freshFetch(new URL(`/github/api/repos/${slug}/pulls/${pr}`, gateway), {
    headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000), redirect: "error",
  });
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`);
  const pull = await response.json() as { state: string; number: number };
  return pull.number === pr && pull.state === "closed";
}

/** The newest pull request from `branch` of the repository, or null. */
export async function newestPull(gateway: URL, token: string, slug: string, branch: string): Promise<Pull | null> {
  const query = new URLSearchParams({ state: "all", head: `${slug.split("/")[0]}:${branch}`, per_page: "1" });
  const response = await freshFetch(new URL(`/github/api/repos/${slug}/pulls?${query}`, gateway), {
    headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000), redirect: "error",
  });
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`);
  const [pull] = await response.json() as { number: number; head: { sha: string }; closed_at: string | null }[];
  return pull ? { number: pull.number, head: pull.head.sha, closedAt: pull.closed_at === null ? null : Date.parse(pull.closed_at) } : null;
}

export async function cleanPreviews(agents: string, closed: (slug: string, number: number) => Promise<boolean>, removeDrafts = false, env = process.env) {
  const state = new StateDir(join(agents, "preview"));
  if (state.list().some(h => h.state.pr === null || h.state.slug)) await connect(agents, env).collect(closed, removeDrafts);
}

if (import.meta.main && process.argv[2] === "--remove") {
  await cleanPreviews(join(homedir(), ".agents"), async () => true, true);
}
