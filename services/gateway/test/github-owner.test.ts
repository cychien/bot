// The account owner's own GitHub sign-in: kept when they install the App, or made from a bot's settings, sealed in the
// Vault, refreshed before it expires, and used for the one thing only the owner may do from a card: approve.
import { applyD1Migrations, env, reset, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FOUNDER, type BotId } from "../src/identity";
import { vault } from "../src/vault";
import { GithubStore } from "../src/connectors/githubstore";
import { ledger } from "../src/ledger";

const ORIGIN = "https://gw.example.com";
const realFetch = globalThis.fetch;
const rpc = exports.GatewayRpc;
let clock = Date.UTC(2094, 5, 1, 1, 0, 0);

type Sent = { url: string; method: string; auth: string | null; body: string };
let sent: Sent[] = [];
let signedIn: [string, string, string | null][] = [];
/** What GitHub's token endpoint answers, and its review endpoint's status. */
let token: Record<string, unknown> = {};
let reviewStatus = 200;
let canPush = true;

function fakeGithub(one: Sent): Response {
  if (one.url === "https://github.com/login/oauth/access_token") {
    const asked = JSON.parse(one.body) as { code?: string; grant_type?: string; refresh_token?: string };
    if (asked.grant_type === "refresh_token") return Response.json(asked.refresh_token === "ghr_1" ? { access_token: "ghu_2", refresh_token: "ghr_2", expires_in: 28800 } : { error: "bad_refresh_token" });
    return Response.json(asked.code === "good" ? token : { error: "bad_verification_code" });
  }
  if (one.url === "https://api.github.com/user") return Response.json({ login: "Cychien" });
  if (one.url.startsWith("https://api.github.com/user/installations/77/repositories?")) return Response.json({ repositories: [
    { id: 1, full_name: "cychien/garden", private: true, permissions: { pull: true, push: canPush } },
    { id: 2, full_name: "cychien/docs", private: true, permissions: { pull: true, push: false } },
  ] });
  if (one.url.startsWith("https://api.github.com/user/installations")) return Response.json({ installations: [{ id: 77, account: { login: "cychien" } }] });
  if (/\/pulls\/\d+\/reviews$/.test(one.url)) return reviewStatus === 200 ? Response.json({ id: 1, state: "APPROVED" }) : Response.json({ message: "Can not approve your own pull request" }, { status: reviewStatus });
  return Response.json({ message: `unmocked ${one.method} ${one.url}` }, { status: 500 });
}

const gateway = (path: string) => exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual" }));
const session = () => ledger(env).createClientSession("phone");

async function signIn(code = "good"): Promise<Response> {
  const { url } = (await rpc.githubOwnerLink(await session(), "garden")) as { url: string };
  return gateway(`/hooks/github/signed-in?code=${code}&state=${encodeURIComponent(new URL(url).searchParams.get("state")!)}`);
}

beforeEach(async () => {
  await applyD1Migrations(env.DIRECTORY, env.TEST_MIGRATIONS);
  sent = [];
  signedIn = [];
  token = { access_token: "ghu_1", refresh_token: "ghr_1", expires_in: 28800 };
  reviewStatus = 200;
  canPush = true;
  (env as { NOTICES?: unknown }).NOTICES = {
    connectionChanged: async () => {},
    ownerSignedIn: async (account: string, provider: string, login: string | null) => void signedIn.push([account, provider, login]),
  };
  clock += 3600_000 * 24;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  Object.assign(env, { GITHUB_APP_SLUG: "bucky-dev", GITHUB_CLIENT_ID: "Iv1.client", GITHUB_CLIENT_SECRET: "client-secret", GATEWAY_ORIGIN: ORIGIN, APP_ORIGIN: "https://app.example.com" });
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
  Object.assign(env, { GITHUB_APP_SLUG: undefined, GITHUB_CLIENT_ID: undefined, GITHUB_CLIENT_SECRET: undefined, GATEWAY_ORIGIN: undefined, APP_ORIGIN: undefined });
  await reset();
});

describe("signing in to GitHub as yourself", () => {
  it("sends the owner to GitHub's own sign-in with a signed state, and keeps who came back", async () => {
    const s = await session();
    expect(await rpc.githubOwner(s)).toBeNull();
    const { url } = (await rpc.githubOwnerLink(s, "garden")) as { url: string };
    const link = new URL(url);
    expect(link.origin + link.pathname).toBe("https://github.com/login/oauth/authorize");
    expect([link.searchParams.get("client_id"), link.searchParams.get("redirect_uri")]).toEqual(["Iv1.client", `${ORIGIN}/hooks/github/signed-in`]);

    const back = await signIn();
    expect([back.status, back.headers.get("location")]).toEqual([302, "https://app.example.com/bots/garden/info?section=connections"]);
    expect(await rpc.githubOwner(s)).toEqual({ login: "Cychien" });
    expect(signedIn).toEqual([[FOUNDER, "github", "Cychien"]]);
    expect(await rpc.githubOwner("cs_wrong")).toEqual({ error: expect.stringContaining("Sign in again") });
  });

  it("keeps nothing for a link it did not make, or a code GitHub does not take", async () => {
    const forged = await gateway("/hooks/github/signed-in?code=good&state=abc.def");
    expect(await forged.text()).toContain("This link is not one Bucky made");
    expect(await (await signIn("bad")).text()).toContain("GitHub did not sign you in");
    expect(await rpc.githubOwner(await session())).toBeNull();
    expect(signedIn).toEqual([]);
  });

  it("keeps the installer's sign-in when they install the App", async () => {
    const s = await session();
    const { installUrl } = (await rpc.githubLinks(s, "garden")) as { installUrl: string };
    const state = new URL(installUrl).searchParams.get("state")!;
    await gateway(`/hooks/github/installed?code=good&installation_id=77&setup_action=install&state=${encodeURIComponent(state)}`);
    expect(await rpc.githubOwner(s)).toEqual({ login: "Cychien" });
    expect(signedIn).toEqual([[FOUNDER, "github", "Cychien"]]);
  });
});

