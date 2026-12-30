import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { INVITE_TTL_MS, freePlaces, invites, issueInvite, leaveWaitlist, letIn, revokeInvite, setBeta, setFreePlaces, signUp, waitlist } from "../src/directory";
import { ACCOUNT_ID, FOUNDER, sessionAccount } from "../src/identity";
import { CLIENT_SESSION_IDLE_MS, ledger } from "../src/ledger";
import { googleStart, readState, signState } from "../src/signin";
import { nextPath } from "../src/signinText";
import { base64url, sha256 } from "../src/util";

const rpc = exports.GatewayRpc;
const site = { origin: "https://app.example.com", rpID: "example.com" };
const NONCE = "nonce-of-this-browser-1";
const WAITLISTED = { reason: "waitlisted", error: "You’re on the waitlist. We’ll email you when a place opens up." };

interface Person {
  sub: string;
  email: string;
  name?: string;
  aud?: string;
  iss?: string;
  nonce?: string;
  email_verified?: boolean;
  exp?: number;
}

/** Google's token endpoint, answering a code with the ID token of whoever the code names. */
function google(people: Record<string, Person>) {
  const asked: URLSearchParams[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== "https://oauth2.googleapis.com/token") throw new Error(`unexpected fetch ${url}`);
    const form = new URLSearchParams(String(init?.body));
    asked.push(form);
    const who = people[form.get("code") ?? ""];
    if (!who) return Response.json({ error: "invalid_grant" }, { status: 400 });
    const claims = {
      iss: who.iss ?? "https://accounts.google.com",
      aud: who.aud ?? "signin-client",
      sub: who.sub,
      email: who.email,
      email_verified: who.email_verified ?? true,
      name: who.name ?? "Somebody",
      nonce: who.nonce ?? NONCE,
      exp: who.exp ?? Math.floor(Date.now() / 1000) + 3600,
    };
    return Response.json({ id_token: `${base64url(JSON.stringify({ alg: "RS256" }))}.${base64url(JSON.stringify(claims))}.sig` });
  });
  return asked;
}

async function invited(note: string, now = Date.now()): Promise<{ code: string; expiresAt: number }> {
  const issued = await issueInvite(env, note, now);
  if (!issued) throw new Error("no free place left");
  return issued;
}

async function finish(code: string, invite: string | null = null, nonce = NONCE) {
  const started = await rpc.googleStart(site, { nonce: NONCE, invite, device: "laptop", next: "/bots/brew" });
  if (!("url" in started)) throw new Error(started.error);
  const state = new URL(started.url).searchParams.get("state")!;
  return rpc.googleFinish(site, { code, state, nonce });
}

