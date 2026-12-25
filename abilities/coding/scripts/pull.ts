import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, matchesGlob } from "node:path";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";
import { marker, pullMode, type PullMode } from "../pull-mode.ts";
import { entryUrl, type PreviewRuntime } from "../../../services/box/src/preview/runtime.ts";
import { previewApp, spritePreview } from "./preview.ts";
import { pagePath } from "../../../services/box/src/preview/app.ts";
import { linkedGitDir } from "../../../services/box/src/worktrees/record.ts";

type Review = "all" | "visible" | "none";
interface Options {
  title: string;
  body: string;
  page?: string;
  target?: string;
  "preview-config"?: string;
  review?: boolean;
  base?: string;
  "expected-head"?: string;
}

interface Pull {
  number: number;
  body: string;
  draft: boolean;
  state: string;
  user: { type: string };
  auto_merge: unknown;
  head: { sha: string; repo: { full_name: string } };
  labels: { name: string }[];
  base: { ref: string };
  additions?: number;
  deletions?: number;
}

const REQUEST = "<!-- land:preview-request v1 ";

class Unreachable extends Error {}

async function gateway<T>(path: string, method = "GET", data?: unknown): Promise<T> {
  const { BOT_GATEWAY_URL, BOT_TOKEN } = process.env;
  if (!BOT_GATEWAY_URL || !BOT_TOKEN) throw new Error("Run this on a connected bot.");
  const response = await fetch(new URL(path, BOT_GATEWAY_URL), {
    method, redirect: "error", signal: AbortSignal.timeout(60_000),
    headers: { authorization: `Bearer ${BOT_TOKEN}`, "content-type": "application/json", "user-agent": "bucky-coding" },
    body: JSON.stringify(data),
  }).catch((cause: unknown) => {
    throw new Unreachable("Bucky could not be reached. Run this again: it goes on from what is done.", { cause });
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => null) as { message?: string; title?: string } | null;
    throw new Error(problem?.message ?? problem?.title ?? `GitHub returned HTTP ${response.status}.`);
  }
  return await response.json() as T;
}

