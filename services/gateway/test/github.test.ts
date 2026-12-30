import { applyD1Migrations, env, reset, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { gitAccess, githubHappening, readLinkState, signLinkState } from "../src/connectors/github";
import type { CodingEvent, ConnectorEvent } from "../src/connector";
import { FOUNDER, accountId, type BotId } from "../src/identity";
import { Ledger, ledger } from "../src/ledger";
import { vault } from "../src/vault";
import { issueBotToken } from "../src/tokens";

const ORIGIN = "https://gw.example.com";
const realFetch = globalThis.fetch;
const rpc = exports.GatewayRpc;
let clock = Date.UTC(2093, 11, 7, 1, 0, 0);
let appKeyPem = "";

type Sent = { url: string; method: string; auth: string | null; body: string };
let sent: Sent[] = [];
let triggered: ConnectorEvent[][] = [];
let notices: CodingEvent[] = [];
let busy = false;
let taken = true;
let asks: Record<string, string> = {};
const live = () => ({
  node_id: "pr12", body: `<!-- bucky:coding ${mode} -->`, user: { type: "Bot", login: "bucky-dev[bot]" }, state: "open",
  head: { sha: head, ref: "topic", repo: { id: 501 } }, base: { ref: "main", repo: { id: 501, default_branch: "main" } },
  mergeable_state: "clean",
});

const REPOS = [
  { id: 501, full_name: "cychien/garden", private: true },
  { id: 502, full_name: "cychien/notes", private: false },
];
const visible = () => REPOS.map((repo) => ({ ...repo, permissions: { pull: true, push: repo.id === 501 } }));
let userRepos = visible();
let repositoryStatus = 200;
let mode = "auto";
let gated = false;
let ready = false;
const head = "a".repeat(40);
const rules = [
  { type: "pull_request", ruleset_id: 1, parameters: { allowed_merge_methods: ["squash"] } },
  { type: "required_status_checks", ruleset_id: 1, parameters: { required_status_checks: [{ context: "land/policy", integration_id: 15368 }], strict_required_status_checks_policy: true } },
];

let codingApi: ((one: Sent) => Response | undefined) | undefined;

function fakeGithub(one: Sent): Response {
  const response = codingApi?.(one);
  if (response) return response;
  const { url, method } = one;
  if (url === "https://github.com/login/oauth/access_token") {
    return Response.json(JSON.parse(one.body).code === "good" ? { access_token: "ghu_user" } : { error: "bad_verification_code" });
  }
  if (url === "https://api.github.com/user") return Response.json({ login: "Cychien" });
  if (url.startsWith("https://api.github.com/user/installations/77/repositories?")) {
    if (one.auth === "Bearer ghu_restricted") return Response.json({ repositories: userRepos.filter((repo) => repo.id === 502) });
    if (one.auth !== "Bearer ghu_user") return new Response(null, { status: 401 });
    if (repositoryStatus !== 200) return new Response(null, { status: repositoryStatus });
    const start = (Number(new URL(url).searchParams.get("page")) - 1) * 100;
    return Response.json({ repositories: userRepos.slice(start, start + 100) });
  }
  if (url.startsWith("https://api.github.com/user/installations")) return Response.json({ installations: [{ id: 77, account: { login: "cychien" } }] });
  const minting = /^https:\/\/api\.github\.com\/app\/installations\/(\d+)\/access_tokens$/.exec(url);
  if (minting && method === "POST") {
    if (minting[1] !== "77") return Response.json({ message: "Not Found" }, { status: 404 });
    const asked = JSON.parse(one.body) as { repository_ids?: number[]; permissions: Record<string, string> };
    const ids = asked.repository_ids ?? [];
    const access = asked.permissions.contents ?? "meta";
    return Response.json({ token: `ghs_${ids.join("-") || "all"}_${access}`, expires_at: new Date(clock + 3600_000).toISOString(), permissions: asked.permissions, repositories: ids.map((id) => ({ id })) });
  }
  if (url === "https://api.github.com/repos/cychien/garden") return Response.json({ id: 501, default_branch: "main" });
  if (url.startsWith("https://api.github.com/repos/cychien/garden/rules/branches/main")) return Response.json(gated ? rules : []);
  if (url.endsWith("/rulesets/1")) return Response.json({ name: "main", enforcement: "active", conditions: { ref_name: { include: ["~DEFAULT_BRANCH"] } }, current_user_can_bypass: "never", rules });
  if (url.endsWith("/pulls/12")) return Response.json(live());
  if (url.includes("/reviews?")) return Response.json([]);
  if (url.includes("/check-runs?")) return Response.json({ check_runs: [] });
  if (url.endsWith("/status")) return Response.json({ state: "success" });
  if (url.endsWith("/check-runs")) return Response.json({ id: 11 });
  if (url.endsWith("/graphql")) return Response.json(ready ? { errors: [{ message: "Pull request is in clean status" }] } : { data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { enabledAt: "now" } } } } });
  if (url.endsWith("/pulls/12/merge")) return Response.json({ merged: true });
  if (url.startsWith("https://github.com/cychien/garden.git/")) return new Response("001e# service=git-upload-pack\n", { status: 200, headers: { "content-type": "application/x-git-upload-pack-advertisement" } });
  return Response.json({ message: `unmocked ${method} ${url}` }, { status: 500 });
}

function gateway(path: string, init: RequestInit = {}) {
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
}

async function botToken(bot: string): Promise<string> {
  const issued = await issueBotToken(env, { account: FOUNDER, bot: bot as BotId });
  return issued.token;
}

const git = (token: string, repo: string, service = "git-upload-pack") =>
  gateway(`/git/${repo}.git/info/refs?service=${service}`, { headers: { authorization: `Basic ${btoa(`x:${token}`)}` } });

