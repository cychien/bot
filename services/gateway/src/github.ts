// Only the separate private land App can issue credentials to a machine. Connector tokens stay in Gateway.
import type { Access, Level, Minted, Refusal } from "./contract";
import type { Env } from "./env";
import { recordCall } from "./telemetry";
import { AGENT_HEADER, SESSION_HEADER, base64url, json } from "./util";

export type { Access, Minted, Refusal } from "./contract";

export const GITHUB_API = "https://api.github.com";
export const REQUIRED_CHECK = "land/policy";
/** GitHub Actions' app id: the only source the land ruleset accepts for REQUIRED_CHECK. Held equal to setup.ACTIONS_APP_ID. */
export const ACTIONS_APP_ID = 15368;

export const PERMISSIONS: Record<Access, Readonly<Record<string, Level>>> = {
  read: { metadata: "read", contents: "read", pull_requests: "read", checks: "read", statuses: "read", actions: "read" },
  write: { metadata: "read", contents: "write", pull_requests: "write", issues: "write", checks: "read", statuses: "read", actions: "read" },
};

/** The one token with a check write, minted per report and never cached or returned: `reportBoot` writes `preview/boot`
 * with it and drops it. The ruleset takes every CI check from any app, so a check write handed out could forge them all. */
export const BOOT_PERMISSIONS: Readonly<Record<string, Level>> = { metadata: "read", checks: "write", pull_requests: "read" };
/** The library's one write: a contents write to LIBRARY_REPO, minted per save inside the gateway and never handed out. */
export const LIBRARY_PERMISSIONS: Readonly<Record<string, Level>> = { metadata: "read", contents: "write" };
/** The one token that can put a gate on a repository: repository settings, the ruleset, labels, and the gate's workflows.
 * Minted only for a repository not gated yet, and only after the owner typed `/land-setup` for it in the chat client
 * (`setup.ts`), so it can make a repository stricter once but never loosen a gate that stands. */
export const SETUP_PERMISSIONS: Readonly<Record<string, Level>> = {
  metadata: "read",
  contents: "write",
  workflows: "write",
  administration: "write",
  issues: "write",
  pull_requests: "write",
  actions: "read",
};
/** Repository secrets, minted inside the gateway to store the deploy credentials it holds and never handed out. */
export const SECRETS_PERMISSIONS: Readonly<Record<string, Level>> = { metadata: "read", secrets: "write" };
export const BOOT_CHECK = "preview/boot";
export const BOOT_OUTCOMES = ["ready", "failed", "no-sprite", "not-requested", "waived", "docs"] as const;
export type BootOutcome = (typeof BOOT_OUTCOMES)[number];

/** Permissions no set may hold at write level; `deployments`, `workflows` and `administration` at any level. A test walks PERMISSIONS. */
export const FORBIDDEN: readonly string[] = ["checks", "statuses", "actions", "deployments", "workflows", "administration"];

export interface RepoName {
  owner: string;
  name: string;
}

export interface TokenRequest {
  repo: RepoName;
  access: Access;
}

const TOKEN_MARGIN_MS = 5 * 60_000;
const JWT_LIFETIME_S = 9 * 60;
const JWT_BACKDATE_S = 60;
const REPO = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/;

/** Tokens this isolate minted, by `<app id>:<owner>/<name>:<access>`, reused until TOKEN_MARGIN_MS before they expire, so a
 * sentinel probing every 20 seconds costs GitHub one mint an hour. */
const minted = new Map<string, Held>();
let signer: { pem: string; key: CryptoKey } | null = null;
const slugs = new Map<string, string>();

/** A cached token, bound to the repository id GitHub minted it for: a slug can move to another repository by a rename. */
type Held = Minted & { expires: number; repoId: number };

export class GitHubFailure extends Error {
  constructor(
    readonly status: number | null,
    message: string,
  ) {
    super(message);
  }
}

/** `{repo: "owner/name", access: "read" | "write"}` or the reason it is not one. Any other key is refused, so a request can
 * never name permissions or a second repository. */
