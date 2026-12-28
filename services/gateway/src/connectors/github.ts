// GitHub for any account: one App for the deployment, which an account installs on its own repositories. The account's
// link is that installation, and only after the person installing proved, with their own GitHub sign-in, that they can
// see it: an installation id is a small number anyone could put in the install redirect. A bot's connection grants
// repositories by their immutable id, each read or write; nothing secret is kept, since tokens are minted per request.
import type { EventFields } from "../connector";
import type { Access } from "../contract";
import type { Env } from "../env";
import { type LinkState, readState, signState } from "./linkstate";
import { repoName, expect, github, GitHubFailure, aim, type RepoName } from "../github";

export const GITHUB_WEB = "https://github.com";
export const LINK_TTL_MS = 30 * 60_000;
export const REPOS_PER_CONNECTION = 50;
const PAGES = 10;

export interface GithubRepo {
  id: number;
  slug: string;
  access: Access;
}

export interface GithubScope {
  installation: number;
  repos: GithubRepo[];
}

export interface InstalledRepo extends GithubRepo {
  private: boolean;
}

/** Whether a bot's connection lets it `need` `repo`: the installation and the repository id to mint for, or GitHub's own
 * answer to a repository you cannot see (404), or a 403 for a write to a read-only one. */
export function gitAccess(scope: GithubScope | null, repo: RepoName, need: Access): { installation: number; id: number } | { status: 403 | 404; message: string } {
  const slug = `${repo.owner}/${repo.name}`;
  const entry = scope?.repos.find((r) => r.slug.toLowerCase() === slug.toLowerCase());
  if (!scope || !entry) return { status: 404, message: `This bot's GitHub connection does not include ${slug}.` };
  if (need === "write" && entry.access !== "write") {
    return { status: 403, message: `This bot's GitHub connection is read-only for ${slug}. Ask the owner to select Can push for this repository in Connections > GitHub and save.` };
  }
  return { installation: scope.installation, id: entry.id };
}

export type { LinkState } from "./linkstate";

export const signLinkState = (env: Env, state: LinkState) => signState(env, "github-link", state);
export const readLinkState = (env: Env, value: string, now: number) => readState(env, "github-link", value, now);

export function installUrl(env: Env, state: string): string | null {
  if (!env.GITHUB_APP_SLUG) return null;
  return `${env.GITHUB_WEB || GITHUB_WEB}/apps/${env.GITHUB_APP_SLUG}/installations/new?state=${encodeURIComponent(state)}`;
}

export interface OwnerToken {
  login: string;
  access: string;
  refresh: string | null;
  /** When `access` stops working, or null for a token that does not expire. */
  expiresAt: number | null;
}

export const GITHUB_SIGNED_IN = "/hooks/github/signed-in";
export const signOwnerState = (env: Env, state: LinkState) => signState(env, "github-owner", state);
export const readOwnerState = (env: Env, value: string, now: number) => readState(env, "github-owner", value, now);

/** GitHub's own sign-in page for the App, coming back to GITHUB_SIGNED_IN with `state`. */
export function ownerSignInUrl(env: Env, origin: string, state: string): string | null {
  if (!env.GITHUB_CLIENT_ID) return null;
  const query = new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID, state, redirect_uri: `${origin}${GITHUB_SIGNED_IN}`, prompt: "select_account" });
  return `${env.GITHUB_WEB || GITHUB_WEB}/login/oauth/authorize?${query}`;
}

async function tokenCall(env: Env, grant: Record<string, string>, now: number): Promise<Omit<OwnerToken, "login"> | { error: string }> {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return { error: "This Bucky has no GitHub sign-in (GITHUB_CLIENT_ID)." };
  aim(env);
  let response: Response;
  try {
    response = await fetch(`${env.GITHUB_WEB || GITHUB_WEB}/login/oauth/access_token`, {
      method: "POST",
      redirect: "manual",
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": "gateway" },
      body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, ...grant }),
    });
  } catch {
    return { error: "GitHub did not answer. Try again." };
  }
  const answer = (await response.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!answer.access_token) return { error: "GitHub did not sign you in. Try again." };
  return { access: answer.access_token, refresh: answer.refresh_token ?? null, expiresAt: typeof answer.expires_in === "number" ? now + answer.expires_in * 1000 : null };
}

