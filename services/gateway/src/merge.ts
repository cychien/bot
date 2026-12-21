import { pullMode, type PullMode } from "../../../abilities/coding/pull-mode";
import type { Env } from "./env";
import { expect, github, type MergeMethod } from "./github";

const ARM = `mutation($id: ID!, $head: GitObjectID!) {
  enablePullRequestAutoMerge(input: {pullRequestId: $id, expectedHeadOid: $head, mergeMethod: SQUASH}) {
    pullRequest { autoMergeRequest { enabledAt } }
  }
}`;

export interface Pull {
  merged?: boolean;
  mergeable?: boolean | null;
  mergeable_state?: string;
  labels?: { name: string }[];
  node_id: string;
  body: string | null;
  state: string;
  draft: boolean;
  auto_merge: unknown;
  user: { login: string; type: string };
  head: { ref: string; sha: string; repo: { id: number } | null };
  base: { ref: string; sha: string; repo: { id: number; default_branch: string } };
}

export function codingMode(env: Env, pull: Pull, repo: number) {
  if (pull.head.repo?.id !== repo || pull.base.repo.id !== repo || pull.user.type !== "Bot" ||
      pull.user.login !== `${env.GITHUB_APP_SLUG}[bot]`) return null;
  return pullMode(pull.body);
}

export function paused(pull: Pull) {
  return pull.draft || pull.labels?.some(l => ["land:no-review", "land:parked", "land:no-preview", "do not merge"].includes(l.name.toLowerCase()));
}

export async function codingPull(env: Env, slug: string, number: number, token: string, head: string, parent?: number): Promise<(Pull & { mode: PullMode }) | { error: string }> {
  const path = `/repos/${slug}/pulls`;
  const pull = await expect<Pull>(await github(`${path}/${number}`, token), "pull request");
  const mode = codingMode(env, pull, pull.base.repo.id);
  if (!mode || pull.state !== "open" || paused(pull) || pull.head.sha !== head || !pull.head.ref ||
      (pull.base.ref === pull.base.repo.default_branch) !== (parent === undefined)) {
    return { error: "Check the latest commit, base branch and review state of this app's pull request." };
  }
  if (parent) {
    const lower = await expect<Pull>(await github(`${path}/${parent}`, token), "parent pull request");
    if (lower.state !== "open" || !codingMode(env, lower, pull.base.repo.id) || lower.head.ref !== pull.base.ref || lower.head.ref === pull.head.ref) {
      return { error: "The base must be an open Coding pull request in this repository." };
    }
  }
  return { ...pull, mode };
}

export async function disableMerge(pull: Pull, token: string) {
  const answer = await expect<{ data?: { disablePullRequestAutoMerge?: { pullRequest?: { autoMergeRequest: unknown } } } }>(
    await github("/graphql", token, { method: "POST", body: {
      query: `mutation($id: ID!) { disablePullRequestAutoMerge(input: {pullRequestId: $id}) { pullRequest { autoMergeRequest { enabledAt } } } }`,
      variables: { id: pull.node_id },
    } }), "disable auto-merge");
  return answer.data?.disablePullRequestAutoMerge?.pullRequest?.autoMergeRequest === null;
}

export async function enableMerge(path: string, pull: Pull, token: string): Promise<{ state: "armed" | "merged" } | { error: string }> {
  if (pull.auto_merge) return { state: "armed" };
  const head = pull.head.sha;
  const answer = await expect<{
    data?: { enablePullRequestAutoMerge?: { pullRequest?: { autoMergeRequest?: unknown } } };
    errors?: { message: string }[];
  }>(await github("/graphql", token, {
    method: "POST", body: { query: ARM, variables: { id: pull.node_id, head } },
  }), "auto-merge");
  if (answer.data?.enablePullRequestAutoMerge?.pullRequest?.autoMergeRequest) return { state: "armed" };
  const message = answer.errors?.[0]?.message ?? "GitHub did not enable auto-merge.";
  if (!/clean status|auto-merge is not needed/i.test(message)) return { error: message };
  return mergeHead(path, head, token);
}

export async function mergeHead(path: string, head: string, token: string, method: MergeMethod = "squash"): Promise<{ state: "merged" } | { error: string }> {
  const merged = await expect<{ merged: boolean; message: string }>(
    await github(`${path}/merge`, token, { method: "PUT", body: { sha: head, merge_method: method } }), "merge");
  return merged.merged ? { state: "merged" } : { error: merged.message };
}