export function parseTokenRequest(body: unknown): TokenRequest | string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return 'The body must be {"repo": "<owner>/<name>", "access": "read" | "write"}.';
  const extra = Object.keys(body).filter((key) => key !== "repo" && key !== "access");
  if (extra.length) return `Unknown field ${extra.join(", ")}: the route takes only repo and access.`;
  const { repo, access } = body as { repo?: unknown; access?: unknown };
  const named = repoName(repo);
  if (!named) return "repo must be one GitHub repository as <owner>/<name>.";
  if (access !== "read" && access !== "write") return 'access must be "read" or "write".';
  return { repo: named, access };
}

/** `<owner>/<name>` as a RepoName, or null for anything that is not exactly one repository. */
export function repoName(slug: unknown): RepoName | null {
  const match = typeof slug === "string" ? REPO.exec(slug) : null;
  return match && match[2] !== "." && match[2] !== ".." ? { owner: match[1], name: match[2] } : null;
}

function derLength(length: number): number[] {
  if (length < 0x80) return [length];
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

/** The DER of a PKCS#8 key from the PEM in GITHUB_APP_PRIVATE_KEY. GitHub downloads the key as PKCS#1, which WebCrypto
 * cannot import, so a PKCS#1 key is wrapped in the PKCS#8 envelope for rsaEncryption here. */
export function pkcs8(pem: string): Uint8Array {
  const text = pem.replace(/\\n/g, "\n").trim();
  const match = /-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]+?)-----END (RSA )?PRIVATE KEY-----/.exec(text);
  if (!match || Boolean(match[1]) !== Boolean(match[3])) throw new Error("GITHUB_APP_PRIVATE_KEY is not a PEM private key");
  const der = Uint8Array.from(atob(match[2].replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  if (!match[1]) return der;
  const version = [0x02, 0x01, 0x00];
  const rsaEncryption = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octets = [0x04, ...derLength(der.length)];
  const inner = version.length + rsaEncryption.length + octets.length + der.length;
  return Uint8Array.from([0x30, ...derLength(inner), ...version, ...rsaEncryption, ...octets, ...der]);
}

function landConfigured(env: Env) {
  const id = env.LAND_GITHUB_APP_ID;
  return !!id && /^[1-9]\d*$/.test(id) && Number(id) !== Number(env.GITHUB_APP_ID) &&
    !!env.LAND_GITHUB_APP_PRIVATE_KEY && env.LAND_GITHUB_APP_PRIVATE_KEY !== env.GITHUB_APP_PRIVATE_KEY;
}

const NO_LAND_APP: Refusal = { status: 503, error: "not_configured", message: "Legacy land requires its own GitHub App." };

export function landJwt(env: Env, now: number) {
  if (!landConfigured(env)) throw new GitHubFailure(null, NO_LAND_APP.message);
  return appJwt(env.LAND_GITHUB_APP_ID!, env.LAND_GITHUB_APP_PRIVATE_KEY!, now);
}

async function appJwt(id: string, pem: string, now: number): Promise<string> {
  const key = signer?.pem === pem ? signer.key : await crypto.subtle.importKey("pkcs8", pkcs8(pem), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  signer = { pem, key };
  const seconds = Math.floor(now / 1000);
  const signing = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(
    JSON.stringify({ iat: seconds - JWT_BACKDATE_S, exp: seconds + JWT_LIFETIME_S, iss: id }),
  )}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(signing));
  return `${signing}.${base64url(new Uint8Array(signature))}`;
}

let api = GITHUB_API;

/** Where GitHub's API answers: GITHUB_API unless the env names a fake for a local run. */
export function aim(env: Env): void {
  api = env.GITHUB_API || GITHUB_API;
}