beforeAll(async () => {
  await applyD1Migrations(env.DIRECTORY, env.TEST_MIGRATIONS);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Google sign-in", () => {
  it("sends the browser to Google with a signed state, and goes only to the client's own paths after", async () => {
    const started = await rpc.googleStart(site, { nonce: NONCE, invite: " BK7 ", device: "laptop", next: "/bots/brew" });
    if (!("url" in started)) throw new Error(started.error);
    const url = new URL(started.url);
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries([...url.searchParams].filter(([k]) => k !== "state"))).toEqual({
      client_id: "signin-client",
      redirect_uri: "https://app.example.com/v1/client/signin/callback",
      response_type: "code",
      scope: "openid email profile",
      nonce: NONCE,
      prompt: "select_account",
    });
    const state = await readState(env, url.searchParams.get("state")!, Date.now());
    expect(state).toEqual({ nonce: NONCE, invite: "BK7", device: "laptop", next: "/bots/brew", expiresAt: expect.any(Number) });
    expect(["/", "/bots/x?y=1", "//evil.com", "https://evil.com", "/\\evil.com", 7].map(nextPath)).toEqual(["/", "/bots/x?y=1", "/", "/", "/", "/"]);
    expect(await googleStart({ ...env, STATE_KEY: "" }, site.origin, { nonce: NONCE, invite: null, device: "d", next: "/" }, Date.now())).toEqual({
      reason: "not_configured",
      error: "Google sign-in is not set up yet.",
    });
    expect(await rpc.signInMethods()).toEqual({ google: true, beta: true });
    await setBeta(env, false);
    expect(await rpc.signInMethods()).toEqual({ google: true, beta: false });
  });

  it("refuses a state that was edited, expired, or started in another browser", async () => {
    google({ c1: { sub: "s-x", email: "x@example.com" } });
    const now = Date.now();
    const signed = await signState(env, { nonce: NONCE, invite: null, device: "d", next: "/", expiresAt: now + 1000 });
    const [body, mac] = signed.split(".");
    const edited = `${base64url(JSON.stringify({ nonce: NONCE, invite: "FREE", device: "d", next: "/", expiresAt: now + 1000 }))}.${mac}`;
    expect(await readState(env, edited, now)).toBeNull();
    expect(await readState(env, signed, now + 1001)).toBeNull();
    expect(await readState(env, `${body}`, now)).toBeNull();
    expect(await finish("c1", null, "another-browsers-nonce")).toEqual({
      reason: "signin_expired",
      error: "That sign-in expired or was started in another browser. Sign in again.",
    });
  });

  it("refuses an ID token for another client, another sign-in, an unverified email, or one past its time", async () => {
    google({
      aud: { sub: "s1", email: "a@example.com", aud: "other-client" },
      nonce: { sub: "s1", email: "a@example.com", nonce: "replayed" },
      unverified: { sub: "s1", email: "a@example.com", email_verified: false },
      old: { sub: "s1", email: "a@example.com", exp: Math.floor(Date.now() / 1000) - 1 },
      iss: { sub: "s1", email: "a@example.com", iss: "https://evil.example.com" },
    });
    for (const code of ["aud", "nonce", "unverified", "old", "iss", "unknown-code"]) {
      expect(await finish(code)).toEqual({ reason: "google_rejected", error: "Google did not confirm this sign-in. Try again." });
    }
  });

  it("lands the owner's first Google sign-in in the founder account, and binds no second identity to it", async () => {
    const asked = google({
      owner: { sub: "owner-sub", email: "Owner@Example.com", name: "The Owner" },
      again: { sub: "owner-sub", email: "owner@example.com" },
      second: { sub: "owner-other-sub", email: "owner@example.com" },
    });
    const first = await finish("owner");
    expect(first).toEqual({ session: expect.stringMatching(/^cs2\.owner\.[A-Za-z0-9_-]{43}$/), next: "/bots/brew" });
    expect(asked[0]!.get("redirect_uri")).toBe("https://app.example.com/v1/client/signin/callback");
    expect(asked[0]!.get("client_secret")).toBe("signin-secret");
    if (!("session" in first)) throw new Error(first.error);
    expect(await rpc.signedIn(first.session)).toEqual({ account: "owner", device: "laptop", session: expect.stringMatching(/^s_/) });
    expect(await rpc.clientSession(first.session)).toEqual({ id: expect.stringMatching(/^s_/), device: "laptop" });
    expect(await env.DIRECTORY.prepare("SELECT email, name FROM accounts WHERE id = 'owner'").first()).toEqual({ email: "Owner@Example.com", name: "The Owner" });

    expect(await finish("again")).toMatchObject({ session: expect.stringMatching(/^cs2\.owner\./) });
    expect(await finish("second")).toEqual(WAITLISTED);
    expect((await env.DIRECTORY.prepare("SELECT subject FROM identities WHERE account = 'owner'").all()).results).toEqual([{ subject: "owner-sub" }]);

    await rpc.clientSignOut(first.session);
    expect(await rpc.signedIn(first.session)).toBeNull();
  });

  it("signs the app in from a signed-in browser, once, and only the app that asked", async () => {
    google({ owner: { sub: "owner-sub", email: "owner@example.com" } });
    const browser = await finish("owner");
    if (!("session" in browser)) throw new Error(browser.error);
    const code = async (challenge = sha256("the app's secret")) => {
      const made = await rpc.appCode(browser.session, await challenge);
      return "code" in made ? made.code : made.error;
    };
    const expired = { error: "That sign-in expired. Start again from the Bucky app." };

    const first = await code();
    expect(first).toMatch(/^owner\.ch_[A-Za-z0-9_-]{16}$/);
    const signed = await rpc.appSession(first, "the app's secret", "Mac app");
    if (!("session" in signed)) throw new Error(signed.error);
    expect(signed.session).toMatch(/^cs2\.owner\.[A-Za-z0-9_-]{43}$/);
    expect(await rpc.signedIn(signed.session)).toEqual({ account: "owner", device: "Mac app", session: expect.stringMatching(/^s_/) });
    expect(await rpc.appSession(first, "the app's secret", "Mac app")).toEqual(expired);

    const guessed = await code();
    expect(await rpc.appSession(guessed, "another secret", "Mac app")).toEqual(expired);
    expect(await rpc.appSession(guessed, "the app's secret", "Mac app")).toEqual(expired);
    expect(await rpc.appSession("nonsense", "the app's secret", "Mac app")).toEqual(expired);
    expect(await code(Promise.resolve("not a hash"))).toBe("Start again from the Bucky app.");

    await rpc.clientSignOut(browser.session);
    expect(await code()).toBe("Signed out");
    expect(await rpc.signedIn(signed.session)).not.toBeNull();
  });

  it("makes an account from an invite once, and says why another code does not work", async () => {
    google({
      newcomer: { sub: "s-new", email: "new@example.com", name: "Newcomer" },
      late: { sub: "s-late", email: "late@example.com" },
      stale: { sub: "s-stale", email: "stale@example.com" },
      typo: { sub: "s-typo", email: "typo@example.com" },
    });
    const now = Date.now();
    const invite = await invited("for newcomer", now);
    expect(invite).toEqual({ code: expect.stringMatching(/^[A-Z2-7]{12}$/), expiresAt: now + INVITE_TTL_MS });
    const typed = invite.code.toLowerCase().replace(/(.{4})/g, "$1-").replace(/-$/, "");
    const made = await finish("newcomer", typed);
    if (!("session" in made)) throw new Error(made.error);
    const account = sessionAccount(made.session)!;
    expect(account).toMatch(ACCOUNT_ID);
    expect(account).not.toBe(FOUNDER);
    expect(await rpc.signedIn(made.session)).toEqual({ account, device: "laptop", session: expect.stringMatching(/^s_/) });
    expect(await rpc.clientSession(made.session)).toBeNull();
    expect(await env.DIRECTORY.prepare("SELECT email, name, plan FROM accounts WHERE id = ?").bind(account).first()).toEqual({ email: "new@example.com", name: "Newcomer", plan: "free" });
    expect(await finish("newcomer")).toMatchObject({ session: expect.stringMatching(new RegExp(`^cs2\\.${account}\\.`)) });

    expect(await finish("late", invite.code)).toEqual({ reason: "invite_used", error: "That invite was already used. Each one works once." });
    await env.DIRECTORY.prepare("INSERT INTO invites (code, created_at, expires_at) VALUES ('STALECODE', 1, ?)").bind(now - 1).run();
    expect(await finish("stale", "stalecode")).toEqual({ reason: "invite_expired", error: "That invite has expired. Continue with Google to join the waitlist." });
    expect(await finish("typo", "NOTACODE")).toEqual({ reason: "invite_unknown", error: "That invite link is not one we sent. Check the link in your email." });
    expect((await env.DIRECTORY.prepare("SELECT count(*) AS n FROM accounts WHERE email IN ('late@example.com', 'stale@example.com', 'typo@example.com')").first())!.n).toBe(0);
  });

  it("makes one account when two signups race for one code", async () => {
    const now = Date.now();
    const { code } = await invited("raced", now);
    const results = await Promise.all(
      ["r1", "r2", "r3"].map((sub) => signUp(env, { sub, email: `${sub}@example.com`, name: sub }, code, now)),
    );
    expect(results.filter((r) => "account" in r)).toHaveLength(1);
    expect(results.filter((r) => "reason" in r && r.reason === "invite_used")).toHaveLength(2);
  });

  it("signs one person in twice at once into the one account their invite made", async () => {
    const now = Date.now();
    const { code } = await invited("double click", now);
    const twice = { sub: "s-twice", email: "twice@example.com", name: "Twice" };
    const [a, b] = await Promise.all([signUp(env, twice, code, now), signUp(env, twice, code, now)]);
    expect(a).toEqual({ account: expect.stringMatching(ACCOUNT_ID) });
    expect(b).toEqual(a);
  });

  it("keeps a device signed in while it is used within 30 days, and ends it after 30 idle days", async () => {
    const token = await ledger(env, FOUNDER).createClientSession("phone", "cs2.owner.");
    const idle = async (ms: number) =>
      runInDurableObject(ledger(env, FOUNDER), (_, state) => {
        state.storage.sql.exec("UPDATE client_sessions SET last_used_at = ? WHERE device = 'phone'", Date.now() - ms);
      });
    await idle(CLIENT_SESSION_IDLE_MS - 60_000);
    expect(await rpc.signedIn(token)).toMatchObject({ account: "owner", device: "phone" });
    await idle(CLIENT_SESSION_IDLE_MS + 1);
    expect(await rpc.signedIn(token)).toBeNull();
    expect(["cs2.owner.short", "cs2.Owner." + "a".repeat(43), "cs2.aaaaaaaaaaaaaaaa." + "a".repeat(43), "cs_x", 4].map(sessionAccount)).toEqual([
      null,
      null,
      "aaaaaaaaaaaaaaaa",
      "owner",
      null,
    ]);
  });
});

