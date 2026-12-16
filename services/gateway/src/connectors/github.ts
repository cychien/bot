// GitHub for any account: one App for the deployment, which an account installs on its own repositories. The account's
// link is that installation, and only after the person installing proved, with their own GitHub sign-in, that they can
// see it: an installation id is a small number anyone could put in the install redirect. A bot's connection grants
// repositories by their immutable id, each read or write; nothing secret is kept, since tokens are minted per request.
import type { Access } from "../contract";
import type { Env } from "../env";
import { appJwt, expect, github, GitHubFailure, aim, type RepoName } from "../github";
import type { AccountId, BotId } from "../identity";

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

export interface InstalledRepo {
  id: number;
  slug: string;
  private: boolean;
}

/** Whether a bot's connection lets it `need` `repo`: the installation and the repository id to mint for, or GitHub's own
 * answer to a repository you cannot see (404), or a 403 for a write to a read-only one. */
export function gitAccess(scope: GithubScope | null, repo: RepoName, need: Access): { installation: number; id: number } | { status: 403 | 404; message: string } {
  const slug = `${repo.owner}/${repo.name}`;
  const entry = scope?.repos.find((r) => r.slug.toLowerCase() === slug.toLowerCase());
  if (!scope || !entry) return { status: 404, message: `This bot's GitHub connection does not include ${slug}.` };
  if (need === "write" && entry.access !== "write") return { status: 403, message: `This bot's GitHub connection is read-only for ${slug}.` };
  return { installation: scope.installation, id: entry.id };
}

export interface LinkState {
  account: AccountId;
  bot: BotId;
  expiresAt: number;
}

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (value: string) => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function stateKey(env: Env): Promise<CryptoKey> {
  if (!env.STATE_KEY) throw new Error("STATE_KEY is not set");
  return crypto.subtle.importKey("raw", new TextEncoder().encode(`github-link:${env.STATE_KEY}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function signLinkState(env: Env, state: LinkState): Promise<string> {
  const body = b64(new TextEncoder().encode(JSON.stringify(state)));
  return `${body}.${b64(new Uint8Array(await crypto.subtle.sign("HMAC", await stateKey(env), new TextEncoder().encode(body))))}`;
}

export async function readLinkState(env: Env, value: string, now: number): Promise<LinkState | null> {
  const [body, mac, extra] = value.split(".");
  if (!body || !mac || extra !== undefined || !env.STATE_KEY) return null;
  try {
    if (!(await crypto.subtle.verify("HMAC", await stateKey(env), unb64(mac), new TextEncoder().encode(body)))) return null;
    const state = JSON.parse(new TextDecoder().decode(unb64(body))) as LinkState;
    return state.expiresAt > now ? state : null;
  } catch {
    return null;
  }
}

export function installUrl(env: Env, state: string): string | null {
  if (!env.GITHUB_APP_SLUG) return null;
  return `${env.GITHUB_WEB || GITHUB_WEB}/apps/${env.GITHUB_APP_SLUG}/installations/new?state=${encodeURIComponent(state)}`;
}

/** Whether the person who came back from installing can see `installation`, by the user token their install's
 * authorization `code` buys: the installation's owner (a user or an organization) as its label, or why not. */
export async function installationOwned(env: Env, code: string, installation: number): Promise<{ label: string; installer: string } | { error: string }> {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return { error: "This Bucky has no GitHub sign-in (GITHUB_CLIENT_ID)." };
  aim(env);
  let response: Response;
  try {
    response = await fetch(`${env.GITHUB_WEB || GITHUB_WEB}/login/oauth/access_token`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": "gateway" },
      body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code }),
    });
  } catch {
    return { error: "GitHub did not answer. Try again." };
  }
  const answer = (await response.json().catch(() => ({}))) as { access_token?: string; error?: string };
  if (!answer.access_token) return { error: "GitHub did not confirm who installed the App. Connect GitHub again." };
  const me = await expect<{ login: string }>(await github("/user", answer.access_token), "your GitHub account");
  for (let page = 1; page <= PAGES; page++) {
    const list = await expect<{ installations: { id: number; account?: { login?: string } }[] }>(
      await github(`/user/installations?per_page=100&page=${page}`, answer.access_token),
      "your installations",
    );
    const found = list.installations.find((i) => i.id === installation);
    if (found) return { label: found.account?.login ?? `installation ${installation}`, installer: me.login };
    if (list.installations.length < 100) break;
  }
  return { error: "Your GitHub account cannot see that installation, so it was not connected." };
}

/** The repositories the installation covers, read with a token that can see only their metadata. */
export async function installationRepos(env: Env, installation: number, now: number): Promise<InstalledRepo[] | { error: string }> {
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) return { error: "This Bucky has no GitHub App." };
  aim(env);
  try {
    const jwt = await appJwt(env, now);
    const { token } = await expect<{ token: string }>(
      await github(`/app/installations/${installation}/access_tokens`, jwt, { method: "POST", body: { permissions: { metadata: "read" } } }),
      "installation token",
    );
    const repos: InstalledRepo[] = [];
    for (let page = 1; page <= PAGES; page++) {
      const list = await expect<{ repositories: { id: number; full_name: string; private: boolean }[] }>(
        await github(`/installation/repositories?per_page=100&page=${page}`, token),
        "installation repositories",
      );
      repos.push(...list.repositories.map((r) => ({ id: r.id, slug: r.full_name, private: r.private })));
      if (list.repositories.length < 100) break;
    }
    return repos;
  } catch (error) {
    if (error instanceof GitHubFailure) return { error: error.status === 404 ? "The App is no longer installed there. Connect GitHub again." : error.message };
    throw error;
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

export function githubHappening(event: string, payload: unknown): GithubHappening | null {
  const p = (payload ?? {}) as { action?: string; issue?: Item & { pull_request?: unknown }; pull_request?: Item; review?: { state?: string; body?: string | null; html_url?: string }; repository?: { id?: number; full_name?: string }; sender?: Who; installation?: { id?: number } };
  if (!GITHUB_HOOKS[event]?.includes(p.action ?? "")) return null;
  const installation = p.installation?.id;
  const repoId = p.repository?.id;
  const slug = p.repository?.full_name;
  const actor = p.sender?.login;
  if (!Number.isSafeInteger(installation) || !Number.isSafeInteger(repoId) || !slug || !actor || p.sender?.type === "Bot") return null;
  const item = event === "issues" ? p.issue : p.pull_request;
  if (!item || !Number.isSafeInteger(item.number) || (event === "issues" && p.issue?.pull_request)) return null;
  const fields: Record<string, string> = {
    action: p.action!,
    number: String(item.number),
    title: item.title ?? "",
    author: item.user?.login ?? "",
    state: item.state ?? "",
    url: item.html_url ?? "",
  };
  const labels = (item.labels ?? []).map((l) => l.name).filter((n): n is string => !!n);
  if (labels.length) fields.labels = labels.join(", ");
  if (event !== "issues") {
    fields.draft = item.draft ? "yes" : "no";
    if (p.action === "closed") fields.merged = item.merged ? "yes" : "no";
    if (item.head?.ref) fields.branch = item.head.ref;
    if (item.base?.ref) fields.base = item.base.ref;
  }
  let body = item.body ?? "";
  if (event === "pull_request_review") {
    fields.review = (p.review?.state ?? "").toLowerCase();
    if (p.review?.html_url) fields.url = p.review.html_url;
    body = p.review?.body ?? "";
  }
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