export async function github(path: string, bearer: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  try {
    return await fetch(`${api}${path}`, {
      method: init.method ?? "GET",
      redirect: "manual",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${bearer}`,
        "user-agent": "gateway",
        "x-github-api-version": "2022-11-28",
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch (error) {
    throw new GitHubFailure(null, `GitHub did not answer: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The JSON of a successful answer. A failed one becomes a GitHubFailure naming GitHub's status and its error message,
 * never the body: on success the body may hold a token. */
export async function expect<T>(response: Response, what: string): Promise<T> {
  if (response.ok) return (await response.json()) as T;
  const answer = (await response.json().catch(() => ({}))) as { message?: unknown };
  const message = typeof answer.message === "string" ? `: ${answer.message.slice(0, 200)}` : "";
  throw new GitHubFailure(response.status, `${what}: GitHub answered ${response.status}${message}`);
}

/** The installation that covers `repo`, or null when the owner did not install the App there: the App's installations are
 * the allowlist, and the gateway keeps no list of its own. */
export async function installation(repo: RepoName, jwt: string): Promise<{ id: number; bot: string } | null> {
  const response = await github(`/repos/${repo.owner}/${repo.name}/installation`, jwt);
  if (response.status === 404) return null;
  const found = await expect<{ id: number; app_slug: string }>(response, "installation lookup");
  return { id: found.id, bot: `${found.app_slug}[bot]` };
}

async function installUrl(env: Env, jwt: string): Promise<string | null> {
  const appId = env.LAND_GITHUB_APP_ID!;
  if (!slugs.has(appId)) {
    const response = await github("/app", jwt);
    if (!response.ok) return null;
    slugs.set(appId, ((await response.json()) as { slug: string }).slug);
  }
  return `https://github.com/apps/${slugs.get(appId)}/installations/new`;
}

const rank = (level: string | undefined) => (level === "write" ? 2 : level === "read" ? 1 : 0);

/** A token for exactly one repository: by name for a read, by the id the gate verified for a write, so a slug that moves
 * to another repository between the gate check and the mint cannot get a write token for the unchecked one. */
export async function mint(
  installationId: number,
  repo: RepoName,
  access: Access | "boot" | "library" | "setup" | "secrets",
  jwt: string,
  verifiedId?: number,
): Promise<{ token: string; expires_at: string; repoId: number }> {
  const target = verifiedId === undefined ? { repositories: [repo.name] } : { repository_ids: [verifiedId] };
  const asked =
    access === "boot"
      ? BOOT_PERMISSIONS
      : access === "library"
        ? LIBRARY_PERMISSIONS
        : access === "setup"
          ? SETUP_PERMISSIONS
          : access === "secrets"
            ? SECRETS_PERMISSIONS
            : PERMISSIONS[access];
  const response = await github(`/app/installations/${installationId}/access_tokens`, jwt, {
    method: "POST",
    body: { ...target, permissions: asked },
  });
  const answer = await expect<{ token: string; expires_at: string; permissions?: Record<string, string>; repositories?: { id: number }[] }>(
    response,
    `${access} token`,
  );
  const beyond = Object.entries(answer.permissions ?? {}).filter(([scope, level]) => rank(level) > rank(asked[scope]));
  if (beyond.length) throw new GitHubFailure(response.status, `GitHub granted more than asked: ${beyond.map(([s, l]) => `${s} ${l}`).join(", ")}`);
  const repoId = answer.repositories?.length === 1 ? answer.repositories[0].id : undefined;
  if (repoId === undefined || (verifiedId !== undefined && repoId !== verifiedId)) {
    throw new GitHubFailure(response.status, "GitHub did not mint the token for the repository the gate checked");
  }
  return { token: answer.token, expires_at: answer.expires_at, repoId };
}

type BranchRule = { type: string; ruleset_id: number; parameters?: Record<string, unknown> };

function refMatches(ref: string, pattern: string): boolean {
  if (pattern === "~ALL") return true;
  if (pattern === "~DEFAULT_BRANCH") return true;
  const regex = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, ".*");
  return new RegExp(`^${regex}$`).test(ref);
}

/** Whether a ruleset's ref conditions, read on their own, still cover the default branch. Anything else reads as not. */
function targets(refName: { include?: string[]; exclude?: string[] } | undefined, branch: string): boolean {
  const ref = `refs/heads/${branch}`;
  if (!refName) return false;
  return (refName.include ?? []).some((p) => refMatches(ref, p)) && !(refName.exclude ?? []).some((p) => refMatches(ref, p));
}

/** Why one ruleset's rules on the default branch do not make it the land gate; [] when they do. */
function gaps(rules: BranchRule[], branch: string): string[] {
  const pr = rules.find((rule) => rule.type === "pull_request");
  const checks = rules.find((rule) => rule.type === "required_status_checks");
  const required = (checks?.parameters?.required_status_checks as { context: string; integration_id?: number }[] | undefined) ?? [];
  const methods = pr?.parameters?.allowed_merge_methods as string[] | undefined;
  const found: string[] = [];
  if (!required.some((check) => check.context === REQUIRED_CHECK && check.integration_id === ACTIONS_APP_ID)) {
    found.push(`${branch} does not require ${REQUIRED_CHECK} from GitHub Actions`);
  } else if (checks?.parameters?.strict_required_status_checks_policy !== true) {
    found.push(`${branch} does not require branches to be up to date`);
  }
  if (!pr) found.push(`${branch} takes direct pushes`);
  else if (!(methods?.length === 1 && methods[0] === "squash")) found.push(`${branch} allows merge methods other than squash`);
  return found;
}

export type MergeMethod = "squash" | "merge" | "rebase";
export type ManagedPulls = { branch: string; method: MergeMethod };
export type ConnectionToken = { token: string; managed?: ManagedPulls };
type RepositoryPolicy = { repoId: number; reason: string | null; managed?: ManagedPulls };
type RepositoryInfo = {
  id: number; default_branch: string; private?: boolean; archived?: boolean;
  allow_squash_merge?: boolean; allow_merge_commit?: boolean; allow_rebase_merge?: boolean;
};

function managedPolicy(info: RepositoryInfo): RepositoryPolicy {
  const method = info.allow_squash_merge !== false ? "squash" : info.allow_merge_commit ? "merge" : info.allow_rebase_merge ? "rebase" : null;
  if (!method) return { repoId: info.id, reason: "No supported merge method is enabled." };
  return { repoId: info.id, reason: null, managed: { branch: info.default_branch, method } };
}

export async function gate(repo: RepoName, readToken: string, viaConnector = false): Promise<RepositoryPolicy> {
  const base = `/repos/${repo.owner}/${repo.name}`;
  const info = await expect<RepositoryInfo>(await github(base, readToken), "repository");
  const branch = info.default_branch;
  if (!branch || info.archived) return { repoId: info.id, reason: "The repository has no writable default branch." };
  const privateConnector = viaConnector && info.private === true;
  const response = await github(`${base}/rules/branches/${encodeURIComponent(branch)}?per_page=100`, readToken);
  if (privateConnector && response.status === 403) {
    const { message } = await response.clone().json<{ message?: string }>().catch(() => ({ message: "" }));
    if (/upgrade to github|make (?:this|the) repository public|not available (?:on|for) (?:your |this )?(?:current )?plan/i.test(message ?? "")) {
      return managedPolicy(info);
    }
  }
  const rules = await expect<BranchRule[]>(response, "branch rules");
  if (privateConnector && !rules.length) return managedPolicy(info);
  const byRuleset = new Map<number, BranchRule[]>();
  for (const rule of rules) byRuleset.set(rule.ruleset_id, [...(byRuleset.get(rule.ruleset_id) ?? []), rule]);
  let nearest: string[] | null = null;
  for (const [id, own] of byRuleset) {
    const missing = gaps(own, branch);
    if (missing.length) {
      if (!nearest || missing.length < nearest.length) nearest = missing;
      continue;
    }
    const ruleset = await expect<{
      name: string;
      enforcement?: string;
      conditions?: { ref_name?: { include?: string[]; exclude?: string[] } };
      rules?: BranchRule[];
      current_user_can_bypass?: string;
    }>(await github(`${base}/rulesets/${id}`, readToken), "ruleset");
    const now =
      ruleset.enforcement !== "active"
        ? [`ruleset ${ruleset.name} is ${ruleset.enforcement}`]
        : !targets(ruleset.conditions?.ref_name, branch)
          ? [`ruleset ${ruleset.name} does not target ${branch}`]
          : gaps(ruleset.rules ?? [], branch);
    if (now.length) nearest = now;
    else if (ruleset.current_user_can_bypass === "never") return { repoId: info.id, reason: null };
    else nearest = [`the land App can bypass ruleset ${ruleset.name}`];
  }
  return { repoId: info.id, reason: nearest ? nearest.join("; ") : `no active ruleset applies to ${branch}` };
}

/** One token for one repository, from the cache or freshly minted.
 *   configured? -> read token (cached, else appJwt -> installation (404 not_installed) -> mint)
 *   read:  that token
 *   write: gate with the read token (409 not_gated) -> write token for that repository id (cached, else mint)
 * The gate is checked on every write request, so a ruleset turned off stops write tokens at once. Uncached write: six
 * GitHub calls; cached: three; cached read: none. A cached token GitHub no longer accepts for the slug (revoked, or the
 * slug renamed onto another repository) is dropped and the request retried once. */
export async function installationToken(env: Env, request: TokenRequest, now: number): Promise<Minted | Refusal> {
  aim(env);
  if (!landConfigured(env)) return NO_LAND_APP;
  const { repo } = request;
  const slug = `${repo.owner}/${repo.name}`;
  const key = (access: Access) => cacheKey(env, slug, access);
  let jwt: string | undefined;
  let found: { id: number; bot: string } | null | undefined;
  const obtain = async (access: Access, repoId?: number): Promise<Held | null> => {
    const held = minted.get(key(access));
    if (held && held.expires - TOKEN_MARGIN_MS > now && (repoId === undefined || held.repoId === repoId)) return held;
    jwt ??= await landJwt(env, now);
    if (found === undefined) found = await installation(repo, jwt);
    if (!found) return null;
    const token = await mint(found.id, repo, access, jwt, repoId);
    const entry = { ...token, bot: found.bot, repo: slug, access, permissions: PERMISSIONS[access], expires: Date.parse(token.expires_at) };
    minted.set(key(access), entry);
    return entry;
  };
  const notInstalled = async (): Promise<Refusal> => {
    const url = jwt ? await installUrl(env, jwt) : null;
    return { status: 404, error: "not_installed", message: `The land App is not installed on ${slug}${url ? `; install it at ${url}` : ""}.` };
  };
  let read = await obtain("read");
  if (!read) return notInstalled();
  if (request.access === "read") return strip(read);
  let checked: { repoId: number; reason: string | null };
  try {
    checked = await gate(repo, read.token);
  } catch (error) {
    if (!(error instanceof GitHubFailure && (error.status === 401 || error.status === 404))) throw error;
    minted.delete(key("read"));
    minted.delete(key("write"));
    read = await obtain("read");
    if (!read) return notInstalled();
    checked = await gate(repo, read.token);
  }
  if (checked.reason) return { status: 409, error: "not_gated", message: `No write token for ${slug}: ${checked.reason}. Run land.py setup there first.` };
  const write = await obtain("write", checked.repoId);
  return write ? strip(write) : notInstalled();
}

export async function connectionToken(env: Env, installation: number, repo: RepoName, repoId: number, access: Access, now: number): Promise<ConnectionToken | Refusal> {
  aim(env);
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) return { status: 503, error: "not_configured", message: "The gateway has no GitHub App." };
  const slug = `${repo.owner}/${repo.name}`;
  let jwt: string | undefined;
  const obtain = async (want: Access): Promise<string> => {
    const key = `${env.GITHUB_APP_ID}:i${installation}:${repoId}:${want}`;
    const held = minted.get(key);
    if (held && held.expires - TOKEN_MARGIN_MS > now) return held.token;
    jwt ??= await appJwt(env.GITHUB_APP_ID!, env.GITHUB_APP_PRIVATE_KEY!, now);
    const token = await mint(installation, repo, want, jwt, repoId);
    minted.set(key, { ...token, bot: "", repo: slug, access: want, permissions: PERMISSIONS[want], expires: Date.parse(token.expires_at) });
    return token.token;
  };
  try {
    const read = await obtain("read");
    if (access === "read") return { token: read };
    const checked = await gate(repo, read, true);
    if (checked.repoId !== repoId) return { status: 404, error: "not_installed", message: `${slug} is no longer the repository this bot was given.` };
    if (checked.reason) return { status: 409, error: "not_gated", message: `No write to ${slug}: ${checked.reason}. Open Coding settings and select Enable for ${slug}.` };
    return { token: await obtain("write"), managed: checked.managed };
  } catch (error) {
    if (!(error instanceof GitHubFailure)) throw error;
    for (const want of ["read", "write"]) minted.delete(`${env.GITHUB_APP_ID}:i${installation}:${repoId}:${want}`);
    if (error.status === 404 || error.status === 422) return { status: 404, error: "not_installed", message: `The App's installation no longer reaches ${slug}: ${error.message}` };
    return { status: 502, error: error.status === null ? "upstream_unreachable" : "upstream_error", message: error.message };
  }
}

/** The repository's id and default branch, read with the App's read token, so only a repository the owner installed the
 * App on has one; else the Refusal. The token must have been minted for the repository the slug names now: a public
 * repository reads with any token, so a cached one for a repository since renamed away would vouch for whatever took
 * its name. A cached token GitHub stopped accepting (the App reinstalled), or one minted for another repository, is
 * dropped and the read tried once more with a new one. */
export async function installedRepository(env: Env, repo: RepoName, now: number): Promise<{ id: number; branch: string } | Refusal> {
  const key = cacheKey(env, `${repo.owner}/${repo.name}`, "read");
  try {
    for (let attempt = 0; ; attempt += 1) {
      const read = await installationToken(env, { repo, access: "read" }, now);
      if ("error" in read) return read;
      const response = await github(`/repos/${repo.owner}/${repo.name}`, read.token);
      const refused = response.status === 401 || response.status === 404;
      const info = refused ? null : await expect<{ id: number; default_branch: string }>(response, "repository");
      if (info && info.id === minted.get(key)?.repoId) return { id: info.id, branch: info.default_branch };
      minted.delete(key);
      if (attempt > 0) {
        return refused
          ? { status: 502, error: "upstream_error", message: `GitHub refused the App's new read token for ${repo.owner}/${repo.name}.` }
          : { status: 404, error: "not_installed", message: `The land App's token for ${repo.owner}/${repo.name} is for another repository.` };
      }
    }
  } catch (error) {
    if (!(error instanceof GitHubFailure)) throw error;
    return { status: 502, error: error.status === null ? "upstream_unreachable" : "upstream_error", message: error.message };
  }
}

function cacheKey(env: Env, slug: string, access: Access): string {
  return `land:${env.LAND_GITHUB_APP_ID}:${slug.toLowerCase()}:${access}`;
}

function strip(entry: Minted): Minted {
  const { token, expires_at, bot, repo, access, permissions } = entry;
  return { token, expires_at, bot, repo, access, permissions };
}

/** Who asked for a token, for the record: a machine `client()` named, or a bound Worker by its `RpcCaller` name. */
export interface Caller {
  machine: string;
  session: string | null;
  agent: string | null;
}

/** The one way a token leaves the gateway, whoever asks: the public route and `GatewayRpc.installationToken` both end
 * here, so neither can check less than the other. `body` is the untrusted `{repo, access}`; a Refusal is an answer, not
 * an error. Records one `gateway.call` row (operation `installation-token.<access>`, provider github, subject the
 * repository) and one log line; neither holds the token, and nothing GitHub said on success is relayed. */
export async function issue(env: Env, ctx: ExecutionContext, body: unknown, caller: Caller): Promise<Minted | Refusal> {
  const started = Date.now();
  const parsed = parseTokenRequest(body);
  if (typeof parsed === "string") return { status: 400, error: "invalid_params", message: parsed };
  let result: Minted | Refusal;
  try {
    result = await installationToken(env, parsed, started);
  } catch (error) {
    if (!(error instanceof GitHubFailure)) throw error;
    result = { status: 502, error: error.status === null ? "upstream_unreachable" : "upstream_error", message: error.message };
  }
  const refused = "error" in result ? result : null;
  const subject = `${parsed.repo.owner}/${parsed.repo.name}`;
  recordCall(env, ctx, {
    machine: caller.machine,
    session: caller.session,
    agent: caller.agent,
    operation: `installation-token.${parsed.access}`,
    provider: "github",
    subject,
    via: "free",
    estimateUsd: 0,
    chargedUsd: null,
    ok: !refused,
    status: refused ? refused.status : 200,
    started,
  });
  console.log(
    JSON.stringify({
      "event.name": "gateway.github_token",
      "gateway.token": caller.machine,
      "github.repository": subject,
      "github.access": parsed.access,
      "gateway.ok": !refused,
      "gateway.error": refused?.error ?? null,
      "gateway.duration_ms": Date.now() - started,
    }),
  );
  return result;
}

/** POST /v1/github/installation-token, for a machine `client()` already named: `issue` behind HTTP. Answers the Minted
 * JSON with `cache-control: no-store`, or the Refusal. */
export async function installationTokenRoute(request: Request, env: Env, ctx: ExecutionContext, machine: string): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json", message: 'The body must be {"repo": "<owner>/<name>", "access": "read" | "write"}.' }, 400);
  }
  const result = await issue(env, ctx, body, { machine, session: request.headers.get(SESSION_HEADER), agent: request.headers.get(AGENT_HEADER) });
  const headers = { "cache-control": "no-store" };
  return "error" in result ? json({ error: result.error, message: result.message }, result.status, headers) : json(result, 200, headers);
}