function git(...args: string[]) {
  return execFileSync("git", args, { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function contains(commit: string, ancestor: string) {
  try {
    git("merge-base", "--is-ancestor", ancestor, commit);
    return true;
  } catch {
    return false;
  }
}

/** Why the repository itself wants its owner's approval of this change, or null. */
function repositoryReview(repoDir: string, remote: string, base: string, policyBranch?: string): string | null {
  if (policyBranch) git("fetch", "--no-tags", remote, `refs/heads/${policyBranch}`);
  const files = git("diff", "--name-only", "--no-renames", "-z", `${base}...HEAD`).split("\0").filter(Boolean);
  const protectedPaths = [".github/land.json", ".github/workflows/**", ".preview/control/**", ".preview/app.json"];
  const gate = files.find(file => protectedPaths.some(pattern => matchesGlob(file, pattern)));
  if (gate) return `${gate} decides what can merge here`;
  const present = git("-C", repoDir, "ls-tree", "--name-only", "FETCH_HEAD", "--", ".github/land.json", ".preview/app.json");
  if (!present.includes(".github/land.json")) return null;
  if (present.includes(".preview/app.json") && JSON.parse(git("show", "FETCH_HEAD:.preview/app.json")).version === 2) return null;
  const policy = JSON.parse(git("show", "FETCH_HEAD:.github/land.json"));
  const patterns: string[] = [...(policy.design ?? []), ...(policy.content ?? [])];
  const reviewed = files.find(file => patterns.some(pattern => matchesGlob(file, pattern)));
  return reviewed ? `this repository asks for a review of ${reviewed}` : null;
}

function description(body: string, mode: PullMode, page?: string, target?: string) {
  const evidence = page ? { shots: [{ path: page, target }] } : { no_shot: "No visual review requested" };
  const encoded = Buffer.from(JSON.stringify({ evidence, session: "reviewer" })).toString("base64url");
  const block = `${REQUEST}${encoded} -->`;
  // The repository's land/policy hashes Python's json.dumps representation of the request.
  const key = createHash("sha256").update(`{"request": ["${block}"], "waived": []}`).digest("hex").slice(0, 16);
  return { body: `${body.trim()}\n\n${marker(mode)}\n${block}`, key };
}

export async function publish(options: Options, setting: Review, runtime: () => Pick<PreviewRuntime, "up"> = spritePreview) {
  const { title, body, page, target } = options;
  if (!title.trim() || !body.trim() || body.includes(REQUEST) || pullMode(body)) throw new Error("Supply a title and description without workflow markers.");
  if (target && !page) throw new Error("Use --target with --page.");
  if (page !== undefined) {
    pagePath(page, "--page");
    if (/\s/.test(page)) throw new Error("Encode spaces in --page.");
  }
  if (!["visible", "all", "none"].includes(setting)) throw new Error("Check the Coding review preference.");
  const repoDir = git("rev-parse", "--show-toplevel");
  const origin = git("config", "--get", "remote.origin.url");
  const repo = /^(?:(?:https|bucky):\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(origin)?.[1];
  if (!repo) throw new Error("This checkout needs a GitHub origin.");
  const remote = process.env.GIT_CONFIG_VALUE_0 === "bucky://github.com/" ? "bucky://github.com/" + repo + ".git" : "origin";
  const api = `/github/api/repos/${repo}`;
  const { default_branch: defaultBranch } = await gateway<{ default_branch: string }>(api);
  const branch = git("branch", "--show-current");
  if (!branch || branch === defaultBranch || git("status", "--porcelain")) throw new Error("Publish committed work from a clean topic branch.");
  if (!linkedGitDir(repoDir)) throw new Error(`${repoDir} is the repository's shared folder. Call chat.open_worktree with this repo and continue "${branch}", then publish from the folder it returns.`);
  const head = git("rev-parse", "HEAD");
  const source = { kind: "commit" as const, repoDir, head };
  const open = (name: string) => gateway<Pull[]>(`${api}/pulls?${new URLSearchParams({ state: "open", head: `${repo.split("/")[0]}:${name}` })}`);
  const [existing, other] = await open(branch);
  if (other) throw new Error("Multiple pull requests use this branch. Check the intended target on GitHub.");
  const expected = options["expected-head"];
  // An earlier run that broke off after its push left the PR at this head.
  if (expected !== undefined && (!existing || ![expected, head].includes(existing.head.sha))) {
    throw new Error("The published head changed or the PR closed. Check GitHub before revising.");
  }
  const base = options.base ?? existing?.base.ref ?? defaultBranch;
  if (base === branch || (existing && existing.base.ref !== base)) throw new Error("Check the pull request's base branch.");
  git("check-ref-format", `refs/heads/${base}`);
  let parent: number | undefined;
  if (base !== defaultBranch) {
    const [lower, another] = await open(base);
    if (!lower || another || !pullMode(lower.body) || lower.user.type !== "Bot" || lower.head.repo?.full_name.toLowerCase() !== repo.toLowerCase()) {
      throw new Error("Use the branch of one open Coding PR in this repository as --base.");
    }
    parent = lower.number;
  }
  git("fetch", "--no-tags", remote, `refs/heads/${base}`);
  const baseHead = git("rev-parse", "FETCH_HEAD");
  if (parent && !existing && !contains(head, baseHead)) throw new Error(`Start this branch at the head of ${base}.`);
  const previous = pullMode(existing?.body);
  if (existing && (!previous || existing.draft || existing.user.type !== "Bot" || existing.head.repo?.full_name.toLowerCase() !== repo.toLowerCase())) {
    throw new Error("This branch already has a pull request outside Coding. Review it before publishing.");
  }
  if (existing?.labels.some(l => ["land:no-review", "land:parked", "land:no-preview", "do not merge"].includes(l.name))) throw new Error("Check the existing review or parking decision on GitHub.");
  const session = process.env.BUCKY_SESSION;
  const unattended = async () => {
    const about = { repo, ...(existing && { number: String(existing.number) }), ...(session && { session }) };
    return (await gateway<{ unattended: boolean }>(`/github/auto-merge?${new URLSearchParams(about)}`)).unattended;
  };
  const gate = repositoryReview(repoDir, remote, baseHead, parent ? defaultBranch : undefined);
  const preferred = previous === "review" || previous === "visual" || setting === "all" || (setting === "visible" && !!page);
  const review = !!options.review || !!gate || (preferred && !await unattended());
  if (previous === "visual" && review && !page) throw new Error("Include --page to refresh the existing visual review.");
  const previewPage = review ? page : undefined;
  const app = previewPage ? previewApp(source, options["preview-config"]) : null;
  const site = app && (target ? app.targets.find(t => t.name === target) : app.targets[0]);
  if (app && !site) throw new Error(`No preview target named ${target}.`);
  const mode = previewPage ? "visual" : review ? "review" : "auto";
  const request = description(body, mode, previewPage, target);
  if (existing && existing.head.sha !== head) {
    git("fetch", "--no-tags", remote, `refs/heads/${branch}`);
    if (!contains(head, "FETCH_HEAD")) {
      throw new Error(`${branch} has newer commits on GitHub, such as Bucky bringing it up to date. Run git merge FETCH_HEAD, verify, and publish again.`);
    }
  }
  if (existing?.auto_merge) {
    if (previous !== "auto" || parent) throw new Error("Auto-merge is active. Check this PR on GitHub.");
    if (review || existing.head.sha !== head) {
      await gateway("/github/auto-merge", "POST", { repo, number: existing.number, head: existing.head.sha, review: false, action: "revise" });
      const latest = await gateway<Pull>(`${api}/pulls/${existing.number}`);
      if (latest.auto_merge || latest.head.sha !== existing.head.sha || latest.base.ref !== base || latest.state !== "open") {
        throw new Error("The PR changed before revision. Check GitHub.");
      }
    }
  }
  git("push", remote, `${head}:refs/heads/${branch}`);
  git("update-ref", `refs/remotes/origin/${branch}`, head);
  const pull = existing
    ? await gateway<Pull>(`${api}/pulls/${existing.number}`, "PATCH", { title, body: request.body })
    : await gateway<Pull>(`${api}/pulls`, "POST", { base, head: branch, title, body: request.body });
  const number = pull.number;
  const url = `https://github.com/${repo}/pull/${number}`;
  if (pull.head.sha !== head) throw new Error(`${url} moved. Check its head before trying again.`);
  let preview: string | undefined;
  if (site && previewPage) {
    const live = await runtime().up({ repoDir, source, pr: number, only: site.name, slug: repo, contract: app! });
    if ("failed" in live) throw new Error(`${url} preview failed at ${live.failed.stage}: ${live.failed.summary}`);
    if (live.head !== head || !live.targets[0]?.public) throw new Error(`${url} has no public preview of this commit.`);
    preview = entryUrl(new URL(live.url).origin, site, previewPage, "reviewer");
  }
  const result = await gateway<{ state: "armed" | "merged" | "review" | "stacked" | "updating" | "watching" }>("/github/auto-merge", "POST", { repo, number, head, review, preview, parent, key: request.key, session, held: gate ?? undefined });
  const data = { repo, number, title, summary: body.trim(), url, head, preview, additions: pull.additions, deletions: pull.deletions };
  return { url, state: result.state, ...(result.state !== "merged" && { show_card: { ability: "coding", card: "change-ready", data } }) };
}

async function main() {
  const { values } = parseArgs({ options: {
    title: { type: "string" }, "body-file": { type: "string" }, page: { type: "string" },
    base: { type: "string" }, "expected-head": { type: "string" },
    target: { type: "string" }, "preview-config": { type: "string" }, review: { type: "boolean" },
  } });
  if (!values.title || !values["body-file"]) throw new Error("Use --title TITLE --body-file FILE [--base BRANCH] [--page /path] [--target NAME] [--review] [--expected-head SHA]");
  const { review } = JSON.parse(readFileSync(join(homedir(), ".agents/abilities/coding/config.json"), "utf8"));
  const options = { ...values, title: values.title, body: readFileSync(values["body-file"], "utf8") };
  const result = await publish(options, review).catch(async (error: unknown) => {
    if (!(error instanceof Unreachable)) throw error;
    await setTimeout(1_000);
    return publish(options, review);
  });
  console.log(JSON.stringify(result));
}

if (import.meta.main) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