describe("the waitlist", () => {
  const waiting = async (now = Date.now()) => (await waitlist(env, now)).people.map((p) => p.email);
  const codeFor = async (email: string) => (await invites(env, Date.now())).find((i) => i.email === email && i.usedBy === null)!.code;

  beforeEach(async () => {
    await env.DIRECTORY.batch(["DELETE FROM waitlist", "DELETE FROM invites", "DELETE FROM settings", "DELETE FROM identities WHERE account != 'owner'", "DELETE FROM accounts WHERE id != 'owner'"].map((sql) => env.DIRECTORY.prepare(sql)));
  });

  it("takes whoever signs in without an invite, once, and lets them in at their next sign-in", async () => {
    google({ ann: { sub: "s-ann", email: "ann@example.com", name: "Ann" }, moved: { sub: "s-ann", email: "ann@new.example.com", name: "Ann" }, bob: { sub: "s-bob", email: "bob@example.com" } });
    expect(await finish("ann")).toEqual(WAITLISTED);
    expect(await finish("bob")).toEqual(WAITLISTED);
    const joined = (await waitlist(env, Date.now())).people[0]!.joinedAt;
    expect(await finish("moved")).toEqual(WAITLISTED);
    expect(await waitlist(env, Date.now())).toEqual({
      people: [
        { subject: "s-ann", email: "ann@new.example.com", name: "Ann", joinedAt: joined, lapsedAt: null },
        { subject: "s-bob", email: "bob@example.com", name: "Somebody", joinedAt: expect.any(Number), lapsedAt: null },
      ],
      total: 2,
    });
    expect((await env.DIRECTORY.prepare("SELECT count(*) AS n FROM accounts WHERE id != 'owner'").first())!.n).toBe(0);

    const kept = await letIn(env, "s-ann", Date.now());
    expect(kept).toEqual({ code: await codeFor("ann@new.example.com") });
    expect(await letIn(env, "s-ann", Date.now())).toEqual(kept);
    expect(await waiting()).toEqual(["bob@example.com"]);
    expect((await invites(env, Date.now())).map((i) => [i.note, i.email])).toEqual([["ann@new.example.com", "ann@new.example.com"]]);

    const made = await finish("ann");
    expect(made).toMatchObject({ session: expect.stringMatching(/^cs2\./), next: "/bots/brew" });
    expect(await invites(env, Date.now())).toMatchObject([{ email: null, usedBy: sessionAccount((made as { session: string }).session) }]);
    expect((await env.DIRECTORY.prepare("SELECT count(*) AS n FROM waitlist WHERE subject = 's-ann'").first())!.n).toBe(0);
    expect(await letIn(env, "s-ann", Date.now())).toBe("gone");
  });

  it("keeps an invite for the Google account that waited, whoever opens its link", async () => {
    google({ ann: { sub: "s-ann", email: "ann@example.com" }, eve: { sub: "s-eve", email: "eve@example.com" } });
    await finish("ann");
    await letIn(env, "s-ann", Date.now());
    const code = await codeFor("ann@example.com");
    expect(await finish("eve", code)).toEqual({ reason: "invite_other", error: "That invite is for another Google account. Continue with the one it was sent to." });
    expect(await waiting()).toEqual([]);
    expect(await finish("ann", code)).toMatchObject({ session: expect.stringMatching(/^cs2\./) });
  });

  it("lets someone kept an invite in even when the link they opened no longer works", async () => {
    google({ ann: { sub: "s-ann", email: "ann@example.com" } });
    const spent = await invited("somebody else");
    await revokeInvite(env, spent.code, Date.now());
    await finish("ann");
    await letIn(env, "s-ann", Date.now());
    expect(await finish("ann", spent.code)).toMatchObject({ session: expect.stringMatching(/^cs2\./) });
  });

  it("puts someone back at their old place once the invite kept for them expires", async () => {
    google({ ann: { sub: "s-ann", email: "ann@example.com" }, bob: { sub: "s-bob", email: "bob@example.com" } });
    await finish("ann");
    await finish("bob");
    const now = Date.now();
    await letIn(env, "s-ann", now - INVITE_TTL_MS - 1);
    expect((await waitlist(env, now)).people).toMatchObject([{ email: "ann@example.com", lapsedAt: now - 1 }, { email: "bob@example.com", lapsedAt: null }]);
    expect(await finish("ann")).toEqual(WAITLISTED);
    await leaveWaitlist(env, "s-ann");
    expect(await waiting()).toEqual(["bob@example.com"]);
  });

  it("holds new invites once every free place is taken, and honours the ones already open", async () => {
    google({ ann: { sub: "s-ann", email: "ann@example.com" }, bob: { sub: "s-bob", email: "bob@example.com" }, cat: { sub: "s-cat", email: "cat@example.com" } });
    const now = Date.now();
    await setFreePlaces(env, 2);
    await finish("ann");
    await finish("bob");
    const link = await invited("cat");
    expect(await letIn(env, "s-ann", now)).toEqual({ code: expect.any(String) });
    expect(await freePlaces(env, now)).toEqual({ limit: 2, accounts: 0, invites: 2 });
    expect(await letIn(env, "s-bob", now)).toBe("full");
    expect(await issueInvite(env, "one more", now)).toBeNull();

    await setFreePlaces(env, 1);
    expect(await finish("cat", link.code)).toMatchObject({ session: expect.stringMatching(/^cs2\./) });
    expect(await finish("ann")).toMatchObject({ session: expect.stringMatching(/^cs2\./) });
    expect(await freePlaces(env, now)).toEqual({ limit: 1, accounts: 2, invites: 0 });

    await env.DIRECTORY.prepare("UPDATE accounts SET plan = 'plus' WHERE email = 'ann@example.com'").run();
    expect(await letIn(env, "s-bob", now)).toBe("full");
    await setFreePlaces(env, null);
    expect(await letIn(env, "s-bob", now)).toEqual({ code: expect.any(String) });
  });

  it("gives the last free place to one of several let in at once", async () => {
    google(Object.fromEntries(["a", "b", "c"].map((who) => [who, { sub: `s-${who}`, email: `${who}@example.com` }])));
    for (const who of ["a", "b", "c"]) await finish(who);
    await setFreePlaces(env, 1);
    const now = Date.now();
    const answers = await Promise.all(["a", "b", "c"].map((who) => letIn(env, `s-${who}`, now)));
    expect(answers.filter((a) => a !== "full")).toHaveLength(1);
    expect(await freePlaces(env, now)).toEqual({ limit: 1, accounts: 0, invites: 1 });
  });
});