export interface BootReport {
  repo: RepoName;
  pr: number;
  head: string;
  outcome: BootOutcome;
  key: string;
  url: string | null;
  summary: string;
}

const BOOT_FIELDS = ["repo", "pr", "head", "outcome", "key", "url", "summary"];

/** The untrusted body of a boot report, or why it is not one. It can name neither the check, its conclusion, nor a
 * permission: those the gateway derives. */
export function parseBootReport(body: unknown): BootReport | string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "The body must be a boot report object.";
  const extra = Object.keys(body).filter((key) => !BOOT_FIELDS.includes(key));
  if (extra.length) return `Unknown field ${extra.join(", ")}: a boot report takes only ${BOOT_FIELDS.join(", ")}.`;
  const b = body as Record<string, unknown>;
  const repo = repoName(b.repo);
  if (!repo) return "repo must be one GitHub repository as <owner>/<name>.";
  if (typeof b.pr !== "number" || !Number.isSafeInteger(b.pr) || b.pr < 1) return "pr must be a pull request number.";
  if (typeof b.head !== "string" || !/^[0-9a-f]{40}$/.test(b.head)) return "head must be a full commit id.";
  if (typeof b.outcome !== "string" || !(BOOT_OUTCOMES as readonly string[]).includes(b.outcome)) return `outcome must be one of ${BOOT_OUTCOMES.join(", ")}.`;
  if (typeof b.key !== "string" || !/^[0-9a-f]{16}$/.test(b.key)) return "key must be 16 hex characters.";
  if (b.url !== null && typeof b.url !== "string") return "url must be a string or null.";
  if (b.outcome === "ready" && !b.url) return "a ready report needs the preview's url.";
  if (typeof b.summary !== "string" || b.summary.length > 200 || /[\r\n]/.test(b.summary)) return "summary must be one line of at most 200 characters.";
  return { repo, pr: b.pr, head: b.head, outcome: b.outcome as BootOutcome, key: b.key, url: (b.url as string | null) || null, summary: b.summary };
}

