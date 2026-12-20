import { applyD1Migrations, env, reset, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { gitAccess, githubHappening, readLinkState, signLinkState } from "../src/connectors/github";
import type { ConnectorEvent } from "../src/connector";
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

const REPOS = [
  { id: 501, full_name: "cychien/garden", private: true },
  { id: 502, full_name: "cychien/notes", private: false },
];
const visible = () => REPOS.map((repo) => ({ ...repo, permissions: { pull: true, push: repo.id === 501 } }));
let userRepos = visible();
let repositoryStatus = 200;

function fakeGithub(one: Sent): Response {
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
  if (url.startsWith("https://api.github.com/repos/cychien/garden/rules/branches/main")) return Response.json([]);
  if (url.startsWith("https://github.com/cychien/garden.git/")) return new Response("001e# service=git-upload-pack\n", { status: 200, headers: { "content-type": "application/x-git-upload-pack-advertisement" } });
  return Response.json({ message: `unmocked ${method} ${url}` }, { status: 500 });
}

function gateway(path: string, init: RequestInit = {}) {
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
}

async function botToken(bot: string): Promise<string> {
  const issued = await issueBotToken(env, { account: FOUNDER, bot: bot as BotId });
  if ("error" in issued) throw new Error(issued.message);
  return issued.token;
}

const git = (token: string, repo: string, service = "git-upload-pack") =>
  gateway(`/git/${repo}.git/info/refs?service=${service}`, { headers: { authorization: `Basic ${btoa(`x:${token}`)}` } });

async function installed(code = "good", installation = "77", bot = "garden"): Promise<Response> {
  const session = await ledger(env).createClientSession("phone");
  const { installUrl } = (await rpc.githubLinks(session, bot)) as { installUrl: string };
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
  sent = [];
  triggered = [];
  userRepos = visible();
  repositoryStatus = 200;
  (env as { NOTICES?: unknown }).NOTICES = {
    connectionChanged: async () => {},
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
    if (!/^https:\/\/(github\.com|api\.github\.com)\//.test(request.url)) return realFetch(input, init);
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
    expect(gitAccess(scope, { owner: "cychien", name: "notes" }, "write")).toEqual({ status: 403, message: "This bot's GitHub connection is read-only for cychien/notes." });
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
    userRepos[0]!.permissions.push = false;
    expect((await git(token, "cychien/garden")).status).toBe(200);
    expect(await rpc.githubConnection(session, "garden")).toMatchObject({ repos: [{ id: 501, access: "read" }] });
    sent = [];
    expect((await git(token, "cychien/garden", "git-receive-pack")).status).toBe(403);
    const headers = { authorization: "Bearer " + token };
    expect((await gateway("/github/api/repos/cychien/garden/issues", { method: "POST", headers })).status).toBe(403);
    for (const status of [401, 403, 404, 500]) {
      repositoryStatus = status;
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
    sent = [];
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
    expect(await (await git(token, "cychien/garden")).json()).toEqual({ message: "This bot's GitHub connection does not include cychien/garden." });
    await installed();
    await rpc.githubAttach(session, "garden", 77, [{ id: 501, access: "write" }, { id: 502, access: "read" }]);
    sent = [];

    const clone = await git(token, "cychien/garden");
    expect([clone.status, await clone.text()]).toEqual([200, "001e# service=git-upload-pack\n"]);
    const mint = sent.find((s) => s.url.endsWith("/access_tokens"))!;
    expect(JSON.parse(mint.body)).toEqual({ repository_ids: [501], permissions: { metadata: "read", contents: "read", pull_requests: "read", checks: "read", statuses: "read", actions: "read" } });
    expect(sent.at(-1)).toMatchObject({ url: "https://github.com/cychien/garden.git/info/refs?service=git-upload-pack", auth: `Basic ${btoa("x-access-token:ghs_501_read")}` });

    const other = await git(token, "cychien/bot");
    expect([other.status, await other.json()]).toEqual([404, { message: "This bot's GitHub connection does not include cychien/bot." }]);
    const readOnly = await git(token, "cychien/notes", "git-receive-pack");
    expect([readOnly.status, await readOnly.json()]).toEqual([403, { message: "This bot's GitHub connection is read-only for cychien/notes." }]);
    const ungated = await git(token, "cychien/garden", "git-receive-pack");
    expect([ungated.status, await ungated.json()]).toEqual([403, { message: "No write to cychien/garden: no active ruleset applies to main. Run land.py setup there first." }]);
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