/** The signed-in person's token for an authorization `code`, with who they are. */
export async function ownerToken(env: Env, code: string, now: number): Promise<OwnerToken | { error: string }> {
  const token = await tokenCall(env, { code }, now);
  if ("error" in token) return token;
  const me = await expect<{ login: string }>(await github("/user", token.access), "your GitHub account").catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
  return "error" in me ? me : { login: me.login, ...token };
}

/** The next token for one about to expire, or why it cannot be had (the owner signs in again). */
export async function refreshedOwner(env: Env, t: OwnerToken, now: number): Promise<OwnerToken | { error: string }> {
  if (!t.refresh) return { error: "Your GitHub sign-in expired. Sign in to GitHub as yourself again from the bot's settings." };
  const next = await tokenCall(env, { grant_type: "refresh_token", refresh_token: t.refresh }, now);
  return "error" in next ? { error: "Your GitHub sign-in expired. Sign in to GitHub as yourself again from the bot's settings." } : { login: t.login, ...next };
}

/** Whether the person who came back from installing can see `installation`, by the user token their install's
 * authorization `code` buys: the installation's owner (a user or an organization) as its label, or why not. The token
 * itself is the installer's sign-in, kept as the account owner's. */
export async function installationOwned(env: Env, code: string, installation: number): Promise<{ label: string; installer: string; owner: OwnerToken } | { error: string }> {
  const owner = await ownerToken(env, code, Date.now());
  if ("error" in owner) return owner.error === "GitHub did not sign you in. Try again." ? { error: "GitHub did not confirm who installed the App. Connect GitHub again." } : owner;
  const found = (await userInstallations(env, owner, installation))[0];
  return found ? { label: found.label, installer: owner.login, owner } : { error: "Your GitHub account cannot see that installation, so it was not connected." };
}

export async function userInstallations(env: Env, owner: OwnerToken, requested?: number) {
  aim(env);
  const result: { id: number; label: string }[] = [];
  for (let page = 1; page <= PAGES; page++) {
    const list = await expect<{ installations: { id: number; app_id?: number; account?: { login?: string } }[] }>(
      await github(`/user/installations?per_page=100&page=${page}`, owner.access),
      "your installations",
    );
    for (const item of list.installations) {
      if (requested !== undefined ? item.id !== requested : item.app_id !== Number(env.GITHUB_APP_ID)) continue;
      result.push({ id: item.id, label: item.account?.login ?? `installation ${item.id}` });
    }
    if ((requested !== undefined && result.length) || list.installations.length < 100) break;
  }
  return result;
}

interface UserRepository {
  id: number;
  full_name: string;
  private: boolean;
  permissions?: { pull?: boolean; push?: boolean };
}

export async function installationRepos(env: Env, installation: number, access: string): Promise<InstalledRepo[] | { error: string }> {
  aim(env);
  try {
    const repos: InstalledRepo[] = [];
    for (let page = 1; page <= PAGES; page++) {
      const list = await expect<{ repositories: UserRepository[] }>(
        await github(`/user/installations/${installation}/repositories?per_page=100&page=${page}`, access),
        "your installation repositories",
      );
      for (const repo of list.repositories) {
        if (!Number.isSafeInteger(repo.id) || repo.id <= 0 || !repoName(repo.full_name) || repo.permissions?.pull !== true) continue;
        repos.push({ id: repo.id, slug: repo.full_name, private: repo.private, access: repo.permissions.push === true ? "write" : "read" });
      }
      if (list.repositories.length < 100) break;
    }
    return repos;
  } catch (error) {
    if (error instanceof GitHubFailure && error.status === 401) return { error: "Sign in to GitHub again from the bot's settings." };
    if (error instanceof GitHubFailure && error.status === 404) return { error: "GitHub no longer grants access to that installation. Connect GitHub again." };
    return { error: "Could not verify your repository access with GitHub. Try again." };
  }
}