/** The repository's name as the preview runtime writes it into a host label (services/box/src/preview/names.ts). */
function repoKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Whether `url` is `repo`'s pull request `pr` preview on a Sprite of `org`: the host is the runtime's service label,
 * whose name part is the repository's key, or a cut of it only when the uncut label could not fit. */
export function isSpritePreview(url: string, repo: string, pr: number, org: string): boolean {
  const found = new RegExp(
    `^https://([a-z0-9](?:-?[a-z0-9])*)-pr-${pr}(?:-[a-z][a-z0-9-]{0,15})?--([a-z0-9-]+--default--${org.replace(/[^a-z0-9-]/g, "")})\\.sprites\\.app(?:/[^\\s<>"'\`]*)?$`,
  ).exec(url);
  if (!found) return false;
  const full = repoKey(repo);
  const key = found[1]!;
  const longest = full.length + `-pr-${pr}-`.length + 16 + `--${found[2]}`.length;
  return key === full || (full.startsWith(key) && longest > 63);
}

/** Writes `preview/boot` on the report's head as the land App, for a repository behind the land gate: the gate is the
 * write token's (`installationToken`), the pull request must be open with exactly that head, and a ready report's url
 * must be that pull request's preview in the owner's Sprites organization. Each call writes a new check run; the
 * newest wins. */
