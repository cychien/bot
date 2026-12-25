// Git and the GitHub API for a bot, with no GitHub token on its machine. The machine's git rewrites bucky://github.com/
// to <gateway>/git/ and sends its bot token; the gateway mints a token for that one repository per request, on the
// installation the bot's own connection names, and forwards to GitHub. The founder's older project machines, which are
// not bots, keep reaching what the founder's App is installed on.
import type { Env } from "./env";
import { gitAccess } from "./connectors/github";
import { GitHubFailure, type ConnectionToken, connectionToken, installationToken, repoName, type RepoName, reportBoot, parseBootReport } from "./github";
import type { Identity } from "./identity";
import { codingPull, disableMerge, enableMerge } from "./merge";
import { topicPush, pullEdit } from "./topic";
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

type Authorization = (ConnectionToken & { scope?: { installation: number; id: number } }) | { status: number; message: string };

async function tokenFor(env: Env, caller: MachineCaller, repo: RepoName, need: "read" | "write"): Promise<Authorization> {
  if (caller.kind === "bot") {
    const allowed = gitAccess(await vault(env, caller.who.account).githubScope(caller.who.account, caller.who.bot, caller.epoch), repo, need);
    if ("status" in allowed) return allowed;
    const auth = await connectionToken(env, allowed.installation, repo, allowed.id, need, Date.now());
    return "error" in auth ? { message: auth.message, status: auth.status === 409 ? 403 : auth.status } : { ...auth, scope: allowed };
  }
  if (!canUseLegacyGithub(caller.kind)) return { message: "Reissue this machine token from the admin page.", status: 403 };
  try {
    const minted = await installationToken(env, { repo, access: need }, Date.now());
    if (!("error" in minted)) return { token: minted.token };
    return { message: minted.message, status: minted.status === 409 ? 403 : minted.status };
  } catch (error) {
    if (!(error instanceof GitHubFailure)) throw error;
    return { message: error.message, status: 502 };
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

/** Actions keeps these outside GitHub's API, which answers with a signed address that takes no token. */
const DOWNLOAD = /\/actions\/(?:jobs\/\d+\/logs|runs\/\d+\/(?:attempts\/\d+\/)?logs|artifacts\/\d+\/zip)$/;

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
    const signed = !hasBody && DOWNLOAD.test(new URL(url).pathname) ? response.headers.get("location") : null;
    if (!signed?.startsWith("https://")) return json({ message: "GitHub answered with a redirect, which is never followed." }, 502);
    const download = await fetch(signed, { method: request.method, redirect: "manual" }).catch(() => null);
    if (!download?.ok) {
      await download?.body?.cancel();
      return json({ message: "GitHub did not hand out this download. Try again." }, 502);
    }
    response = download;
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
  return token?.startsWith("sg_") ? legacyCaller(env, token) : machineCaller(env, token, now, "git");
}

export async function gitProxy(request: Request, env: Env, ctx: ExecutionContext, git: GitRequest): Promise<Response> {
  const started = Date.now();
  const caller = await gitCaller(request, env, started);
  if (!caller) return unauthorized();
  const auth = await tokenFor(env, caller, git.repo, git.service === "git-receive-pack" ? "write" : "read");
  if ("status" in auth) {
    record(env, ctx, caller, `git.${git.service}`, git.repo, auth.status, started);
    // Git displays remote errors only for text/plain responses.
    return new Response(auth.message + "\n", { status: auth.status });
  }
  if (auth.managed && !await topicPush(request, auth.managed.branch)) {
    record(env, ctx, caller, `git.${git.service}`, git.repo, 403, started);
    return new Response("Push to a topic branch and open a pull request. Bucky keeps the default branch and tags unchanged.\n", { status: 403 });
  }
  const basic = `Basic ${btoa(`x-access-token:${auth.token}`)}`;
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
  const auth = await tokenFor(env, caller, api.repo, api.need);
  if ("status" in auth) {
    record(env, ctx, caller, `github.${api.need}`, api.repo, auth.status, started);
    return json({ message: auth.message }, auth.status);
  }
  if (auth.managed && !await pullEdit(request, api.repo, api.rest)) {
    record(env, ctx, caller, "github.write", api.repo, 403, started);
    return json({ message: "For this private repository, push a topic branch and use Coding to publish the PR." }, 403);
  }
  const response = await forward(`${env.GITHUB_API || API_UPSTREAM}${api.rest}${search}`, request, `Bearer ${auth.token}`, { "x-github-api-version": "2022-11-28" });
  record(env, ctx, caller, `github.${api.need}`, api.repo, response.status, started);
  return response;
}

/** The owner's message that asked for `/auto` in what this session works on. The Desk knows; the bot only names itself. */
const askedIn = async (env: Env, { account, bot }: Identity, session: unknown) =>
  (typeof session === "string" && session && await env.NOTICES?.unattended?.(account, bot, session)) || null;

/** Whether what a session publishes goes on without the owner: they asked for `/auto` there, or for this pull request. */
export async function publicationTerms(request: Request, env: Env, asked: URLSearchParams): Promise<Response> {
  const caller = await gitCaller(request, env, Date.now());
  if (!caller) return unauthorized();
  const repo = repoName(asked.get("repo"));
  if (!repo) return json({ message: "Give the repository." }, 400);
  if (caller.kind !== "bot") return json({ unattended: false });
  const { who } = caller;
  const unattended = await askedIn(env, who, asked.get("session")) ||
    await vault(env, who.account).unattendedPull(who.bot, `${repo.owner}/${repo.name}`, Number(asked.get("number")));
  return json({ unattended: !!unattended });
}

export async function publishPull(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const started = Date.now();
  const caller = await gitCaller(request, env, started);
  if (!caller) return unauthorized();
  const input = await request.json<{ repo: string; number: number; head: string; review: boolean; preview?: string; key?: string; parent?: number; action?: "revise"; session?: string; held?: string }>().catch(() => null);
  const repo = repoName(input?.repo);
  if (!input || !repo || !Number.isSafeInteger(input.number) || input.number < 1 || typeof input.head !== "string" ||
      !/^[a-f0-9]{40}$/.test(input.head) || typeof input.review !== "boolean" ||
      (input.action !== undefined && input.action !== "revise") ||
      (input.parent !== undefined && (!Number.isSafeInteger(input.parent) || input.parent < 1 || input.parent === input.number)) || (input.preview !== undefined && !input.review)) {
    return json({ message: "Give the repository, pull request number, full commit id and review decision." }, 400);
  }
  const { number, head, review, preview } = input;
  const result = (status: number, body: object) => {
    record(env, ctx, caller, "github.auto-merge", repo, status, started);
    return json(body, status);
  };
  try {
    const auth = await tokenFor(env, caller, repo, "write");
    if ("status" in auth) return result(auth.status, { message: auth.message });
    const { token, scope, managed } = auth;
    const path = `/repos/${input.repo}/pulls/${number}`;
    const pull = await codingPull(env, input.repo, number, token, head, input.parent);
    if ("error" in pull) return result(409, { message: pull.error });
    if (scope && scope.id !== pull.base.repo.id) return result(403, { message: "Repository access changed." });
    if (review !== (pull.mode !== "auto") || (preview !== undefined) !== (pull.mode === "visual")) {
      return result(409, { message: "The review or preview request changed. Check the current pull request." });
    }
    const revise = input.action === "revise";
    const stacked = input.parent !== undefined;
    const updating = pull.mergeable === false || ["dirty", "behind"].includes(pull.mergeable_state ?? "");
    if (revise && (review || stacked || !pull.auto_merge)) return result(409, { message: "Check the current auto-merge state." });
    if ((review || stacked || (managed && !revise)) && pull.auto_merge) return result(409, { message: "Disable the existing auto-merge before requesting review." });
    if (preview !== undefined) {
      const report = parseBootReport({ repo: input.repo, pr: number, head, outcome: "ready", url: preview, key: input.key, summary: "Preview ready for review" });
      if (typeof report === "string") return result(400, { message: report });
      const boot = await reportBoot(env, report, started, scope && { ...scope, token });
      if ("error" in boot) return result(boot.status, { message: boot.message });
    }
    if (caller.kind === "bot" && scope) {
      const { account, bot } = caller.who;
      const unattended = await askedIn(env, caller.who, input.session);
      const error = await vault(env, account).trackPull({
        account, bot, installation: scope.installation, repo: scope.id, slug: input.repo, number, head,
        branch: pull.head.ref, base: pull.base.ref, parent: input.parent ?? null, mode: pull.mode,
        unattended, held: unattended && review ? `waits for your approval${input.held ? `: ${String(input.held).slice(0, 300)}` : ""}` : null,
      }, revise, !review && (stacked || updating || !!managed));
      if (error) return result(409, { message: error });
      if (revise) {
        if (!await disableMerge(pull, token)) return result(409, { message: "Check GitHub before revising this pull request." });
        return result(200, { state: "revising" });
      }
      if (stacked) return result(200, { state: "stacked" });
      if (updating) return result(200, { state: "updating" });
      if (managed && !review) return result(200, { state: "watching" });
    } else if (revise || stacked) return result(403, { message: "Publish through the connected bot." });
    if (review) return result(200, { state: "review" });
    const answer = await enableMerge(path, pull, token);
    return "error" in answer ? result(409, { message: answer.error }) : result(200, answer);
  } catch (error) {
    if (!(error instanceof GitHubFailure)) throw error;
    return result(502, { message: error.message });
  }
}
