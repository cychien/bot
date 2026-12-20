// Git and the GitHub API for a bot, with no GitHub token on its machine. The machine's git rewrites https://github.com/
// to <gateway>/git/ and sends its bot token; the gateway mints a token for that one repository per request, on the
// installation the bot's own connection names, and forwards to GitHub. The founder's older project machines, which are
// not bots, keep reaching what the founder's App is installed on.
import type { Env } from "./env";
import { gitAccess } from "./connectors/github";
import { GitHubFailure, connectionToken, installationToken, repoName, type RepoName } from "./github";
import { vault } from "./vault";
import { recordCall } from "./telemetry";
import { canUseLegacyGithub, legacyCaller, machineCaller, presentedToken, type MachineCaller } from "./tokens";
import { json } from "./util";

export const GIT_UPSTREAM = "https://github.com";
export const API_UPSTREAM = "https://api.github.com";

export type GitService = "git-upload-pack" | "git-receive-pack";

export interface GitRequest {
  repo: RepoName;
  service: GitService;
  /** The path after `<repo>.git/`, with its query. */
  rest: string;
}

const SEGMENT = "[A-Za-z0-9_.-]{1,100}";
const GIT_PATH = new RegExp(`^/git/(${SEGMENT})/(${SEGMENT}?)(?:\\.git)?/(info/refs|git-upload-pack|git-receive-pack)$`);

/** A smart-HTTP request the proxy serves, or null: an advertisement or one of the two packs, nothing else. */
export function parseGitPath(method: string, path: string, search: string): GitRequest | null {
  const match = GIT_PATH.exec(path);
  if (!match) return null;
  const repo = repoName(`${match[1]}/${match[2]}`);
  if (!repo || repo.owner.startsWith(".") || repo.name.startsWith(".")) return null;
  if (match[3] === "info/refs") {
    const service = new URLSearchParams(search).get("service");
    if (method !== "GET" || (service !== "git-upload-pack" && service !== "git-receive-pack")) return null;
    return { repo, service, rest: `info/refs?service=${service}` };
  }
  if (method !== "POST") return null;
  return { repo, service: match[3] as GitService, rest: match[3] };
}

/** A REST call under `/repos/<owner>/<repo>/`: GET and HEAD read, everything else writes. */
export function parseApiPath(method: string, path: string): { repo: RepoName; need: "read" | "write"; rest: string } | null {
  const match = new RegExp(`^/github/api/repos/(${SEGMENT})/(${SEGMENT})(/[^?#]*)?$`).exec(path);
  if (!match || (match[3] ?? "").split("/").some((part) => part === ".." || part === ".")) return null;
  const repo = repoName(`${match[1]}/${match[2]}`);
  if (!repo) return null;
  return { repo, need: method === "GET" || method === "HEAD" ? "read" : "write", rest: `/repos/${repo.owner}/${repo.name}${match[3] ?? ""}` };
}

const unauthorized = () =>
  new Response("Send this bot's token as the password.\n", { status: 401, headers: { "www-authenticate": 'Basic realm="Bucky"', "content-type": "text/plain" } });

/** An installation token for one repository and access, or the answer that refuses it. */
async function tokenFor(env: Env, caller: MachineCaller, repo: RepoName, need: "read" | "write"): Promise<string | Response> {
  if (caller.kind === "bot") {
    const allowed = gitAccess(await vault(env, caller.who.account).githubScope(caller.who.account, caller.who.bot, caller.epoch), repo, need);
    if ("status" in allowed) return json({ message: allowed.message }, allowed.status);
    const token = await connectionToken(env, allowed.installation, repo, allowed.id, need, Date.now());
    return typeof token === "string" ? token : json({ message: token.message }, token.status === 409 ? 403 : token.status);
  }
  if (!canUseLegacyGithub(caller.kind)) return json({ message: "Reissue this machine token from the admin page." }, 403);
  try {
    const minted = await installationToken(env, { repo, access: need }, Date.now());
    if (!("error" in minted)) return minted.token;
    return json({ message: minted.message }, minted.status === 409 ? 403 : minted.status);
  } catch (error) {
    if (!(error instanceof GitHubFailure)) throw error;
    return json({ message: error.message }, 502);
  }
}