export async function reportBoot(env: Env, report: BootReport, now: number, scope?: { token: string; installation: number; id: number }): Promise<{ check_run: number } | Refusal> {
  const slug = `${report.repo.owner}/${report.repo.name}`;
  if (report.outcome === "ready" && !(env.SPRITES_ORG && isSpritePreview(report.url!, report.repo.name, report.pr, env.SPRITES_ORG))) {
    return env.SPRITES_ORG
      ? { status: 400, error: "invalid_params", message: `${report.url} is not pull request ${report.pr}'s preview in ${env.SPRITES_ORG}.` }
      : { status: 503, error: "not_configured", message: "The gateway has no SPRITES_ORG, so it cannot vouch for a preview's url." };
  }
  const write = scope ?? await installationToken(env, { repo: report.repo, access: "write" }, now);
  if ("error" in write) return write;
  const pull = await expect<{ state: string; head: { sha: string } }>(
    await github(`/repos/${slug}/pulls/${report.pr}`, write.token),
    "pull request",
  );
  if (pull.state !== "open") return { status: 409, error: "closed", message: `${slug}#${report.pr} is closed.` };
  if (pull.head.sha !== report.head) {
    return { status: 409, error: "stale_head", message: `${slug}#${report.pr} moved to ${pull.head.sha.slice(0, 12)}; that head gets its own report.` };
  }
  const repoId = scope?.id ?? minted.get(cacheKey(env, slug, "write"))?.repoId;
  const jwt = scope ? await appJwt(env.GITHUB_APP_ID!, env.GITHUB_APP_PRIVATE_KEY!, now) : await landJwt(env, now);
  const found = scope ? { id: scope.installation } : await installation(report.repo, jwt);
  if (!found || repoId === undefined) return { status: 404, error: "not_installed", message: `The land App is not installed on ${slug}.` };
  const boot = await mint(found.id, report.repo, "boot", jwt, repoId);
  const failed = report.outcome === "failed";
  const run = await expect<{ id: number }>(
    await github(`/repos/${slug}/check-runs`, boot.token, {
      method: "POST",
      body: {
        name: BOOT_CHECK,
        head_sha: report.head,
        status: "completed",
        conclusion: failed ? "failure" : "success",
        external_id: `land-boot/v1/${report.outcome}/${report.key}`,
        ...(report.outcome === "ready" ? { details_url: report.url } : {}),
        output: { title: failed ? "The preview failed" : report.outcome === "ready" ? "The preview is ready" : `No preview: ${report.outcome}`, summary: report.summary || report.outcome },
      },
    }),
    "check run",
  );
  return { check_run: run.id };
}