describe("approving as the owner", () => {
  beforeEach(async () => {
    await runInDurableObject(vault(env, FOUNDER), (_, state) => {
      const store = new GithubStore(state.storage.sql);
      store.link(77, "cychien", "Cychien", clock);
      store.attach("garden" as BotId, 77, [{ id: 1, access: "write" }, { id: 2, access: "read" }], [
        { id: 1, slug: "cychien/garden", private: true, access: "write" },
        { id: 2, slug: "cychien/docs", private: true, access: "read" },
      ], clock);
    });
  });

  const reviews = () => sent.filter((s) => s.url.endsWith("/reviews")).map((s) => [s.url, s.method, s.auth, s.body]);

  it("refuses until the owner signed in, and anything that is not a pull request", async () => {
    const s = await session();
    expect(await rpc.githubApprove(s, "cychien/garden", 12, "garden")).toEqual({ error: "Sign in to GitHub as yourself first, from the bot's settings, so an approval is yours." });
    expect(await rpc.githubApprove(s, "cychien/garden/../x", 12, "garden")).toEqual({ error: "That is not a pull request." });
    expect(await rpc.githubApprove(s, "cychien/garden", 0, "garden")).toEqual({ error: "That is not a pull request." });
    expect(await rpc.githubApprove("cs_wrong", "cychien/garden", 12, "garden")).toEqual({ error: expect.stringContaining("Sign in again") });
    expect(reviews()).toEqual([]);
  });

  it("rejects a card outside the bot's repository grants", async () => {
    await signIn();
    const token = await session();
    expect(await rpc.githubApprove(token, "cychien/other", 12, "garden")).toHaveProperty("error");
    expect(await rpc.githubApprove(token, "cychien/docs", 12, "garden")).toHaveProperty("error");
    expect(await rpc.githubApprove(token, "cychien/garden", 12, "unrelated")).toHaveProperty("error");
    await rpc.editConnector(token, "garden", "github", { op: "toggle", enabled: false });
    expect(await rpc.githubApprove(token, "cychien/garden", 12, "garden")).toHaveProperty("error");
    expect(reviews()).toEqual([]);
  });

  it("checks current write permission and the installer before approving a previously granted pull request", async () => {
    const s = await session();
    await signIn();
    canPush = false;
    expect(await rpc.githubApprove(s, "cychien/garden", 12, "garden")).toHaveProperty("error");
    await vault(env, FOUNDER).ownerGithubSet(FOUNDER, { login: "Different", access: "ghu_other", refresh: null, expiresAt: null });
    canPush = true;
    expect(await rpc.githubApprove(s, "cychien/garden", 12, "garden")).toHaveProperty("error");
    expect(reviews()).toEqual([]);
  });

  it("shares one expiring user token refresh between concurrent permission checks", async () => {
    const s = await session();
    await signIn();
    clock += 8 * 3600_000;
    sent = [];
    const lists = await Promise.all([rpc.githubRepos(s, 77), rpc.githubRepos(s, 77)]);
    for (const repos of lists) expect(repos).toMatchObject([{ id: 1, access: "write" }, { id: 2, access: "read" }]);
    expect(sent.filter((r) => r.url.endsWith("access_token"))).toHaveLength(1);
    expect(sent.filter((r) => r.url.includes("/repositories?")).map((r) => r.auth)).toEqual(["Bearer ghu_2", "Bearer ghu_2"]);
  });

  it("approves the pull request with the owner's own token", async () => {
    await signIn();
    expect(await rpc.githubApprove(await session(), "cychien/garden", 12, "garden")).toEqual({ ok: true });
    expect(reviews()).toEqual([["https://api.github.com/repos/cychien/garden/pulls/12/reviews", "POST", "Bearer ghu_1", JSON.stringify({ event: "APPROVE" })]]);
  });

  it("buys the next token before one that is about to expire, and says to sign in again when it cannot", async () => {
    await signIn();
    clock += 8 * 3600_000;
    expect(await rpc.githubApprove(await session(), "cychien/garden", 12, "garden")).toEqual({ ok: true });
    expect(reviews().map((r) => r[2])).toEqual(["Bearer ghu_2"]);

    clock += 8 * 3600_000;
    expect(await rpc.githubApprove(await session(), "cychien/garden", 13, "garden")).toEqual({ error: "Your GitHub sign-in expired. Sign in to GitHub as yourself again from the bot's settings." });
    expect(reviews()).toHaveLength(1);
  });

  it("says what GitHub said when it does not take the approval", async () => {
    await signIn();
    reviewStatus = 422;
    expect(await rpc.githubApprove(await session(), "cychien/garden", 12, "garden")).toEqual({ error: "GitHub did not take the approval: Can not approve your own pull request." });
  });
});