/** The webhooks that set off rules, and the actions of each worth a run; the rest (edits of a pull request's code,
 * assignments, review comments) are left to the bot's own reading. */
export const GITHUB_HOOKS: Record<string, readonly string[]> = {
  issues: ["opened", "edited", "closed", "reopened", "labeled"],
  pull_request: ["opened", "reopened", "closed", "ready_for_review", "labeled"],
  pull_request_review: ["submitted"],
};
export const GITHUB_TEXT_LIMIT = 8000;

type Who = { login?: string; type?: string };
type Item = { number?: number; title?: string; body?: string | null; html_url?: string; state?: string; user?: Who; labels?: { name?: string }[]; merged?: boolean; draft?: boolean; head?: { ref?: string }; base?: { ref?: string } };

/** What happened, before it is addressed to each bot whose connection includes the repository. Null for a webhook or
 * action no rule takes, and for one a bot account sent (the App's own pull requests and comments). */
export interface GithubHappening {
  installation: number;
  repoId: number;
  kind: "github.issue" | "github.pull_request";
  place: string;
  source: string;
  actor: string;
  text: string;
  fields: Record<string, string>;
}

export function githubHappening(event: string, payload: unknown, includeBot = false): GithubHappening | null {
  const p = (payload ?? {}) as { action?: string; issue?: Item & { pull_request?: unknown }; pull_request?: Item; review?: { state?: string; body?: string | null; html_url?: string }; repository?: { id?: number; full_name?: string }; sender?: Who; installation?: { id?: number } };
  if (!GITHUB_HOOKS[event]?.includes(p.action ?? "")) return null;
  const installation = p.installation?.id;
  const repoId = p.repository?.id;
  const slug = p.repository?.full_name;
  const actor = p.sender?.login;
  if (!Number.isSafeInteger(installation) || !Number.isSafeInteger(repoId) || !slug || !actor || (!includeBot && p.sender?.type === "Bot")) return null;
  const item = event === "issues" ? p.issue : p.pull_request;
  if (!item || !Number.isSafeInteger(item.number) || (event === "issues" && p.issue?.pull_request)) return null;
  const labels = (item.labels ?? []).map((l) => l.name).filter((n): n is string => !!n);
  const review = event === "pull_request_review" ? (p.review ?? {}) : null;
  const pull = event === "issues" ? {} : {
    draft: item.draft ? "yes" : "no",
    ...(p.action === "closed" && { merged: item.merged ? "yes" : "no" }),
    ...(item.head?.ref && { branch: item.head.ref }),
    ...(item.base?.ref && { base: item.base.ref }),
    ...(review && { review: (review.state ?? "").toLowerCase() }),
  };
  const fields = {
    action: p.action!,
    number: String(item.number),
    title: item.title ?? "",
    author: item.user?.login ?? "",
    state: item.state ?? "",
    url: review?.html_url || (item.html_url ?? ""),
    ...(labels.length && { labels: labels.join(", ") }),
    ...pull,
  } satisfies EventFields<"github.pull_request">;
  const body = (review ? review.body : item.body) ?? "";
  const text = `${item.title ?? ""}\n\n${body}`.trim();
  return {
    installation: installation!,
    repoId: repoId!,
    kind: event === "issues" ? "github.issue" : "github.pull_request",
    place: slug,
    source: `GitHub ${slug}#${item.number}`,
    actor,
    text: text.length > GITHUB_TEXT_LIMIT ? `${text.slice(0, GITHUB_TEXT_LIMIT)}…` : text,
    fields,
  };
}