const PASSED_REQUEST = ["accept", "accept-encoding", "content-type", "content-encoding", "content-length", "git-protocol", "user-agent"];
const PASSED_RESPONSE = ["content-type", "content-encoding", "cache-control", "expires", "pragma", "etag", "last-modified", "link", "location", "x-github-request-id", "x-ratelimit-remaining", "x-ratelimit-reset"];

function forwardHeaders(from: Headers, names: readonly string[]): Headers {
  const headers = new Headers();
  for (const name of names) {
    const value = from.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

async function forward(url: string, request: Request, authorization: string, extra: Record<string, string> = {}): Promise<Response> {
  const headers = forwardHeaders(request.headers, PASSED_REQUEST);
  headers.set("authorization", authorization);
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  if (!headers.has("user-agent")) headers.set("user-agent", "bucky-gateway");
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  let response: Response;
  try {
    response = await fetch(url, { method: request.method, headers, body: hasBody ? request.body : null, redirect: "manual" });
  } catch {
    return json({ message: "GitHub did not answer." }, 502);
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    return json({ message: "GitHub answered with a redirect, which is never followed." }, 502);
  }
  const passed = forwardHeaders(response.headers, PASSED_RESPONSE);
  passed.delete("location");
  return new Response(response.body, { status: response.status, headers: passed });
}

function record(env: Env, ctx: ExecutionContext, caller: MachineCaller, operation: string, repo: RepoName, status: number, started: number): void {
  recordCall(env, ctx, {
    account: caller.who.account,
    bot: caller.who.bot,
    machine: caller.who.legacyMachine ?? caller.who.bot,
    session: null,
    agent: null,
    operation,
    provider: "github",
    subject: `${repo.owner}/${repo.name}`,
    via: "proxy",
    estimateUsd: 0,
    chargedUsd: null,
    ok: status < 400,
    status,
    started,
  });
}

function gitCaller(request: Request, env: Env, now: number) {
  const token = presentedToken(request);
  return token?.startsWith("sg_") ? legacyCaller(env, token) : machineCaller(env, token, now);
}

export async function gitProxy(request: Request, env: Env, ctx: ExecutionContext, git: GitRequest): Promise<Response> {
  const started = Date.now();
  const caller = await gitCaller(request, env, started);
  if (!caller) return unauthorized();
  const token = await tokenFor(env, caller, git.repo, git.service === "git-receive-pack" ? "write" : "read");
  if (token instanceof Response) {
    record(env, ctx, caller, `git.${git.service}`, git.repo, token.status, started);
    return token;
  }
  const basic = `Basic ${btoa(`x-access-token:${token}`)}`;
  const response = await forward(`${env.GITHUB_WEB || GIT_UPSTREAM}/${git.repo.owner}/${git.repo.name}.git/${git.rest}`, request, basic);
  record(env, ctx, caller, `git.${git.service}`, git.repo, response.status, started);
  return response;
}

export async function githubApiProxy(request: Request, env: Env, ctx: ExecutionContext, path: string, search: string): Promise<Response> {
  const started = Date.now();
  const api = parseApiPath(request.method, path);
  if (!api) return json({ message: "Only /github/api/repos/<owner>/<repo>/... is proxied." }, 404);
  const caller = await gitCaller(request, env, started);
  if (!caller) return json({ message: "Send this bot's token as a Bearer token." }, 401);
  const token = await tokenFor(env, caller, api.repo, api.need);
  if (token instanceof Response) {
    record(env, ctx, caller, `github.${api.need}`, api.repo, token.status, started);
    return token;
  }
  const response = await forward(`${env.GITHUB_API || API_UPSTREAM}${api.rest}${search}`, request, `Bearer ${token}`, { "x-github-api-version": "2022-11-28" });
  record(env, ctx, caller, `github.${api.need}`, api.repo, response.status, started);
  return response;
}