async function installed(code = "good", installation = "77", bot = "garden", app = false): Promise<Response> {
  const session = await ledger(env).createClientSession("phone");
  const { installUrl } = (await rpc.githubLinks(session, bot, app)) as { installUrl: string };
  const state = new URL(installUrl).searchParams.get("state")!;
  return gateway(`/hooks/github/installed?code=${code}&installation_id=${installation}&setup_action=install&state=${encodeURIComponent(state)}`);
}

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  appKeyPem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...pkcs8)).replace(/(.{64})/g, "$1\n")}\n-----END PRIVATE KEY-----\n`;
});

beforeEach(async () => {
  await applyD1Migrations(env.DIRECTORY, env.TEST_MIGRATIONS);
  mode = "auto";
  gated = ready = false;
  codingApi = undefined;
  sent = [];
  notices = [];
  busy = false;
  taken = true;
  asks = {};
  triggered = [];
  userRepos = visible();
  repositoryStatus = 200;
  (env as { NOTICES?: unknown }).NOTICES = {
    connectionChanged: async () => {},
    coding: async (_account: string, bot: string, event: CodingEvent) => {
      if (bot !== "garden") return false;
      if (event.type === "active") return busy ? "busy" : true;
      if (event.type === "repair" && !taken) return false;
      if ((event.type === "merged" || (event.type === "blocked" && event.approval)) && busy) return "busy";
      notices.push(event);
      return true;
    },
    unattended: async (_account: string, bot: string, session: string) => (bot === "garden" ? asks[session] : null) ?? null,
    trigger: async (_account: string, events: ConnectorEvent[]) => {
      triggered.push(events);
      return events.map((e) => ({ event: e.id, runs: 1, privateNote: null }));
    },
  };
  clock += 3600_000 * 24;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  Object.assign(env, { GITHUB_APP_PRIVATE_KEY: appKeyPem, GITHUB_APP_SLUG: "bucky-dev", GITHUB_CLIENT_ID: "Iv1.client", GITHUB_CLIENT_SECRET: "client-secret" });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    if (!/^https:\/\/(github\.com|api\.github\.com|logs\.example)\//.test(request.url)) return realFetch(input, init);
    const one: Sent = { url: request.url, method: request.method, auth: request.headers.get("authorization"), body: request.body ? await request.text() : "" };
    sent.push(one);
    return fakeGithub(one);
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  Object.assign(env, { GITHUB_APP_PRIVATE_KEY: undefined, GITHUB_APP_SLUG: undefined, GITHUB_CLIENT_ID: undefined, GITHUB_CLIENT_SECRET: undefined });
  await reset();
});

describe("what a bot's GitHub connection lets it reach", () => {
  const scope = { installation: 77, repos: [{ id: 501, slug: "cychien/garden", access: "write" as const }, { id: 502, slug: "cychien/notes", access: "read" as const }] };

  it("allows the granted repositories by id, refuses a write to a read-only one, and hides the rest", () => {
    expect(gitAccess(scope, { owner: "Cychien", name: "Garden" }, "write")).toEqual({ installation: 77, id: 501 });
    expect(gitAccess(scope, { owner: "cychien", name: "notes" }, "read")).toEqual({ installation: 77, id: 502 });
    expect(gitAccess(scope, { owner: "cychien", name: "notes" }, "write")).toEqual({ status: 403, message: expect.stringMatching(/read-only for cychien\/notes.*Can push/) });
    expect(gitAccess(scope, { owner: "cychien", name: "bot" }, "read")).toEqual({ status: 404, message: "This bot's GitHub connection does not include cychien/bot." });
    expect(gitAccess(null, { owner: "cychien", name: "garden" }, "read")).toEqual({ status: 404, message: "This bot's GitHub connection does not include cychien/garden." });
  });

  it("keeps a link state only as it was signed, and only until it expires", async () => {
    const state = await signLinkState(env, { account: FOUNDER, bot: "garden" as BotId, expiresAt: clock + 1000 });
    expect(await readLinkState(env, state, clock)).toEqual({ account: FOUNDER, bot: "garden", expiresAt: clock + 1000 });
    expect(await readLinkState(env, state, clock + 1000)).toBeNull();
    const [body, mac] = state.split(".");
    const forged = btoa(JSON.stringify({ account: "aaaaaaaaaaaaaaaa", bot: "garden", expiresAt: clock + 1000 })).replace(/=+$/, "");
    expect(await readLinkState(env, `${forged}.${mac}`, clock)).toBeNull();
    expect(await readLinkState(env, `${body}.${mac}.x`, clock)).toBeNull();
  });
});

describe("linking an installation", () => {
  it("sends the owner to install the App with a signed state", async () => {
    const session = await ledger(env).createClientSession("phone");
    const answer = (await rpc.githubLinks(session, "garden")) as { links: unknown[]; installUrl: string };
    expect(answer.links).toEqual([]);
    const url = new URL(answer.installUrl);
    expect(url.origin + url.pathname).toBe("https://github.com/apps/bucky-dev/installations/new");
    expect(await readLinkState(env, url.searchParams.get("state")!, clock)).toMatchObject({ account: FOUNDER, bot: "garden" });
    expect(await rpc.githubLinks("cs_wrong", "garden")).toEqual({ error: expect.stringContaining("Sign in again") });
  });

  it("links only an installation the person installing can see, and routes its webhooks to the account", async () => {
    const stolen = await installed("good", "99");
    expect(await stolen.text()).toContain("Your GitHub account cannot see that installation, so it was not connected.");
    const unproven = await installed("bad", "77");
    expect(await unproven.text()).toContain("GitHub did not confirm who installed the App.");
    const forged = await gateway("/hooks/github/installed?code=good&installation_id=77&state=abc.def");
    expect(await forged.text()).toContain("This link is not one Bucky made");
    const session = await ledger(env).createClientSession("phone");
    expect(((await rpc.githubLinks(session, "garden")) as { links: unknown[] }).links).toEqual([]);

    const done = await installed();
    expect([done.status, done.headers.get("location")]).toEqual([302, "https://app.example.com/bots/garden/info?section=connections&github=77"]);
    expect((await installed("good", "77", "garden", true)).headers.get("location")).toBe("bucky://connected?bot=garden&github=77");
    expect(sent.find((s) => s.url.startsWith("https://api.github.com/user/installations"))?.auth).toBe("Bearer ghu_user");
    expect(((await rpc.githubLinks(session, "garden")) as { links: unknown[] }).links).toEqual([{ installation: 77, label: "cychien" }]);
    expect(await env.DIRECTORY.prepare("SELECT provider, external, account FROM routes").all().then((r) => r.results)).toEqual([{ provider: "github", external: "77", account: FOUNDER }]);
  });

  it("adds who installed to a link made before it was kept", async () => {
    const box = vault(env, FOUNDER);
    await runInDurableObject(box, (_, state) => {
      state.storage.sql.exec("CREATE TABLE github_links (installation INTEGER PRIMARY KEY, label TEXT NOT NULL, created_at INTEGER NOT NULL)");
      state.storage.sql.exec("INSERT INTO github_links VALUES (77, 'cychien', 1)");
    });
    expect(await box.githubAudience(FOUNDER, 77, 501)).toEqual({ installer: null, bots: [] });
    await box.githubLinked(77, "cychien", "Cychien");
    expect(await box.githubAudience(FOUNDER, 77, 501)).toEqual({ installer: "Cychien", bots: [] });
  });

  it("says an organization's install waits for its owners", async () => {
    const session = await ledger(env).createClientSession("phone");
    const { installUrl } = (await rpc.githubLinks(session, "garden")) as { installUrl: string };
    const state = new URL(installUrl).searchParams.get("state")!;
    const answer = await gateway(`/hooks/github/installed?setup_action=request&state=${encodeURIComponent(state)}`);
    expect(await answer.text()).toContain("GitHub sent your request to install the App to the organization's owners.");
  });
});

describe("a bot's repositories, through the git proxy", () => {
  it("limits the picker and grants to the signed-in user's current repositories and access", async () => {
    const session = await ledger(env).createClientSession("phone");
    await installed();
    userRepos = userRepos.filter((repo) => repo.id === 502);
    expect(await rpc.githubRepos(session, 77)).toEqual([{ id: 502, slug: "cychien/notes", private: false, access: "read" }]);
    expect(await rpc.githubAttach(session, "garden", 77, [{ id: 501, access: "read" }])).toHaveProperty("error");
    expect(await rpc.githubAttach(session, "garden", 77, [{ id: 502, access: "write" }])).toHaveProperty("error");
  });

  it("isolates two accounts sharing an installation and a bot name", async () => {
    const session = await ledger(env).createClientSession("phone");
    const token = await botToken("garden");
    await installed();
    await rpc.githubAttach(session, "garden", 77, [{ id: 501, access: "write" }]);
    expect((await git(token, "cychien/garden")).status).toBe(200);

    const second = accountId("abbbbbbbbbbbbbbb");
    const store = vault(env, second);
    const other = await ledger(env, second).createClientSession("phone", `cs2.${second}.`);
    await store.githubLinked(77, "cychien", "Restricted");
    await store.ownerGithubSet(second, { login: "Restricted", access: "ghu_restricted", refresh: null, expiresAt: null });
    expect(await rpc.githubRepos(other, 77)).toEqual([{ id: 502, slug: "cychien/notes", access: "read", private: false }]);
    expect(await rpc.githubAttach(other, "garden", 77, [{ id: 501, access: "read" }])).toHaveProperty("error");
    expect(await rpc.githubAttach(other, "garden", 77, [{ id: 502, access: "read" }])).toHaveProperty("repos");
    expect(await rpc.githubConnection(other, "garden")).toMatchObject({ repos: [{ id: 502, access: "read" }] });
    expect(await rpc.githubConnection(session, "garden")).toMatchObject({ repos: [{ id: 501, access: "write" }] });
  });

  it("follows the user token's pages and skips entries without confirmed pull access", async () => {
    const session = await ledger(env).createClientSession("phone");
    await installed();
    userRepos = [...Array.from({ length: 100 }, (_, i) => ({ id: i + 1, full_name: "org/project-" + i, private: true, permissions: { pull: false, push: true } })), ...visible()];
    expect(await rpc.githubRepos(session, 77)).toMatchObject([{ id: 501, access: "write" }, { id: 502, access: "read" }]);
    expect(sent.filter((s) => s.url.includes("/77/repositories")).map((s) => s.auth)).toEqual(["Bearer ghu_user", "Bearer ghu_user"]);
  });

  it("downgrades a saved grant before a write, and denies unverified access even with a warm installation token", async () => {
    const session = await ledger(env).createClientSession("phone");
    const token = await botToken("garden");
    await installed();
    await rpc.githubAttach(session, "garden", 77, [{ id: 501, access: "write" }]);
    expect(await rpc.githubGrants(FOUNDER, "garden" as BotId)).toEqual([{ slug: "cychien/garden", access: "write" }]);
    userRepos[0]!.permissions.push = false;
    expect(await rpc.githubGrants(FOUNDER, "garden" as BotId)).toEqual([{ slug: "cychien/garden", access: "read" }]);
    expect((await git(token, "cychien/garden")).status).toBe(200);
    expect(await rpc.githubConnection(session, "garden")).toMatchObject({ repos: [{ id: 501, access: "read" }] });
    codingApi = undefined;
    sent = [];
    expect((await git(token, "cychien/garden", "git-receive-pack")).status).toBe(403);
    const headers = { authorization: "Bearer " + token };
    expect((await gateway("/github/api/repos/cychien/garden/issues", { method: "POST", headers })).status).toBe(403);
    for (const status of [401, 403, 404, 500]) {
      repositoryStatus = status;
      expect(await rpc.githubGrants(FOUNDER, "garden" as BotId)).toBeNull();
      expect((await git(token, "cychien/garden")).status).toBe(404);
      expect(await rpc.githubEvent("issues", "unverified", JSON.stringify(ISSUE))).toEqual({ bots: 0 });
    }
    repositoryStatus = 200;
    userRepos[0]!.id = 800;
    expect((await git(token, "cychien/garden")).status).toBe(404);
    userRepos = visible();
    await vault(env, FOUNDER).ownerGithubForget();
    expect((await git(token, "cychien/garden")).status).toBe(404);
    expect(sent.every((s) => s.url.includes("/user/installations/"))).toBe(true);
  });

  it("stops git, REST and webhook delivery when the user's repository access ends", async () => {
    const session = await ledger(env).createClientSession("phone");
    const token = await botToken("garden");
    await installed();
    await rpc.githubAttach(session, "garden", 77, [{ id: 501, access: "write" }]);
    expect((await git(token, "cychien/garden")).status).toBe(200);
    userRepos = [];
    codingApi = undefined;
    sent = [];
    expect((await git(token, "cychien/garden")).status).toBe(404);
    expect((await gateway("/github/api/repos/cychien/garden", { headers: { authorization: "Bearer " + token } })).status).toBe(404);
    expect(await rpc.githubEvent("issues", "lost", JSON.stringify(ISSUE))).toEqual({ bots: 0 });
    expect(sent.every((s) => s.url.includes("/user/installations/"))).toBe(true);
  });

  it("applies the same bot scope on spare, dedicated and renamed founder machines", async () => {
    const session = await ledger(env).createClientSession("phone");
    const machines = ["spare-0011223344", "bot-garden", "renamed", "project-other"];
    const tokens = await Promise.all(machines.map((machine) => ledger(env).createToken(machine, "garden")));
    for (const token of tokens) {
      const headers = { authorization: "Bearer " + token };
      const post = (path: string, body: unknown) => gateway(path, { method: "POST", headers, body: JSON.stringify(body) });
      expect((await post("/v1/sprites/token", { sprite: "project-another" })).status).toBe(403);
      for (const action of ["installation-token", "setup-token", "deploy-secrets", "preview-boot"]) {
        expect((await post("/v1/github/" + action, { repo: "cychien/garden", access: "read" })).status).toBe(403);
      }
      expect((await git(token, "cychien/garden")).status).toBe(404);
      expect(sent).toEqual([]);
    }
    await installed();
    await rpc.githubAttach(session, "garden", 77, [{ id: 501, access: "read" }]);
    for (const token of tokens) {
      expect((await git(token, "cychien/garden")).status).toBe(200);
      expect((await git(token, "cychien/garden", "git-receive-pack")).status).toBe(403);
      expect((await git(token, "cychien/notes")).status).toBe(404);
    }
    await rpc.editConnector(session, "garden", "github", { op: "toggle", enabled: false });
    codingApi = undefined;
    sent = [];
    expect(await rpc.githubGrants(FOUNDER, "garden" as BotId)).toBeNull();
    for (const token of tokens) expect((await git(token, "cychien/garden")).status).toBe(404);
    expect(await rpc.githubEvent("issues", "paused", JSON.stringify(ISSUE))).toEqual({ bots: 0 });
    expect(sent).toEqual([]);
    await ledger(env).revokeToken(machines[0]!);
    expect((await git(tokens[0]!, "cychien/garden")).status).toBe(401);
  });

  it("withholds management privileges from old unclassified tokens", async () => {
    const book = ledger(env);
    const token = await book.createToken("old-machine");
    const assigned = await book.createToken("spare-1122334455", "garden");
    const dedicated = await book.createToken("bot-garden");
    await runInDurableObject(book, (_, state) => {
      state.storage.sql.exec("ALTER TABLE tokens DROP COLUMN kind");
      new Ledger(state, env);
    });
    expect(await book.tokenOwner(token)).toMatchObject({ kind: "unclassified" });
    expect(await book.tokenOwner(assigned)).toMatchObject({ kind: "bot", bot: "garden" });
    expect(await book.tokenOwner(dedicated)).toMatchObject({ kind: "bot" });
    const headers = { authorization: "Bearer " + token };
    expect((await git(token, "cychien/garden")).status).toBe(403);
    expect((await git(assigned, "cychien/garden")).status).toBe(404);
    expect((await git(dedicated, "cychien/garden")).status).toBe(404);
    expect((await gateway("/v1/github/installation-token", { method: "POST", headers, body: "{}" })).status).toBe(403);
    expect((await gateway("/v1/sprites/token", { method: "POST", headers, body: JSON.stringify({ sprite: "project-another" }) })).status).toBe(403);
    expect(sent).toEqual([]);
  });

  it("gives the bot the picked repositories by GitHub's own ids and names, and only those", async () => {
    const session = await ledger(env).createClientSession("phone");
    expect(await rpc.githubRepos(session, 77)).toEqual({ error: "Connect that GitHub account first." });
    await installed();
    expect(await rpc.githubRepos(session, 77)).toEqual([{ id: 501, slug: "cychien/garden", private: true, access: "write" }, { id: 502, slug: "cychien/notes", private: false, access: "read" }]);
    expect(await rpc.githubAttach(session, "garden", 77, [{ id: 999, access: "write" }])).toEqual({ error: "One of those repositories is not in the installation any more. Reload and pick again." });
    expect(await rpc.githubAttach(session, "garden", 77, [])).toEqual({ error: "Pick at least one repository." });
    expect(await rpc.githubAttach(session, "garden", 77, [{ id: 501, access: "admin" as "write" }])).toEqual({ error: "Pick repositories, each read or write." });
    expect(await rpc.githubAttach(session, "garden", 77, [{ id: 501, access: "write" }, { id: 502, access: "read" }])).toEqual({
      label: "cychien",
      repos: [{ id: 501, slug: "cychien/garden", access: "write" }, { id: 502, slug: "cychien/notes", access: "read" }],
    });
    expect(await rpc.githubConnection(session, "garden")).toEqual({ installation: 77, label: "cychien", repos: [{ id: 501, slug: "cychien/garden", access: "write" }, { id: 502, slug: "cychien/notes", access: "read" }] });
    expect(await rpc.githubConnection(session, "seo")).toBeNull();
  });

  it("clones a granted repository with a token for that repository id, and refuses the rest", async () => {
    const session = await ledger(env).createClientSession("phone");
    const token = await botToken("garden");
    expect(await (await git(token, "cychien/garden")).text()).toContain("This bot's GitHub connection does not include cychien/garden.");
    await installed();
    await rpc.githubAttach(session, "garden", 77, [{ id: 501, access: "write" }, { id: 502, access: "read" }]);
    codingApi = undefined;
    sent = [];

    const clone = await git(token, "cychien/garden");
    expect([clone.status, await clone.text()]).toEqual([200, "001e# service=git-upload-pack\n"]);
    const mint = sent.find((s) => s.url.endsWith("/access_tokens"))!;
    expect(JSON.parse(mint.body)).toEqual({ repository_ids: [501], permissions: { metadata: "read", contents: "read", pull_requests: "read", checks: "read", statuses: "read", actions: "read" } });
    expect(sent.at(-1)).toMatchObject({ url: "https://github.com/cychien/garden.git/info/refs?service=git-upload-pack", auth: `Basic ${btoa("x-access-token:ghs_501_read")}` });

    const other = await git(token, "cychien/bot");
    expect([other.status, await other.text()]).toEqual([404, "This bot's GitHub connection does not include cychien/bot.\n"]);
    const readOnly = await git(token, "cychien/notes", "git-receive-pack");
    expect(readOnly.headers.get("content-type")).toMatch(/^text\/plain/);
    const message = (await readOnly.text()).trim();
    expect([readOnly.status, message]).toEqual([403, expect.stringMatching(/read-only for cychien\/notes.*Can push.*Connections > GitHub/)]);
    const pr = await gateway("/github/api/repos/cychien/notes/pulls", { method: "POST", headers: { authorization: "Bearer " + token } });
    expect([pr.status, await pr.json()]).toEqual([403, { message }]);
    const ungated = await git(token, "cychien/garden", "git-receive-pack");
    expect([ungated.status, await ungated.text()]).toEqual([403, "No write to cychien/garden: no active ruleset applies to main. Open Coding settings and select Enable for cychien/garden.\n"]);
    const otherBot = await git(await botToken("seo"), "cychien/garden");
    expect(otherBot.status).toBe(404);

    expect(await rpc.githubDetach(session, "garden")).toEqual({ ok: true });
    expect((await git(token, "cychien/garden")).status).toBe(404);
  });
});

const ISSUE = {
  action: "opened",
  issue: { number: 12, title: "Roses wilt", body: "The roses by the gate wilt by noon.", html_url: "https://github.com/cychien/garden/issues/12", state: "open", user: { login: "ana" }, labels: [{ name: "bug" }, { name: "beds" }] },
  repository: { id: 501, full_name: "cychien/garden" },
  sender: { login: "ana", type: "User" },
  installation: { id: 77 },
};
const PULL = {
  action: "closed",
  pull_request: { number: 13, title: "Water on Fridays", body: "Moves watering.", html_url: "https://github.com/cychien/garden/pull/13", state: "closed", merged: true, draft: false, user: { login: "cychien" }, labels: [], head: { ref: "bot/watering" }, base: { ref: "main" } },
  repository: { id: 501, full_name: "cychien/garden" },
  sender: { login: "cychien", type: "User" },
  installation: { id: 77 },
};

describe("what Actions keeps outside GitHub's API", () => {
  const signed = "https://logs.example/job-77?sig=secret";

  async function setup(location: string | null = signed) {
    const session = await ledger(env).createClientSession("phone");
    const headers = { authorization: "Bearer " + (await botToken("garden")) };
    await installed();
    await rpc.githubAttach(session, "garden", 77, [{ id: 501, access: "read" }]);
    codingApi = ({ url }) => {
      if (url === signed) return new Response("2093-12-07T01:00:00.0000000Z ##[error]expected 1, got 2\n", { headers: { "content-type": "text/plain" } });
      if (/\/actions\/|\/contents\//.test(url)) return new Response(null, { status: 302, headers: location ? { location } : {} });
      return undefined;
    };
    return (path: string, init: RequestInit = {}) => gateway("/github/api/repos/cychien/garden" + path, { headers, ...init });
  }

  it.each(["/actions/jobs/77/logs", "/actions/runs/7/logs", "/actions/runs/7/attempts/2/logs", "/actions/artifacts/9/zip"])("hands the bot %s without its token reaching the other host", async (path) => {
    const api = await setup();
    const response = await api(path);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("##[error]expected 1, got 2");
    expect(response.headers.get("location")).toBeNull();
    const asked = sent.filter((c) => c.url === signed);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.auth).toBeNull();
  });

  it("follows no other redirect, and none to a plain address", async () => {
    const api = await setup();
    expect((await api("/contents/README.md")).status).toBe(502);
    expect(sent.some((c) => c.url === signed)).toBe(false);
    const plain = await setup("http://logs.example/job-77");
    expect((await plain("/actions/jobs/77/logs")).status).toBe(502);
    const none = await setup(null);
    expect((await none("/actions/jobs/77/logs")).status).toBe(502);
  });

  it("says so when the download itself fails", async () => {
    const api = await setup();
    const answer = codingApi!;
    codingApi = (one) => (one.url === signed ? new Response("expired", { status: 403 }) : answer(one));
    const response = await api("/actions/jobs/77/logs");
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ message: "GitHub did not hand out this download. Try again." });
  });
});

describe("GitHub events, to the bots whose connection grants the repository", () => {
  it("keeps what a rule matches and a run reads, and drops what no rule takes", () => {
    expect(githubHappening("issues", ISSUE)).toEqual({
      installation: 77,
      repoId: 501,
      kind: "github.issue",
      place: "cychien/garden",
      source: "GitHub cychien/garden#12",
      actor: "ana",
      text: "Roses wilt\n\nThe roses by the gate wilt by noon.",
      fields: { action: "opened", number: "12", title: "Roses wilt", author: "ana", state: "open", url: "https://github.com/cychien/garden/issues/12", labels: "bug, beds" },
    });
    expect(githubHappening("pull_request", PULL)?.fields).toEqual({
      action: "closed", number: "13", title: "Water on Fridays", author: "cychien", state: "closed", url: "https://github.com/cychien/garden/pull/13", draft: "no", merged: "yes", branch: "bot/watering", base: "main",
    });
    const review = { ...PULL, action: "submitted", review: { state: "CHANGES_REQUESTED", body: "Not on Fridays.", html_url: "https://github.com/cychien/garden/pull/13#pullrequestreview-1" } };
    expect(githubHappening("pull_request_review", review)).toMatchObject({
      kind: "github.pull_request",
      text: "Water on Fridays\n\nNot on Fridays.",
      fields: { action: "submitted", review: "changes_requested", url: "https://github.com/cychien/garden/pull/13#pullrequestreview-1" },
    });
    expect(githubHappening("issues", { ...ISSUE, action: "assigned" })).toBeNull();
    expect(githubHappening("issues", { ...ISSUE, sender: { login: "bucky-dev[bot]", type: "Bot" } })).toBeNull();
    expect(githubHappening("issues", { ...ISSUE, issue: { ...ISSUE.issue, pull_request: {} } })).toBeNull();
    expect(githubHappening("push", ISSUE)).toBeNull();
    expect(githubHappening("issues", { ...ISSUE, installation: undefined })).toBeNull();
  });

  it("reaches only the bots given that repository, in the accounts that linked the installation, and knows the owner", async () => {
    const session = await ledger(env).createClientSession("phone");
    expect(await rpc.githubEvent("issues", "d-0", JSON.stringify(ISSUE))).toEqual({ bots: 0 });
    await installed();
    await rpc.githubAttach(session, "garden", 77, [{ id: 501, access: "write" }]);
    await rpc.githubAttach(session, "seo", 77, [{ id: 502, access: "read" }]);

    expect(await rpc.githubEvent("issues", "d-1", JSON.stringify(ISSUE))).toEqual({ bots: 1 });
    expect(triggered).toEqual([[{
      id: "d-1",
      kind: "github.issue",
      bot: "garden",
      connection: "github",
      actor: { id: "ana", name: "ana", isOwner: false },
      place: "cychien/garden",
      source: "GitHub cychien/garden#12",
      text: "Roses wilt\n\nThe roses by the gate wilt by noon.",
      fields: { action: "opened", number: "12", title: "Roses wilt", author: "ana", state: "open", url: "https://github.com/cychien/garden/issues/12", labels: "bug, beds" },
      reply: null,
      at: clock,
    }]]);
    triggered = [];
    expect(await rpc.githubEvent("pull_request", "d-2", JSON.stringify(PULL))).toEqual({ bots: 1 });
    expect(triggered[0]![0]).toMatchObject({ kind: "github.pull_request", bot: "garden", actor: { id: "cychien", isOwner: true } });

    triggered = [];
    expect(await rpc.githubEvent("issues", "d-3", JSON.stringify({ ...ISSUE, repository: { id: 503, full_name: "cychien/bot" } }))).toEqual({ bots: 0 });
    expect(await rpc.githubEvent("issues", "d-4", JSON.stringify({ ...ISSUE, installation: { id: 99 } }))).toEqual({ bots: 0 });
    expect(await rpc.githubEvent("issues", "d-5", "not json")).toEqual({ bots: 0 });
    expect(triggered).toEqual([]);

    await rpc.githubDetach(session, "garden");
    expect(await rpc.githubEvent("issues", "d-6", JSON.stringify(ISSUE))).toEqual({ bots: 0 });
  });
});

describe("Coding auto-merge", () => {
  const repo = "cychien/garden";
  async function setup() {
    const session = await ledger(env).createClientSession("phone");
    const token = await botToken("garden");
    await installed();
    await rpc.githubAttach(session, "garden", 77, [{ id: 501, access: "write" }]);
    gated = true;
    const publish = (extra: object = {}) => gateway("/github/auto-merge", {
      method: "POST", headers: { authorization: "Bearer " + token },
      body: JSON.stringify({ repo, number: 12, head, review: false, ...extra }),
    });
    return { session, publish, token };
  }

  const deliver = (name: string, data: object, id = "delivery") => rpc.githubEvent(name, id, JSON.stringify({
    ...PULL, pull_request: { number: 12, head: { sha: head } }, ...data,
  }));
  async function run() {
    clock += 6000;
    await runInDurableObject(vault(env, FOUNDER), instance => instance.alarm());
  }

  function privateRepository() {
    const info = { id: 501, private: true, default_branch: "main", allow_auto_merge: false, allow_squash_merge: true };
    const ci = { check_runs: [{ name: "build", status: "in_progress", conclusion: null as string | null }] };
    const reviews: { user: { login: string }; state: string; commit_id: string }[] = [];
    const status = { state: "pending", total_count: 0 };
    let failure = "Upgrade to GitHub Pro or make this repository public to enable this feature.";
    codingApi = ({ url, method }) => {
      if (url.endsWith("/repos/" + repo)) return Response.json(info);
      if (url.includes("/rules/branches/")) return Response.json({ message: failure }, { status: 403 });
      if (url.includes("/check-runs?")) return Response.json(ci);
      if (url.includes("/reviews?")) return Response.json(reviews);
      if (url.endsWith("/status")) return Response.json(status);
      if (url.endsWith("/pulls") && method === "POST") return Response.json({ ...live(), number: 12 });
      if (url.endsWith("/pulls/12")) return Response.json({ ...live(), mergeable: true });
    };
    return { info, ci, reviews, status, refuse: () => { failure = "Resource not accessible by integration"; } };
  }

  it("identifies automatic cards only for the publishing bot, PR and exact head", async () => {
    const { publish } = await setup();
    const automatic = (bot = "garden", slug = repo, number = 12, sha = head) =>
      rpc.githubAutoMerge(FOUNDER, bot as BotId, slug, number, sha);
    expect(await automatic()).toBe(false);
    expect((await publish()).status).toBe(200);
    expect(await automatic("garden", repo.toUpperCase())).toBe(true);
    expect(await automatic("other")).toBe(false);
    expect(await automatic("garden", "cychien/other")).toBe(false);
    expect(await automatic("garden", repo, 13)).toBe(false);
    expect(await automatic("garden", repo, 12, "d".repeat(40))).toBe(false);
    mode = "review";
    expect((await publish({ review: true })).status).toBe(200);
    expect(await automatic()).toBe(false);
  });

  it("ships private PRs with no native rulesets or auto-merge, waiting for the current CI", async () => {
    const { session, publish } = await setup();
    const { ci } = privateRepository();
    expect(await rpc.githubCoding(session, "garden", repo, 501, null)).toEqual({ state: "ready" });
    expect(await (await publish()).json()).toEqual({ state: "watching" });
    await run();
    const mutations = () => sent.filter(c => c.url.endsWith("/graphql") || c.url.endsWith("/merge"));
    expect(mutations()).toHaveLength(0);
    ci.check_runs[0] = { name: "build", status: "completed", conclusion: "success" };
    await deliver("check_run", { action: "completed", check_run: { head_sha: head } });
    clock += 60_000;
    await run();
    expect(mutations()).toHaveLength(1);
    expect(JSON.parse(mutations()[0]!.body)).toEqual({ sha: head, merge_method: "squash" });
  });

  it("only accepts topic pushes and PR edits on managed private repositories", async () => {
    const { token } = await setup();
    const { refuse, info } = privateRepository();
    const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
    const api = (route: string, method: string, data: object) =>
      gateway("/github/api/repos/" + repo + route, { method, headers, body: JSON.stringify(data) });
    const push = (...refs: string[]) => {
      const commands = refs.map((ref, i) => {
        const command = `${"0".repeat(40)} ${head} refs/${ref}${i ? "" : "\0 report-status side-band-64k"}\n`;
        return (command.length + 4).toString(16).padStart(4, "0") + command;
      });
      return gateway("/git/" + repo + ".git/git-receive-pack", { method: "POST", headers, body: commands.join("") + "0000PACK" });
    };
    expect((await git(token, repo, "git-receive-pack")).status).toBe(200);
    expect((await push("heads/feat/new")).status).toBe(200);
    expect((await push("heads/main")).status).toBe(403);
    expect((await push("heads/ok", "heads/main")).status).toBe(403);
    expect((await push("tags/deploy")).status).toBe(403);
    expect((await api("/pulls", "POST", { title: "Work", head: "topic", base: "main" })).status).toBe(200);
    expect((await api("/pulls/12", "PATCH", { title: "Edited" })).status).toBe(200);
    expect((await api("/pulls/12", "PATCH", { base: "main" })).status).toBe(403);
    expect((await api("/pulls/12/merge", "PUT", { sha: head })).status).toBe(403);
    expect((await api("/git/refs/heads/main", "PATCH", { sha: head })).status).toBe(403);
    expect(sent.filter(c => c.url.endsWith("/git-receive-pack"))).toHaveLength(1);
    expect(sent.filter(c => c.url.endsWith("/merge"))).toHaveLength(0);
    info.private = false;
    expect((await push("heads/feat/new")).status).not.toBe(200);
    info.private = true;
    refuse();
    expect((await push("heads/feat/new")).status).not.toBe(200);
    info.id = 502;
    expect((await push("heads/feat/new")).status).not.toBe(200);
  });

  it("waits for approval on the actual private PR, outstanding requests and commit statuses", async () => {
    const { publish } = await setup();
    mode = "review";
    const { reviews, ci, status } = privateRepository();
    ci.check_runs = [];
    expect(await (await publish({ review: true })).json()).toEqual({ state: "review" });
    reviews.push({ user: { login: "Cychien" }, state: "APPROVED", commit_id: "e".repeat(40) });
    const check = async () => {
      await deliver("pull_request_review", { action: "submitted", review: { state: "approved" } });
      clock += 60_000;
      await run();
      return sent.filter(c => c.url.endsWith("/merge")).length;
    };
    expect(await check()).toBe(0);
    reviews.push({ user: { login: "Cychien" }, state: "APPROVED", commit_id: head });
    reviews.push({ user: { login: "reviewer" }, state: "CHANGES_REQUESTED", commit_id: head });
    expect(await check()).toBe(0);
    reviews.push({ user: { login: "reviewer" }, state: "DISMISSED", commit_id: head });
    status.total_count = 1;
    expect(await check()).toBe(0);
    status.state = "success";
    expect(await check()).toBe(1);
    expect(sent.some(c => c.url.endsWith("/graphql"))).toBe(false);
  });

  it("gives CI time to start and ships a private repo without checks using its enabled merge method", async () => {
    const { publish } = await setup();
    const { info, ci } = privateRepository();
    Object.assign(info, { allow_squash_merge: false, allow_merge_commit: true });
    ci.check_runs = [];
    expect(await (await publish()).json()).toEqual({ state: "watching" });
    await run();
    expect(sent.some(c => c.url.endsWith("/merge"))).toBe(false);
    clock += 60_000;
    await run();
    const merges = sent.filter(c => c.url.endsWith("/merge"));
    expect(merges).toHaveLength(1);
    expect(JSON.parse(merges[0]!.body)).toEqual({ sha: head, merge_method: "merge" });
  });

  it("dispatches failing CI without merging a private PR", async () => {
    const { publish } = await setup();
    const { ci } = privateRepository();
    ci.check_runs[0] = { name: "test", status: "completed", conclusion: "failure" };
    await publish();
    for (let i = 0; i < 2; i++) {
      await deliver("check_run", { action: "completed", check_run: { head_sha: head } });
      clock += 60_000;
      await run();
    }
    expect(notices).toEqual([expect.objectContaining({ type: "repair", reasons: ["failed CI"] })]);
    expect(sent.some(c => /graphql$|\/merge$/.test(c.url))).toBe(false);
  });

  it("waits for the owner on GitHub and merges only their latest approved commit", async () => {
    const { publish } = await setup();
    const org = env.SPRITES_ORG;
    try {
      Object.assign(env, { SPRITES_ORG: "example" });
      mode = "visual";
      const preview = "https://garden-pr-12--bot-garden--default--example.sprites.app/pricing";
      const key = "123456789abcdef0";
      expect((await publish({ review: true, preview: "https://unrelated.example/", key })).status).toBe(400);
      expect(await (await publish({ review: true, preview, key })).json()).toEqual({ state: "review" });
      const check = sent.find(c => c.url.endsWith("/check-runs"))!;
      expect(JSON.parse(check.body)).toMatchObject({ head_sha: head, details_url: preview, external_id: "land-boot/v1/ready/" + key });
      expect(check.auth).toBe("Bearer ghs_501_meta");
      const reviews = [{ state: "APPROVED", user: { login: "cychien" }, commit_id: "b".repeat(40) },
        { state: "APPROVED", user: { login: "other" }, commit_id: head }];
      codingApi = c => c.url.includes("/reviews?") ? Response.json(reviews) : undefined;
      const review = () => deliver("pull_request_review", { action: "submitted", review: { state: "approved" } });
      await review();
      await run();
      reviews.push({ state: "APPROVED", user: { login: "cychien" }, commit_id: head });
      reviews.push({ state: "DISMISSED", user: { login: "cychien" }, commit_id: head });
      await review();
      await run();
      expect(sent.some(c => /graphql$|\/merge$/.test(c.url))).toBe(false);
      reviews.push({ state: "APPROVED", user: { login: "cychien" }, commit_id: head });
      await review();
      await run();
      const writes = sent.filter(c => /reviews|graphql$|\/merge$/.test(c.url) && c.method !== "GET");
      expect(writes).toHaveLength(1);
      expect(writes[0]!.auth).toBe("Bearer ghs_501_write");
      expect(JSON.parse(writes[0]!.body)).toEqual({ sha: head, merge_method: "squash" });
    } finally {
      Object.assign(env, { SPRITES_ORG: org });
    }
  });

  it("coalesces CI and trusted feedback, ignores replays and stops after disconnect", async () => {
    const { session, publish } = await setup();
    expect((await publish()).status).toBe(200);
    const checks = [{ name: "land/policy", conclusion: "failure" }];
    codingApi = c => c.url.includes("/check-runs?") ? Response.json({ check_runs: checks }) : undefined;
    const feedback = { action: "created", comment: { body: "Please fix", commit_id: head } };
    await deliver("pull_request_review_comment", { ...feedback, sender: { login: "stranger", type: "User" } });
    await deliver("pull_request_review_comment", { ...feedback, sender: { login: "ci", type: "Bot" } });
    await run();
    expect(notices).toEqual([]);
    checks.push({ name: "build", conclusion: "failure" });
    const ci = () => deliver("check_run", { action: "completed", check_run: { head_sha: head } });
    await ci();
    await deliver("pull_request_review_comment", feedback);
    await run();
    await ci();
    await deliver("pull_request_review_comment", feedback);
    await run();
    expect(notices).toEqual([{ type: "repair", reasons: ["review feedback", "failed CI"], repo, number: 12, head, id: "delivery" }]);
    checks.pop();
    await deliver("issue_comment", { action: "created", issue: { number: 12, pull_request: {} }, comment: { body: "follow up" } }, "next");
    await run();
    expect(notices[1]).toMatchObject({ type: "repair", reasons: ["review feedback"], id: "next" });
    await rpc.githubDetach(session, "garden");
    await deliver("pull_request_review_comment", feedback, "later");
    await run();
    expect(notices).toHaveLength(2);
  });

  it.each(["merged", "squashed", "closed"])("continues a stack safely when the parent is %s", async outcome => {
    const { publish } = await setup();
    let closed = false;
    let base = "topic";
    let childHead = "b".repeat(40);
    const baseSha = "c".repeat(40);
    codingApi = one => {
      const pull = live();
      if (one.url.endsWith("/pulls/12")) return Response.json({ ...pull, state: closed ? "closed" : "open", merged: closed && outcome !== "closed" });
      if (one.url.endsWith("/pulls/13")) {
        if (one.method === "PATCH") base = JSON.parse(one.body).base;
        return Response.json({ ...pull, node_id: "pr13", base: { ...pull.base, ref: base, sha: baseSha }, head: { ...pull.head, ref: "layer", sha: childHead } });
      }
      if (one.url.includes(`/compare/${baseSha}...`)) return Response.json({ behind_by: outcome === "squashed" && childHead[0] === "b" ? 1 : 0 });
      if (one.url.endsWith("/merges")) {
        const parents = [{ sha: childHead }, { sha: baseSha }];
        childHead = "d".repeat(40);
        return Response.json({ sha: childHead, parents }, { status: 201 });
      }
      return undefined;
    };
    const child = () => publish({ number: 13, parent: base === "main" ? undefined : 12, head: childHead });
    expect((await child()).status).toBe(409);
    expect((await publish()).status).toBe(200);
    expect(await (await child()).json()).toEqual({ state: "stacked" });
    await run();
    expect(base).toBe("topic");
    const armed = () => sent.filter(c => c.url.endsWith("/graphql")).map(c => JSON.parse(c.body).variables.id);
    expect(armed()).toEqual(["pr12"]);
    closed = true;
    await deliver("pull_request", { action: "closed", sender: { login: "bucky-dev[bot]", type: "Bot" } });
    await run();
    if (outcome === "closed") {
      expect(base).toBe("topic");
      expect(armed()).toEqual(["pr12"]);
      expect(notices).toContainEqual(expect.objectContaining({ type: "blocked", number: 13 }));
      return;
    }
    expect(base).toBe("main");
    expect(notices).toContainEqual({ type: "merged", repo, number: 12, head });
    if (outcome === "squashed") {
      expect(armed()).toEqual(["pr12"]);
      expect(JSON.parse(sent.find((c) => c.url.endsWith("/merges"))!.body)).toEqual({ base: "layer", head: "main" });
      await run();
    }
    expect(notices).not.toContainEqual(expect.objectContaining({ type: "repair" }));
    expect(armed()).toEqual(["pr12", "pr13"]);
    expect(JSON.parse(sent.filter(c => c.url.endsWith("/graphql")).at(-1)!.body).variables.head).toBe(childHead);
  });

  it("allows a revision to disarm only a tracked automatic PR on the exact head", async () => {
    const { publish } = await setup();
    codingApi = c => {
      if (c.url.endsWith("/pulls/12")) return Response.json({ ...live(), auto_merge: {} });
      if (c.url.endsWith("/graphql") && c.body.includes("disablePullRequestAutoMerge")) {
        return Response.json({ data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } } });
      }
      return undefined;
    };
    expect((await publish({ action: "revise" })).status).toBe(409);
    expect(await (await publish()).json()).toEqual({ state: "armed" });
    expect((await publish({ action: "revise", head: "f".repeat(40) })).status).toBe(409);
    expect(await (await publish({ action: "revise" })).json()).toEqual({ state: "revising" });
    expect(sent.filter(c => c.url.endsWith("/graphql"))).toHaveLength(1);
  });

  it("recovers a missed approval after checks and stops if repository access was revoked", async () => {
    const { publish } = await setup();
    mode = "review";
    let state = "blocked";
    codingApi = c => {
      if (c.url.endsWith("/pulls/12")) return Response.json({ ...live(), mergeable_state: state });
      if (c.url.includes("/reviews?")) return Response.json([{ user: { login: "cychien" }, state: "APPROVED", commit_id: head }]);
      return undefined;
    };
    expect((await publish({ review: true })).status).toBe(200);
    await run();
    const merges = () => sent.filter(c => c.url.endsWith("/merge"));
    expect(merges()).toHaveLength(0);
    state = "clean";
    userRepos = [];
    clock += 600_000;
    await run();
    expect(merges()).toHaveLength(0);
    userRepos = visible();
    clock += 600_000;
    await run();
    expect(merges()).toHaveLength(1);
  });

  it("limits repeated failing repair commits and resumes on new owner feedback", async () => {
    const { publish } = await setup();
    let sha = head;
    codingApi = c => {
      if (c.url.endsWith("/pulls/12")) return Response.json({ ...live(), head: { ...live().head, sha } });
      if (c.url.endsWith("/status")) return Response.json({ state: "failure" });
      return undefined;
    };
    for (const char of "abcd") {
      sha = char.repeat(40);
      expect((await publish({ head: sha })).status).toBe(200);
      await run();
    }
    expect(notices.map(n => n.type)).toEqual(["repair", "repair", "repair", "blocked"]);
    await deliver("pull_request_review", { action: "submitted", review: { state: "changes_requested", commit_id: sha } });
    await run();
    expect(notices.at(-1)).toMatchObject({ type: "repair", reasons: ["review feedback", "failed CI"] });
  });

  it("does not start work on a moved head and repairs conflicts once for a published commit", async () => {
    const { publish } = await setup();
    let sha = head;
    const pull = live();
    codingApi = c => c.url.endsWith("/pulls/12") ? Response.json({ ...pull, mergeable_state: "dirty", head: { ...pull.head, sha } }) : undefined;
    expect(await (await publish()).json()).toEqual({ state: "updating" });
    sha = "b".repeat(40);
    await run();
    expect(notices).toEqual([]);
    sha = head;
    for (let i = 0; i < 2; i++) {
      await deliver("pull_request", { action: "synchronize" });
      await run();
    }
    expect(notices).toEqual([expect.objectContaining({ type: "repair", reasons: ["merge conflict"] })]);
    expect(sent.some(c => c.url.endsWith("/graphql"))).toBe(false);
  });

  /** A branch that the default branch moved past, and what GitHub answers when Bucky merges it. */
  function outdated(merge: (at: string) => Response) {
    const pr = { sha: head, state: "behind", ci: "success", reviews: [] as object[], armed: false };
    codingApi = (c) => {
      if (c.url.endsWith("/pulls/12")) return Response.json({ ...live(), mergeable_state: pr.state, head: { ...live().head, sha: pr.sha }, auto_merge: pr.armed ? {} : null });
      if (c.url.endsWith("/status")) return Response.json({ state: pr.ci });
      if (c.url.includes("/reviews?")) return Response.json(pr.reviews);
      if (c.url.endsWith("/graphql")) pr.armed = true;
      if (c.url.endsWith("/merges")) return merge(pr.sha);
      return undefined;
    };
    return pr;
  }
  const merges = () => sent.filter((c) => c.url.endsWith("/merges"));
  const graphql = () => sent.filter((c) => c.url.endsWith("/graphql")).map((c) => JSON.parse(c.body).variables.head);
  const updated = "e".repeat(40);
  const merged = (parent: string) => Response.json({ sha: updated, parents: [{ sha: parent }, { sha: "f".repeat(40) }] }, { status: 201 });

  it("brings an outdated branch up to date itself, without a repair, and follows the new commit", async () => {
    const { publish } = await setup();
    const pr = outdated((at) => {
      Object.assign(pr, { sha: updated, state: "blocked" });
      return merged(at);
    });
    expect(await (await publish()).json()).toEqual({ state: "updating" });
    await run();
    expect(merges().map((c) => [c.auth, JSON.parse(c.body)])).toEqual([["Bearer ghs_501_write", { base: "topic", head: "main" }]]);
    expect(graphql()).toEqual([]);
    await run();
    expect(graphql()).toEqual([updated]);
    expect(notices).toEqual([]);
    for (const sha of [head, updated]) expect(await rpc.githubAutoMerge(FOUNDER, "garden" as BotId, repo, 12, sha)).toBe(true);
    pr.ci = "failure";
    clock += 600_000;
    await run();
    expect(notices).toEqual([expect.objectContaining({ type: "repair", head: updated, reasons: ["failed CI"] })]);
  });

  it.each([[409, "merge conflict"], [403, "outdated branch"]])("asks the bot when GitHub answers its update with %s", async (status, reason) => {
    const { publish } = await setup();
    outdated(() => Response.json({ message: "no" }, { status }));
    await publish();
    await run();
    expect(notices).toEqual([expect.objectContaining({ type: "repair", head, reasons: [reason] })]);
  });

  it.each([["an outdated branch", "behind", "success"], ["a failed check", "unstable", "failure"]])("asks nothing about %s when GitHub merged while it looked", async (_, state, ci) => {
    const { publish } = await setup();
    let looking = false;
    let gone = false;
    codingApi = (c) => {
      if (c.url.endsWith("/pulls/12")) return Response.json({ ...live(), mergeable_state: state, ...(gone && { state: "closed", merged: true }) });
      if (c.url.endsWith("/merges")) return Response.json({ message: "Base does not exist" }, { status: 404 });
      if (!c.url.endsWith("/status")) return undefined;
      gone = looking;
      return Response.json({ state: ci });
    };
    await publish();
    looking = true;
    await run();
    expect(notices).toEqual([]);
    await run();
    expect(notices.map((n) => n.type)).toEqual(["merged"]);
  });

  it("tells of a merge again until the bot's turn is over, and follows the pull request no longer", async () => {
    const { publish } = await setup();
    await publish();
    codingApi = (c) => c.url.endsWith("/pulls/12") ? Response.json({ ...live(), state: "closed", merged: true }) : undefined;
    busy = true;
    await run();
    expect(notices).toEqual([]);
    clock += 10_000;
    busy = false;
    await run();
    expect(notices).toEqual([expect.objectContaining({ type: "merged", head })]);
    clock += 3_600_000;
    await run();
    expect(notices).toHaveLength(1);
  });

  it("leaves the branch alone while the bot works on it or its checks failed", async () => {
    const { publish } = await setup();
    const pr = outdated(merged);
    await publish();
    busy = true;
    await run();
    expect([merges(), notices]).toEqual([[], []]);
    busy = false;
    pr.ci = "failure";
    clock += 60_000;
    await run();
    expect(merges()).toEqual([]);
    expect(notices).toEqual([expect.objectContaining({ reasons: ["outdated branch", "failed CI"] })]);
  });

  it("does not follow a merge made on a commit that nobody published", async () => {
    const { publish } = await setup();
    const pr = outdated(() => {
      Object.assign(pr, { sha: updated, state: "blocked" });
      return merged("9".repeat(40));
    });
    await publish();
    await run();
    clock += 600_000;
    await run();
    expect(graphql()).toEqual([]);
    expect(notices).toEqual([]);
  });

  it("keeps the owner's approval through its own update, and leaves a preview to the bot", async () => {
    const { publish } = await setup();
    mode = "review";
    const pr = outdated((at) => {
      Object.assign(pr, { sha: updated, state: "clean" });
      return merged(at);
    });
    await publish({ review: true });
    pr.reviews.push({ user: { login: "cychien" }, state: "APPROVED", commit_id: head });
    await run();
    await run();
    expect(JSON.parse(sent.find((c) => c.url.endsWith("/merge"))!.body)).toEqual({ sha: updated, merge_method: "squash" });
    expect(notices).toEqual([]);
  });

  it("asks again when a repair left the failure as it was, not while the bot is at it, and tells the owner once", async () => {
    const { publish } = await setup();
    codingApi = (c) => (c.url.endsWith("/status") ? Response.json({ state: "failure" }) : undefined);
    await publish();
    const look = async (minutes: number) => {
      clock += minutes * 60_000;
      await deliver("check_run", { action: "completed", check_run: { head_sha: head } });
      await run();
      return notices.length;
    };
    expect(await look(0)).toBe(1);
    expect(await look(5)).toBe(1);
    busy = true;
    expect(await look(10)).toBe(1);
    busy = false;
    expect(await look(1)).toBe(2);
    taken = false;
    expect(await look(20)).toBe(2);
    taken = true;
    expect(await look(1)).toBe(3);
    expect(await look(11)).toBe(4);
    for (let i = 0; i < 3; i++) await look(20);
    expect(notices.map((n) => (n.type === "blocked" ? n.reason : n.type))).toEqual(["repair", "repair", "repair", "failed CI after 3 repairs"]);
    const ids = notices.flatMap((n) => (n.type === "repair" ? [n.id] : []));
    expect(new Set(ids).size).toBe(3);
  });

  it("asks again ten minutes after it asked, though asking itself takes time", async () => {
    const { publish } = await setup();
    const asked: number[] = [];
    codingApi = (c) => {
      clock += asked.length ? 100 : 900;
      return c.url.endsWith("/status") ? Response.json({ state: "failure" }) : undefined;
    };
    await publish();
    for (let looks = 0; looks < 5; looks++) {
      await runInDurableObject(vault(env, FOUNDER), async (instance, state) => {
        clock = (await state.storage.getAlarm())!;
        await instance.alarm();
      });
      if (notices.length > asked.length) asked.push(clock);
    }
    expect(asked[1]! - asked[0]!).toBeLessThan(11 * 60_000);
  });

  it("looks less often the longer the bot works on a repair", async () => {
    const { publish } = await setup();
    codingApi = (c) => (c.url.endsWith("/status") ? Response.json({ state: "failure" }) : undefined);
    await publish();
    await run();
    expect(notices).toHaveLength(1);
    busy = true;
    sent.length = 0;
    const over = clock + 5 * 3600_000;
    while (clock < over) {
      await runInDurableObject(vault(env, FOUNDER), async (instance, state) => {
        clock = (await state.storage.getAlarm())!;
        await instance.alarm();
      });
    }
    expect(sent.filter((c) => c.url.endsWith("/pulls/12")).length).toBeLessThan(60);
  });

  it("asks for feedback that came while the bot worked, on the commit it published meanwhile", async () => {
    const { publish } = await setup();
    let sha = head;
    codingApi = (c) => (c.url.endsWith("/pulls/12") ? Response.json({ ...live(), head: { ...live().head, sha } }) : undefined);
    await publish();
    busy = true;
    await deliver("issue_comment", { action: "created", issue: { number: 12, pull_request: {} }, comment: { body: "Make it darker" }, sender: { login: "cychien", type: "User" } }, "comment");
    await run();
    expect(notices).toEqual([]);
    sha = "b".repeat(40);
    await publish({ head: sha });
    busy = false;
    clock += 60_000;
    await run();
    expect(notices).toEqual([{ type: "repair", id: "comment", reasons: ["review feedback"], repo, number: 12, head: sha }]);
    clock += 600_000;
    await run();
    expect(notices).toHaveLength(1);
  });

  describe("a pull request the owner asked to finish without them", () => {
    const unattended = "c:owner-1";
    const terms = async (token: string, search: string) =>
      (await gateway("/github/auto-merge?" + search, { headers: { authorization: "Bearer " + token } })).json();
    const reasons = () => notices.map((n) => (n.type === "blocked" ? n.reason : n.type));

    it("takes the Desk's word for which session was asked, and the pull request keeps it", async () => {
      const { publish, token } = await setup();
      asks = { s1: unattended };
      const about = `repo=${repo}&number=12`;
      expect(await terms(token, about + "&session=s1")).toEqual({ unattended: true });
      expect(await terms(token, about + "&session=s2")).toEqual({ unattended: false });
      expect(await terms(await botToken("other"), about + "&session=s1")).toEqual({ unattended: false });
      expect((await gateway("/github/auto-merge?" + about, {})).status).toBe(401);
      await publish({ session: "s1" });
      expect(await terms(token, about + "&session=s2")).toEqual({ unattended: true });
      codingApi = (c) => (c.url.endsWith("/status") ? Response.json({ state: "failure" }) : undefined);
      await run();
      expect(notices).toEqual([expect.objectContaining({ type: "repair", unattended })]);
    });

    it("gets ten repairs across its commits, and a new request starts over", async () => {
      const { publish } = await setup();
      asks = { s1: unattended, s2: "c:owner-2" };
      let sha = head;
      codingApi = (c) => {
        if (c.url.endsWith("/status")) return Response.json({ state: "failure" });
        if (c.url.endsWith("/pulls/12")) return Response.json({ ...live(), head: { ...live().head, sha } });
        return undefined;
      };
      for (let i = 0; i < 12; i++) {
        sha = i.toString(16).repeat(40);
        await publish({ head: sha, session: "s1" });
        await run();
      }
      expect(reasons()).toEqual([...Array(10).fill("repair"), "failed CI after 10 repairs", "failed CI after 10 repairs"]);
      notices = [];
      await publish({ head: sha, session: "s2" });
      clock += 600_000;
      await run();
      expect(notices).toEqual([expect.objectContaining({ type: "repair", unattended: "c:owner-2" })]);
    });

    it("stops asking about a commit that three repairs left as it was, and starts over with a new one or new feedback", async () => {
      const { publish } = await setup();
      asks = { s1: unattended };
      let sha = head;
      codingApi = (c) => {
        if (c.url.endsWith("/status")) return Response.json({ state: "failure" });
        if (c.url.endsWith("/pulls/12")) return Response.json({ ...live(), head: { ...live().head, sha } });
        return undefined;
      };
      const looks = async (times: number) => {
        notices = [];
        for (let i = 0; i < times; i++) {
          clock += 600_000;
          await run();
        }
        return reasons();
      };
      const spent = ["repair", "repair", "repair", "failed CI after 3 repairs that changed nothing"];
      await publish({ session: "s1" });
      expect(await looks(6)).toEqual(spent);
      sha = "b".repeat(40);
      await publish({ head: sha, session: "s1" });
      expect(await looks(6)).toEqual(spent);
      await deliver("pull_request_review", { action: "submitted", review: { state: "changes_requested", commit_id: sha } });
      expect(await looks(1)).toEqual(["repair"]);
    });

    it("tells the owner once why one waits for their approval all the same", async () => {
      const { publish } = await setup();
      asks = { s1: unattended };
      mode = "review";
      const held = "it changes how this repository merges";
      busy = true;
      await publish({ review: true, session: "s1", held });
      await run();
      expect(notices).toEqual([]);
      busy = false;
      clock += 60_000;
      await run();
      expect(notices).toHaveLength(1);
      clock += 600_000;
      await run();
      await publish({ review: true, session: "s1", held });
      await run();
      expect(notices).toEqual([expect.objectContaining({ type: "blocked", approval: true, reason: `waits for your approval: ${held}`, unattended })]);
    });

    it("releases one that waited for approval, which nothing else can, until the owner wants to look again", async () => {
      const { publish, token } = await setup();
      mode = "review";
      await publish({ review: true });
      mode = "auto";
      expect((await publish({ session: "s1" })).status).toBe(409);
      asks = { s1: unattended };
      expect(await (await publish({ session: "s1" })).json()).toEqual({ state: "armed" });
      mode = "review";
      await publish({ review: true });
      expect(await terms(token, `repo=${repo}&number=12`)).toEqual({ unattended: false });
      expect(notices).toEqual([]);
    });

    it.each([
      ["checks that never finish", { ci: "pending", total: 1 }, 120, "its checks have not finished: build"],
      ["an approval the repository requires", { ci: "success", merge: "blocked" }, 10, "GitHub requires something more before it merges, such as a review"],
      ["a head that somebody else pushed", { ci: "success", sha: "7".repeat(40) }, 120, "it changed on GitHub since the bot published it"],
    ])("tells the owner once about %s", async (_name, state, minutes, reason) => {
      const { publish } = await setup();
      asks = { s1: unattended };
      let published = false;
      codingApi = (c) => {
        if (c.url.endsWith("/status")) return Response.json({ state: state.ci, total_count: "total" in state ? 1 : 0, statuses: [{ context: "build", state: state.ci }] });
        if (c.url.endsWith("/pulls/12") && published) {
          return Response.json({ ...live(), auto_merge: {}, mergeable_state: "merge" in state ? state.merge : "clean", head: { ...live().head, sha: "sha" in state ? state.sha : head } });
        }
        return undefined;
      };
      await publish({ session: "s1" });
      published = true;
      for (let at = 0; at < minutes; at += 10) await run().then(() => { clock += 600_000; });
      expect(reasons()).toEqual([]);
      busy = true;
      await run();
      expect(reasons()).toEqual([]);
      busy = false;
      for (let i = 0; i < 3; i++) await run().then(() => { clock += 600_000; });
      expect(reasons()).toEqual([reason]);
    });
  });

  it.each([
    ["that nothing ran again", [{ name: "build", conclusion: "cancelled" }], ["repair"]],
    ["that a newer run replaced", [{ name: "build", conclusion: "cancelled" }, { name: "build", conclusion: "success" }], []],
    ["while others still run", [{ name: "build", conclusion: "cancelled" }, { name: "e2e", status: "in_progress", conclusion: null }], []],
  ])("a cancelled check %s", async (_name, check_runs, expected) => {
    const { publish } = await setup();
    codingApi = (c) => (c.url.includes("/check-runs?") ? Response.json({ check_runs }) : undefined);
    await publish();
    await run();
    expect(notices.map((n) => n.type)).toEqual(expected);
  });

  it("never arms a different head, an unconnected repo or a held PR even if clean", async () => {
    const { publish } = await setup();
    ready = true;
    expect((await publish({ head: "b".repeat(40) })).status).toBe(409);
    expect((await publish({ repo: "cychien/notes" })).status).toBe(404);
    gated = false;
    expect((await publish()).status).toBe(403);
    gated = true;
    mode = "review";
    expect((await publish()).status).toBe(409);
    expect(await (await publish({ review: true })).json()).toEqual({ state: "review" });
    expect(sent.some(c => /graphql$|\/merge$/.test(c.url))).toBe(false);
    mode = "auto";
    expect((await publish()).status).toBe(409);
  });

  it("merges a clean automatic PR at its exact head", async () => {
    const { publish } = await setup();
    ready = true;
    expect(await (await publish()).json()).toEqual({ state: "merged" });
    const merge = sent.find(c => c.url.endsWith("/merge"))!;
    expect(JSON.parse(merge.body)).toEqual({ sha: head, merge_method: "squash" });
  });
});

describe("enabling Coding on one connected repository", () => {
  const slug = "cychien/garden";
  const plan = { state: "enable" as const, branch: "main", protect: true, settings: true };
  const writes = () => sent.filter(s => s.url.includes("/repos/") && s.method !== "GET");

  async function repository(protectedBranch = false) {
    const session = await ledger(env).createClientSession("phone");
    await installed();
    await rpc.githubAttach(session, "garden", 77, [{ id: 501, access: "write" }]);
    const info = { id: 501, default_branch: "main", permissions: { admin: true }, allow_auto_merge: false, allow_squash_merge: false };
    const files = new Map<string, string>();
    let tree: { path: string; content: string }[] = [];
    const merge = () => tree.forEach(f => files.set(f.path, f.content));
    codingApi = ({ url, method, body }) => {
      const base = "https://api.github.com/repos/" + slug;
      if (!url.startsWith(base)) return;
      const path = url.slice(base.length).split("?")[0]!;
      if (!path) {
        if (method === "PATCH") Object.assign(info, JSON.parse(body));
        return Response.json(info);
      }
      if (path.startsWith("/contents/")) {
        const text = files.get(path.slice("/contents/".length));
        if (text === undefined) return new Response(null, { status: 404 });
        const binary = Array.from(new TextEncoder().encode(text), n => String.fromCharCode(n)).join("");
        return Response.json({ type: "file", encoding: "base64", content: btoa(binary) });
      }
      if (path === "/branches/main") return Response.json({ protected: protectedBranch, commit: { sha: head, commit: { tree: { sha: "original" } } } });
      if (path === "/actions/permissions") return Response.json({ enabled: true });
      if (path === "/git/trees") {
        tree = JSON.parse(body).tree;
        return Response.json({ sha: "new" });
      }
      if (path === "/git/commits") return Response.json({ sha: "commit" });
      if (path === "/git/refs/heads/main" && method === "PATCH") merge();
      if (path.startsWith("/git/refs")) return Response.json({});
      if (path === "/pulls") return Response.json(method === "GET" ? [] : { number: 13 });
      if (path === "/pulls/13") return Response.json({ state: "open" });
      if (path === "/rulesets") {
        if (method === "POST") gated = true;
        return Response.json([]);
      }
    };
    const enable = (request: typeof plan | null = plan, id = 501) => rpc.githubCoding(session, "garden", slug, id, request);
    return { info, enable, files, merge };
  }

  it("reads first, commits only missing files, then turns on the gate and verifies it with the app", async () => {
    const { enable, files } = await repository();
    expect(await enable(null)).toEqual(plan);
    expect(writes()).toEqual([]);
    expect(await enable()).toEqual({ state: "ready" });
    expect(files.size).toBe(3);
    for (const name of ["policy", "refresh"]) expect(files.get(`.github/workflows/land-${name}.yml`)).toContain('LAND_APP_ID: "424242"');
    expect(files.get(".github/workflows/land-refresh.yml")).not.toContain("6004520");
    expect(JSON.parse(files.get(".github/land.json")!)).toMatchObject({ mode: "gated", version: 1, reviewers: ["Cychien"] });
    const saved = writes();
    expect(saved.every(s => s.auth === "Bearer ghu_user")).toBe(true);
    expect(JSON.parse(saved.find(s => s.url.endsWith("/git/refs/heads/main"))!.body)).toEqual({ sha: "commit", force: false });
    expect(JSON.parse(saved.at(-1)!.body)).toMatchObject({
      enforcement: "active", bypass_actors: [], conditions: { ref_name: { include: ["~DEFAULT_BRANCH"] } },
      rules: expect.arrayContaining(rules.map(({ type, parameters }) => expect.objectContaining({ type, parameters: expect.objectContaining(parameters) }))),
    });
    expect(await enable()).toEqual({ state: "ready" });
    expect(writes()).toEqual(saved);
  });

  it("accepts customized checks already using the connected App without rewriting them", async () => {
    const { enable, files } = await repository();
    expect(await enable()).toEqual({ state: "ready" });
    const path = ".github/workflows/land-refresh.yml";
    const customized = files.get(path)! + "\n# customized";
    files.set(path, customized);
    const before = writes().length;
    expect(await enable(null)).toEqual({ state: "ready" });
    expect(writes()).toHaveLength(before);
    expect(files.get(path)).toBe(customized);
    files.set(path, customized.replace('LAND_APP_ID: "424242"', 'LAND_APP_ID: "1234"'));
    expect(await enable(null)).toMatchObject({ state: "blocked" });
    expect(writes()).toHaveLength(before);
  });

  it("offers an update PR for the previous App ID and leaves customized workflows untouched", async () => {
    const { enable, files, merge } = await repository();
    expect(await enable()).toEqual({ state: "ready" });
    const path = ".github/workflows/land-refresh.yml";
    const current = files.get(path)!;
    const previous = current
      .replace("GATE_VERSION = 2", "GATE_VERSION = 1")
      .replace("      && (github.event_name != 'check_run' || github.event.check_run.name == 'preview/boot')\n    env:\n      LAND_APP_ID: \"424242\"",
        "      && (github.event_name != 'check_run'\n          || (github.event.check_run.name == 'preview/boot' && github.event.check_run.app.id == 6004520))")
      .replace("        if: github.event_name != 'check_run' || github.event.check_run.app.id == fromJSON(env.LAND_APP_ID)\n", "")
      .replace("          GH_TOKEN: ${{ github.token }}", '          GH_TOKEN: ${{ github.token }}\n          LAND_APP_ID: "424242"');
    expect(previous).toContain("6004520");
    files.set(path, previous);
    const before = writes().length;
    const refresh = { ...plan, protect: false, settings: false, refresh: true };
    expect(await enable(null)).toEqual(refresh);
    expect(await enable()).toMatchObject({ state: "blocked" });
    files.set(path, previous + "\n# customized");
    expect(await enable(refresh)).toMatchObject({ state: "blocked" });
    expect(writes()).toHaveLength(before);
    files.set(path, previous);
    expect(await enable(refresh)).toMatchObject({ state: "review" });
    expect(files.get(path)).toBe(previous);
    merge();
    expect(files.get(path)).toBe(current);
    expect(writes().filter(c => c.url.endsWith("/rulesets"))).toHaveLength(1);
  });

  it("respects existing protections and only changes the two merge settings when already gated", async () => {
    const { enable } = await repository();
    gated = true;
    expect(await enable(null)).toEqual({ ...plan, protect: false });
    expect(await enable({ ...plan, protect: false })).toEqual({ state: "ready" });
    expect(writes().map(s => JSON.parse(s.body))).toEqual([{ allow_auto_merge: true, allow_squash_merge: true }]);
  });

  it("does not write with a stale id, incomplete consent, non-admin access or conflicting workflows", async () => {
    const { enable, info, files } = await repository();
    expect(await enable(plan, 502)).toHaveProperty("error");
    expect(await enable({ ...plan, protect: false })).toMatchObject({ state: "blocked" });
    expect(await enable({ ...plan, branch: "other" })).toMatchObject({ state: "blocked" });
    info.permissions.admin = false;
    expect(await enable()).toMatchObject({ state: "blocked" });
    info.permissions.admin = true;
    files.set(".github/workflows/land-policy.yml", "custom");
    expect(await enable()).toMatchObject({ state: "blocked", message: expect.stringContaining("land-policy.yml") });
    expect(writes()).toEqual([]);
  });

  it("opens a PR on a protected branch, then finishes only for its merge and only once", async () => {
    const { enable, merge } = await repository(true);
    expect(await enable()).toEqual({ state: "review", number: 13 });
    expect(await enable(null)).toEqual({ state: "review", number: 13 });
    expect(await enable()).toEqual({ state: "review", number: 13 });
    expect(writes().filter(s => s.url.endsWith("/pulls"))).toHaveLength(1);
    expect(writes().some(s => s.method === "PATCH")).toBe(false);
    merge();
    const other = { ...PULL, pull_request: { ...PULL.pull_request, number: 14 } };
    await rpc.githubEvent("pull_request", "other", JSON.stringify(other));
    expect(gated).toBe(false);
    await rpc.githubEvent("pull_request", "merged", JSON.stringify(PULL));
    expect(gated).toBe(true);
    await rpc.githubEvent("pull_request", "again", JSON.stringify(PULL));
    expect(writes().filter(s => s.url.endsWith("/rulesets"))).toHaveLength(1);
    expect(await enable(null)).toEqual({ state: "ready" });
  });

  it("does not activate a gate on a missing or altered workflow after a setup PR", async () => {
    const { enable, merge, files } = await repository(true);
    await enable();
    merge();
    files.delete(".github/workflows/land-refresh.yml");
    await rpc.githubEvent("pull_request", "missing", JSON.stringify(PULL));
    expect(gated).toBe(false);
    expect(writes().some(s => s.method === "PATCH")).toBe(false);
  });

  it("finishes a setup PR merged by automation without triggering bot rules", async () => {
    const { enable, merge } = await repository(true);
    await enable();
    merge();
    const event = { ...PULL, sender: { login: "queue[bot]", type: "Bot" } };
    expect(await rpc.githubEvent("pull_request", "queue", JSON.stringify(event))).toEqual({ bots: 0 });
    expect(gated).toBe(true);
    expect(triggered).toEqual([]);
  });

  it("expires setup authorization and never activates after the admin closes the PR", async () => {
    const { enable, merge } = await repository(true);
    await enable();
    merge();
    const closed = { ...PULL, pull_request: { ...PULL.pull_request, merged: false } };
    await rpc.githubEvent("pull_request", "closed", JSON.stringify(closed));
    await rpc.githubEvent("pull_request", "later", JSON.stringify(PULL));
    expect(gated).toBe(false);
    expect(writes().some(s => s.method === "PATCH")).toBe(false);
  });
});