/** POST /v1/github/preview-boot, for a machine `client()` already named: `reportBoot` behind HTTP, recorded like a mint. */
export async function previewBootRoute(request: Request, env: Env, ctx: ExecutionContext, machine: string): Promise<Response> {
  const started = Date.now();
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json", message: "The body must be a boot report object." }, 400);
  }
  const parsed = parseBootReport(body);
  if (typeof parsed === "string") return json({ error: "invalid_params", message: parsed }, 400);
  if (!landConfigured(env)) return json({ error: NO_LAND_APP.error, message: NO_LAND_APP.message }, NO_LAND_APP.status);
  let result: { check_run: number } | Refusal;
  try {
    result = await reportBoot(env, parsed, started);
  } catch (error) {
    if (!(error instanceof GitHubFailure)) throw error;
    result = { status: 502, error: error.status === null ? "upstream_unreachable" : "upstream_error", message: error.message };
  }
  const refused = "error" in result ? result : null;
  recordCall(env, ctx, {
    machine,
    session: request.headers.get(SESSION_HEADER),
    agent: request.headers.get(AGENT_HEADER),
    operation: `preview-boot.${parsed.outcome}`,
    provider: "github",
    subject: `${parsed.repo.owner}/${parsed.repo.name}#${parsed.pr}`,
    via: "free",
    estimateUsd: 0,
    chargedUsd: null,
    ok: !refused,
    status: refused ? refused.status : 200,
    started,
  });
  return refused ? json({ error: refused.error, message: refused.message }, refused.status) : json(result, 200);
}
