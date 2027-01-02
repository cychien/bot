// The owner's chat client through the Worker: sign-in through the gateway, the session cookie, and the client socket.
// A browser that is not signed in gets nothing but 401s.
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Desk, desk } from "../src/desk";
import type { Env } from "../src/env";
import { SCREEN_PAIRED } from "../src/wire";
import { APP, Box, type Device, type World, call, device, fakeWorld, gateway, inbox, now, reset, rows, socket, tick, wakes, withCoding } from "./harness";
import { subscriber } from "./push";

const json = (text: string): unknown => JSON.parse(text);

let world: World;

beforeEach(async () => {
  await reset();
  world = fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("answers for a script that is not here with an error that nobody keeps, never with the page", async () => {
  const answer = await exports.default.fetch(new Request(`${APP}/assets/index-gone.js`));
  expect([answer.status, answer.headers.get("cache-control")]).toEqual([404, "no-store"]);
});

describe("a browser that is not signed in", () => {
  it("is refused by every client route and the socket, whatever cookie it makes up", async () => {
    for (const [path, method] of [
      ["/v1/client/me", "GET"],
      ["/v1/client/inbox", "GET"],
      ["/v1/client/announcement", "GET"],
      ["/v1/client/announcements", "GET"],
      ["/v1/client/announcement/away", "POST"],
      ["/v1/client/announcement/images/a.png", "GET"],
      ["/v1/client/connect", "GET"],
      ["/v1/client/quick-reply", "POST"],
      ["/v1/client/session", "DELETE"],
      ["/v1/client/anything", "GET"],
    ] as const) {
      expect((await call(path, { method })).status, `${method} ${path}`).toBe(401);
      expect((await call(path, { method, session: "cs_made-up" })).status, `${method} ${path} with a made-up cookie`).toBe(401);
    }
    expect(await (await call("/v1/client/me")).json()).toEqual({ error: "signed out" });
    expect((await socket("cs_made-up")).status).toBe(401);
  });

  it("cannot sign in from another site's page", async () => {
    const res = await call("/v1/client/session/options", { method: "POST", origin: "https://evil.example.net" });
    expect(res.status).toBe(403);
    expect((await call("/v1/client/session", { method: "POST", origin: null, body: JSON.stringify({ challengeId: "ch_sign_in", response: { ok: true } }) })).status).toBe(403);
  });

  it("gets a session cookie only from a passkey the gateway verified", async () => {
    const options = await call("/v1/client/session/options", { method: "POST" });
    expect(await options.json()).toEqual({ challengeId: "ch_sign_in", options: { rpId: "example.com" } });
    const refused = await call("/v1/client/session", { method: "POST", body: JSON.stringify({ challengeId: "ch_sign_in", response: { ok: false } }) });
    expect(refused.status).toBe(400);
    expect(refused.headers.get("set-cookie")).toBeNull();
    const signed = await call("/v1/client/session", { method: "POST", body: JSON.stringify({ challengeId: "ch_sign_in", response: { ok: true }, device: "Mac Chrome" }) });
    expect(signed.status).toBe(200);
    expect(signed.headers.get("set-cookie")).toBe("__Host-session=cs_signed_in; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=2592000");
    expect(await (await call("/v1/client/me", { session: "cs_signed_in" })).json()).toEqual({ device: "Mac Chrome", library: true });
  });

  const SPENT = ["__Host-signin", "__Host-signin-return"].map((name) => `${name}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`);

  it("signs in with Google only in the browser that started it, and comes back to where it was headed", async () => {
    expect(await (await call("/v1/client/signin/methods")).json()).toEqual({ google: true, beta: true });
    const start = await call("/v1/client/signin?next=/bots/brew&device=Mac%20Chrome&invite=BK7", { origin: null, redirect: "manual" });
    expect(start.status).toBe(302);
    const sent = new URL(start.headers.get("location")!);
    expect(sent.origin + sent.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(sent.searchParams.get("redirect_uri")).toBe(`${APP}/v1/client/signin/callback`);
    const [ties, page] = start.headers.getSetCookie();
    const nonce = /^__Host-signin=([^;]+); Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/.exec(ties!)![1]!;
    expect(page).toBe("__Host-signin-return=%2Fbots%2Fbrew; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600");
    const state = sent.searchParams.get("state")!;
    expect(JSON.parse(atob(state))).toEqual({ nonce, invite: "BK7", device: "Mac Chrome", next: "/bots/brew" });

    const back = (code: string, cookie: string | null) =>
      call(`/v1/client/signin/callback?code=${code}&state=${encodeURIComponent(state)}`, { origin: null, redirect: "manual", headers: cookie ? { cookie: `__Host-signin=${cookie}` } : {} });
    for (const [code, cookie, reason] of [["g-owner", null, "signin_expired"], ["g-owner", "another-browser", "signin_expired"], ["g-stranger", nonce, "waitlisted"]] as const) {
      const refused = await back(code, cookie);
      expect([refused.status, refused.headers.get("location")]).toEqual([302, `/?signin_error=${reason}`]);
      expect(refused.headers.getSetCookie()).toEqual(SPENT);
    }
    const signed = await back("g-owner", nonce);
    expect([signed.status, signed.headers.get("location")]).toEqual([302, "/bots/brew"]);
    const token = "cs2.owner." + "g".repeat(43);
    expect(signed.headers.getSetCookie()).toEqual([
      ...SPENT,
      `__Host-session=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=2592000`,
    ]);
    expect(await (await call("/v1/client/me", { session: token })).json()).toEqual({ device: "Mac Chrome", library: true });

    const cancelled = await call("/v1/client/signin/callback?error=access_denied", { origin: null, redirect: "manual" });
    expect([cancelled.status, cancelled.headers.get("location")]).toEqual([302, "/"]);
  });

  it("comes back to the page it started from after a refusal or a change of mind, so that an app still gets its session", async () => {
    const page = "/open-app?challenge=c0ffee";
    const start = await call(`/v1/client/signin?next=${encodeURIComponent(page)}`, { origin: null, redirect: "manual" });
    const cookies = start.headers.getSetCookie().map((cookie) => cookie.split(";")[0]!).join("; ");
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const back = async (query: string, cookie = cookies) =>
      (await call(`/v1/client/signin/callback?${query}`, { origin: null, redirect: "manual", headers: { cookie } })).headers.get("location");
    expect(await back(`code=g-stranger&state=${encodeURIComponent(state)}`)).toBe(`${page}&signin_error=waitlisted`);
    expect(await back("error=access_denied")).toBe(page);
    expect(await back(`code=g-owner&state=${encodeURIComponent(state)}`)).toBe(page);
    for (const forged of ["https://evil.example.net/x", "//evil.example.net", "/\\evil.example.net", "%"]) {
      expect(await back("error=access_denied", `__Host-signin-return=${encodeURIComponent(forged)}`), forged).toBe("/");
    }
  });

  it("hands an app that sent its owner straight to Google its session, with nothing more to press", async () => {
    const back = async (page: string, code: string) => {
      const start = await call(`/v1/client/signin?next=${encodeURIComponent(page)}`, { origin: null, redirect: "manual" });
      const cookie = start.headers.getSetCookie().map((each) => each.split(";")[0]!).join("; ");
      const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
      return (await call(`/v1/client/signin/callback?code=${code}&state=${encodeURIComponent(state)}`, { origin: null, redirect: "manual", headers: { cookie } })).headers.get("location");
    };
    const page = "/open-app?challenge=c0ffee&direct=1";
    expect(await back(page, "g-owner")).toBe("bucky://signed-in?code=owner.c0ffee");
    expect(await back(page, "g-stranger")).toBe(`${page}&signin_error=waitlisted`);
    expect(await back("/bots/brew?challenge=c0ffee&direct=1", "g-owner")).toBe("/bots/brew?challenge=c0ffee&direct=1");
  });

  it("comes back to a trusted page it started from, and ignores any other", async () => {
    const back = async (from: string) => {
      const start = await call(`/v1/client/signin?next=/bots/brew&from=${encodeURIComponent(from)}`, { origin: null, redirect: "manual" });
      const cookies = start.headers.getSetCookie().map((cookie) => cookie.split(";")[0]!);
      const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
      const signed = await call(`/v1/client/signin/callback?code=g-owner&state=${encodeURIComponent(state)}`, {
        origin: null,
        redirect: "manual",
        headers: { cookie: cookies.join("; ") },
      });
      return signed.headers.get("location");
    };
    expect(await back("http://127.0.0.1:59905")).toBe("http://127.0.0.1:59905/bots/brew");
    expect(await back("https://review.example.com/bots")).toBe("https://review.example.com/bots/brew");
    for (const from of [APP, "https://evil.example.net", "http://127.0.0.1", "http://127.0.0.2:5173", "not a url"]) {
      expect(await back(from), from).toBe("/bots/brew");
    }

    const forged = await call("/v1/client/signin/callback?error=access_denied", { origin: null, redirect: "manual", headers: { cookie: "__Host-signin-return=https://evil.example.net" } });
    expect(forged.headers.get("location")).toBe("/");
    const cancelled = await call("/v1/client/signin/callback?error=access_denied", { origin: null, redirect: "manual", headers: { cookie: "__Host-signin-return=http://127.0.0.1:59905" } });
    expect(cancelled.headers.get("location")).toBe("http://127.0.0.1:59905/");
  });

  it("enrolls a first passkey only with the owner's code", async () => {
    const wrong = await call("/v1/client/enroll/options", { method: "POST", body: JSON.stringify({ code: "NOPE" }) });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toEqual({ error: "That code is wrong or expired." });
    const options = await call("/v1/client/enroll/options", { method: "POST", body: JSON.stringify({ code: "GOODCODE" }) });
    expect(await options.json()).toEqual({ challengeId: "ch_enroll", options: { rp: { id: "example.com" } } });
    const enrolled = await call("/v1/client/enroll", { method: "POST", body: JSON.stringify({ challengeId: "ch_enroll", response: { ok: true }, device: "iPhone Safari" }) });
    expect(enrolled.headers.get("set-cookie")).toContain("__Host-session=cs_enrolled;");
  });
});

describe("a signed-in device", () => {
  it("opens the socket only from the client's own page and gets the bot list", async () => {
    expect((await call("/v1/client/connect", { session: "cs_phone", origin: "https://evil.example.net", headers: { upgrade: "websocket" } })).status).toBe(403);
    const box = await Box.connect();
    await tick(0);
    const phone = await socket("cs_phone");
    expect(phone.status).toBe(101);
    phone.ws!.send(JSON.stringify({ t: "hello", since: null }));
    await vi.waitFor(() => expect(phone.frames).toHaveLength(1));
    expect(phone.frames).toMatchObject([{ t: "snapshot", bots: [{ id: "brew-site", name: "brew-site", online: true }], messages: [], turns: [] }]);
    void box;
  });

  it("delivers the snapshot on upgrade and suppresses just the matching compatibility hello", async () => {
    expect((await socket("cs_made-up", "?hello=info")).status).toBe(401);
    await Box.connect();
    const phone = await socket("cs_phone", "?hello=info");
    await vi.waitFor(() => expect(phone.frames).toMatchObject([{ t: "snapshot", bots: [{ id: "brew-site" }] }]));
    const hello = JSON.stringify({ t: "hello", since: null, caps: ["info"] });
    phone.ws!.send(hello);
    await tick(0);
    expect(phone.frames).toHaveLength(1);
    phone.ws!.send(hello);
    await tick(0);
    expect(phone.frames).toHaveLength(2);
  });

  it("replays missed events on upgrade and recovers a cursor ahead of the Desk", async () => {
    await Box.connect();
    const first = await device();
    const cursor = first.frames[0]!.seq;
    await first.send({ t: "tab", bot: "brew-site", tab: "new-tab", op: "open" });
    const phone = await socket("cs_phone", "?hello=info&since=" + cursor);
    await vi.waitFor(() => expect(phone.frames.at(-1)).toMatchObject({ t: "ready" }));
    expect(phone.frames[0]).toMatchObject({ t: "event", seq: cursor + 1 });
    const { seq } = phone.frames.at(-1) as { seq: number };
    const back = await socket("cs_phone", "?hello=info&since=" + seq);
    await vi.waitFor(() => expect(back.frames).toEqual([{ t: "ready", seq, account: "owner", computers: [] }]));
    back.ws!.send(JSON.stringify({ t: "hello", since: null, caps: ["info"] }));
    await tick(0);
    expect(back.frames.at(-1)).toMatchObject({ t: "snapshot", seq });
    const stale = await socket("cs_phone", "?hello=info&since=" + (seq + 1));
    await vi.waitFor(() => expect(stale.frames).toMatchObject([{ t: "snapshot", seq }]));
  });

  it("starts over a device whose cursor counts in the log of another account", async () => {
    await Box.connect();
    const { seq } = (await device()).frames[0]!;
    const same = await socket("cs_phone", `?hello=info&since=${seq}&account=owner`);
    await vi.waitFor(() => expect(same.frames).toMatchObject([{ t: "ready", seq, account: "owner" }]));
    const other = await socket("cs_phone", `?hello=info&since=${seq}&account=someone`);
    await vi.waitFor(() => expect(other.frames).toMatchObject([{ t: "snapshot", seq, account: "owner", bots: [{ id: "brew-site" }] }]));
    other.ws!.send(JSON.stringify({ t: "hello", since: seq, caps: ["info"] }));
    await tick(0);
    expect(other.frames).toHaveLength(1);
  });

  it("is signed out everywhere by signing out, and its socket closes once the session is rechecked", async () => {
    const phone = await socket("cs_phone");
    let closed: number | null = null;
    phone.ws!.addEventListener("close", (e) => {
      closed = e.code;
    });
    const out = await call("/v1/client/session", { method: "DELETE", session: "cs_phone" });
    expect(out.headers.get("set-cookie")).toBe("__Host-session=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0");
    expect((await call("/v1/client/me", { session: "cs_phone" })).status).toBe(401);
    await tick(5 * 60_000 + 1);
    phone.ws!.send(JSON.stringify({ t: "hello", since: null }));
    await vi.waitFor(() => expect(closed).toBe(1008));
    expect(phone.frames).toEqual([]);
  });
});

describe("an announcement", () => {
  const news = { id: 7, title: "News", body: "What changed.", details: "- more", image: "x.png", publishedAt: 5 };

  it("reaches the surface it is for until the account puts it away", async () => {
    const shown = async (on: string) => ((await (await call(`/v1/client/announcement?on=${on}`, { session: "cs_phone" })).json()) as { announcement: unknown }).announcement;
    expect(await shown("web")).toBeNull();
    await gateway().announce({ ...news, shownOn: "ios" });
    expect([await shown("ios"), await shown("web")]).toEqual([news, null]);
    expect((await call("/v1/client/announcement/away", { method: "POST", session: "cs_phone", body: JSON.stringify({ id: "7" }) })).status).toBe(400);
    expect((await call("/v1/client/announcement/away", { method: "POST", session: "cs_phone", body: JSON.stringify({ id: 7 }) })).status).toBe(200);
    expect(await shown("ios")).toBeNull();
    await gateway().announce({ ...news, id: 8 });
    const all = async (on: string) => ((await (await call(`/v1/client/announcements?on=${on}`, { session: "cs_phone" })).json()) as { announcements: { id: number }[] }).announcements.map(({ id }) => id);
    expect([await all("ios"), await all("web")]).toEqual([[8, 7], [8]]);
  });

  it("serves its picture from the bucket, and nothing else that lies there", async () => {
    const name = `${"a".repeat(64)}.png`;
    await env.FILES!.put(`announcements/${name}`, "png");
    await env.FILES!.put("secret.png", "no");
    const picture = await call(`/v1/client/announcement/images/${name}`, { session: "cs_phone" });
    expect([picture.status, picture.headers.get("content-type"), await picture.text()]).toEqual([200, "image/png", "png"]);
    expect((await call("/v1/client/announcement/images/..%2Fsecret.png", { session: "cs_phone" })).status).toBe(404);
  });
});

describe("the client's files", () => {
  it("are not served for /v1 paths the Worker does not know", async () => {
    expect((await call("/v1/nothing")).status).toBe(404);
  });
});

const MIN = 60_000;

describe("chatting with a bot", () => {
  it("carries the signed-in browser's timezone to the session and ignores an invalid replacement", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device();
    for (const timezone of ["Asia/Taipei", "../../etc/localtime", "Unknown/Place"]) {
      await phone.send({ t: "hello", caps: ["info"], since: null, timezone });
    }
    await phone.send({ t: "send", bot: "brew-site", clientId: "local-day", text: "今天永和氣溫" });
    await vi.waitFor(() => expect(box.turns()[0]?.session).toMatchObject({ timezone: "Asia/Taipei" }));
  });

  it("shows a message sent on one device, and its streaming reply, on every device", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device("cs_phone");
    const mac = await signedInDevice("Mac Chrome");
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "Make the hero blue" });
    await vi.waitFor(() => expect(phone.frames.some((f) => f.t === "sent")).toBe(true));
    const sent = phone.frames.find((f) => f.t === "sent")!;
    expect(sent).toMatchObject({ clientId: "m1", message: { bot: "brew-site", role: "owner", text: "Make the hero blue", turn: "c:m1", clientId: "m1" } });
    await vi.waitFor(() => expect(mac.events().some((e) => e.kind === "message")).toBe(true));
    expect(mac.events().find((e) => e.kind === "message")!.message).toEqual(sent.message);
    await vi.waitFor(() => expect(box.turns()).toEqual([{ t: "turn", turn: "c:m1", session: { id: expect.any(String), fresh: true }, text: "Make the hero blue", choice: { model: null, effort: null } }]));

    await box.durable({ t: "accepted", turn: "c:m1" });
    await box.durable({ t: "started", turn: "c:m1", session: box.turns()[0]!.session.id, at: now() });
    await box.send({ t: "delta", turn: "c:m1", text: "Making it" } as never);
    await box.send({ t: "progress", turn: "c:m1", steps: [{ kind: "tool", name: "Edit", summary: "hero.css" }] });
    await box.send({ t: "delta", turn: "c:m1", text: "Making it blue." } as never);
    for (const d of [phone, mac]) {
      await vi.waitFor(() => expect(d.frames.filter((f) => f.t === "delta").map((f) => f.text)).toEqual(["Making it", "Making it blue."]));
      expect(d.frames.filter((f) => f.t === "step")).toEqual([{ t: "step", turn: "c:m1", bot: "brew-site", tab: "main:brew-site", steps: [{ kind: "tool", name: "Edit", summary: "hero.css" }] }]);
    }
    await box.durable({ t: "finished", turn: "c:m1", outcome: { kind: "done" }, reply: "The hero is blue now.", usage: null, at: now() });
    for (const d of [phone, mac]) {
      await vi.waitFor(() => expect(d.events().filter((e) => e.kind === "message").map((e) => [e.message.role, e.message.text, e.message.outcome])).toEqual([
        ["owner", "Make the hero blue", null],
        ["bot", "The hero is blue now.", { kind: "done" }],
      ]));
      expect(d.events().filter((e) => e.kind === "turn").map((e) => e.turn.state)).toEqual(["queued", "sent", "accepted", "started", "finished"]);
    }
  });

  it("shows how a turn got to its reply, as it runs and after, and opens each tool call's input and output on demand", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device("cs_phone");
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "Fix the build" });
    await vi.waitFor(() => expect(box.turns()).toHaveLength(1));
    await box.durable({ t: "accepted", turn: "c:m1" });
    const startedAt = now();
    await box.durable({ t: "started", turn: "c:m1", session: box.turns()[0]!.session.id, at: startedAt });
    await box.send({
      t: "progress",
      turn: "c:m1",
      steps: [
        { kind: "text", text: "Running the tests." },
        { kind: "tool", id: "tu1", name: "Bash", summary: "npm test", detail: "npm test -- --run" },
      ],
    });
    await box.send({ t: "progress", turn: "c:m1", steps: [{ kind: "result", id: "tu1", text: "1 failed: hero.test.ts", failed: true }] });
    await box.send({ t: "progress", turn: "c:m1", steps: [{ kind: "tool", id: "tu2", name: "Edit", summary: "hero.css", detail: "/w/hero.css\n\n- red\n+ blue" }] });
    await vi.waitFor(() => expect(phone.frames.filter((f) => f.t === "step")).toHaveLength(3));
    expect(phone.frames.filter((f) => f.t === "step").map((f) => f.steps)).toEqual([
      [{ kind: "text", text: "Running the tests." }, { kind: "tool", id: "tu1", name: "Bash", summary: "npm test" }],
      [{ kind: "result", id: "tu1", text: "", failed: true }],
      [{ kind: "tool", id: "tu2", name: "Edit", summary: "hero.css" }],
    ]);
    const joining = await signedInDevice("Mac Chrome");
    expect(joining.frames[0]!.turns).toEqual([
      {
        id: "c:m1",
        bot: "brew-site",
        tab: "main:brew-site",
        state: "started",
        startedAt,
        steps: [
          { kind: "text", text: "Running the tests." },
          { kind: "tool", id: "tu1", name: "Bash", summary: "npm test", failed: true },
          { kind: "tool", id: "tu2", name: "Edit", summary: "hero.css", failed: null },
        ],
      },
    ]);
    await box.send({ t: "progress", turn: "c:m1", steps: [{ kind: "result", id: "tu2", text: "ok", failed: false }, { kind: "text", text: "Fixed: the hero is blue." }] });
    await box.durable({ t: "finished", turn: "c:m1", outcome: { kind: "done" }, reply: "Fixed: the hero is blue.", usage: null, at: startedAt + 4200 });
    await vi.waitFor(() => expect(phone.events().some((e) => e.kind === "message" && e.message.role === "bot")).toBe(true));
    expect(phone.events().find((e) => e.kind === "message" && e.message.role === "bot")!.message.process).toEqual({
      durationMs: 4200,
      steps: [
        { kind: "text", text: "Running the tests." },
        { kind: "tool", id: "tu1", name: "Bash", summary: "npm test", failed: true },
        { kind: "tool", id: "tu2", name: "Edit", summary: "hero.css", failed: false },
        { kind: "said", from: 0, to: 24 },
      ],
      omitted: 0,
    });
    const answer = await call("/v1/client/turns/c%3Am1/transcript", { session: "cs_phone" });
    expect(await answer.json()).toEqual({
      steps: [
        { kind: "text", text: "Running the tests." },
        { kind: "tool", id: "tu1", name: "Bash", summary: "npm test", failed: true, detail: "npm test -- --run", output: "1 failed: hero.test.ts" },
        { kind: "tool", id: "tu2", name: "Edit", summary: "hero.css", failed: false, detail: "/w/hero.css\n\n- red\n+ blue", output: "ok" },
        { kind: "text", text: "Fixed: the hero is blue." },
      ],
    });
    expect((await call("/v1/client/turns/c%3Am1/transcript")).status).toBe(401);
    expect((await call("/v1/client/turns/nope/transcript", { session: "cs_phone" })).status).toBe(404);
  });

  it("tells every device the bot's slash commands when its Sprite says new ones, and a device that joins later gets them", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device("cs_phone");
    const list = [
      { name: "compact", description: "Summarize the conversation so far to free up context" },
      { name: "seo-data", description: "The shared data layer of the SEO skills." },
    ];
    await box.send({ t: "commands", commands: list });
    await box.send({ t: "commands", commands: list });
    await vi.waitFor(() => expect(phone.events().filter((e) => e.kind === "commands")).toHaveLength(1));
    expect(phone.events().find((e) => e.kind === "commands")).toMatchObject({ kind: "commands", bot: "brew-site", commands: list });
    await box.send({ t: "commands", commands: [{ name: "bad name", description: "" }] } as never);
    const later = await signedInDevice("Mac Chrome");
    expect(later.frames[0]!.commands).toEqual({ "brew-site": list });
    expect(phone.events().filter((e) => e.kind === "commands")).toHaveLength(1);
  });

  it("takes a message once however often a device resends it, and refuses one for a bot that does not exist", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "hi" });
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "hi" });
    await vi.waitFor(() => expect(phone.frames.filter((f) => f.t === "sent")).toHaveLength(2));
    expect(await rows("SELECT role, text FROM chat_messages")).toEqual([{ role: "owner", text: "hi" }]);
    await vi.waitFor(() => expect(box.turns()).toHaveLength(1));
    await phone.send({ t: "send", bot: "nobody", clientId: "m2", text: "hi" });
    await vi.waitFor(() => expect(phone.frames.at(-1)).toEqual({ t: "refused", clientId: "m2", reason: "There is no bot named nobody." }));
  });

  it("stops the running turn, and a new session starts a conversation of its own", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "long job" });
    await vi.waitFor(() => expect(box.turns()).toHaveLength(1));
    const first = box.turns()[0]!;
    await box.durable({ t: "accepted", turn: "c:m1" });
    await box.durable({ t: "started", turn: "c:m1", session: first.session.id, at: now() });
    await phone.send({ t: "stop", bot: "brew-site" });
    await vi.waitFor(() => expect(box.received.filter((f) => f.t === "stop")).toEqual([{ t: "stop", session: first.session.id }]));
    await box.durable({ t: "finished", turn: "c:m1", outcome: { kind: "stopped" }, reply: "", usage: null, at: now() });
    await phone.send({ t: "tab", op: "open", bot: "brew-site", tab: "tab-a" });
    await phone.send({ t: "send", bot: "brew-site", tab: "tab-a", clientId: "m2", text: "start over" });
    await vi.waitFor(() => expect(box.turns()).toHaveLength(2));
    expect(box.turns()[1]!.session.fresh).toBe(true);
    expect(box.turns()[1]!.session.id).not.toBe(first.session.id);
    expect((await rows("SELECT tab, role, text, outcome FROM chat_messages ORDER BY id")).map((r) => [r.tab, r.role, r.text, r.outcome])).toEqual([
      ["main:brew-site", "owner", "long job", null],
      ["main:brew-site", "bot", "", '{"kind":"stopped","recovery":"available"}'],
      ["tab-a", "owner", "start over", null],
    ]);
  });

  it("catches a device up event by event after a gap, and from a snapshot with the running turn when it has nothing", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "one" });
    await vi.waitFor(() => expect(phone.events().length).toBeGreaterThan(0));
    const seen = phone.events().at(-1)!.seq as number;
    phone.close();
    await vi.waitFor(() => expect(box.turns()).toHaveLength(1));
    await box.durable({ t: "accepted", turn: "c:m1" });
    await box.durable({ t: "started", turn: "c:m1", session: box.turns()[0]!.session.id, at: now() });
    await box.send({ t: "progress", turn: "c:m1", steps: [{ kind: "text", text: "Thinking" }] });

    const back = await device("cs_phone", seen);
    await vi.waitFor(() => expect(back.frames.at(-1)?.t).toBe("ready"));
    expect(back.frames.map((f) => (f.t === "event" ? `${f.kind}:${f.kind === "turn" ? f.turn.state : ""}` : f.t))).toEqual(["turn:accepted", "turn:started", "ready"]);
    expect(back.frames.every((f, i, all) => i === 0 || f.t === "ready" || f.seq > all[i - 1]!.seq)).toBe(true);

    const fresh = await device("cs_phone", null);
    expect(back.frames.at(-1)!.turns).toEqual(fresh.frames[0]!.turns);
    expect(fresh.frames[0]).toMatchObject({
      t: "snapshot",
      bots: [{ id: "brew-site", online: true }],
      messages: [{ role: "owner", text: "one" }],
      turns: [{ id: "c:m1", state: "started", steps: [{ kind: "text", text: "Thinking" }] }],
    });
    const ahead = await device("cs_phone", 10_000);
    expect(ahead.frames[0]!.t).toBe("snapshot");
  });

  it("serves older messages page by page to a signed-in device only", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device();
    for (let i = 1; i <= 3; i++) await phone.send({ t: "send", bot: "brew-site", clientId: `m${i}`, text: `n${i}` });
    void box;
    const ids = (await rows("SELECT id FROM chat_messages ORDER BY id")).map((r) => Number(r.id));
    const page = await call(`/v1/client/bots/brew-site/messages?before=${ids[2]}&limit=1`, { session: "cs_phone" });
    expect(((await page.json()) as { messages: { text: string }[] }).messages.map((m) => m.text)).toEqual(["n2"]);
    expect((await call("/v1/client/bots/brew-site/messages")).status).toBe(401);
  });

  it("tells every device when a bot goes offline and when it is back", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device();
    await box.leave(1000, "leaving");
    await vi.waitFor(() => expect(phone.events().filter((e) => e.kind === "bot").map((e) => e.bot.online)).toEqual([false]));
    await Box.connect();
    await vi.waitFor(() => expect(phone.events().filter((e) => e.kind === "bot").map((e) => e.bot.online)).toEqual([false, true]));
  });

  it("says in the chat, within a minute, that a bot whose Sprite does not answer could not be reached", async () => {
    const box = await Box.connect();
    await tick(0);
    await box.leave(1000, "leaving");
    await tick(0);
    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "hi" });
    for (let waited = 0; waited < MIN; waited += 15_000) await tick(15_000);
    expect((await gateway().poolSeen()).filter((c) => c.op === "wake")).toHaveLength(3);
    await vi.waitFor(() => expect(phone.events().filter((e) => e.kind === "message").map((e) => [e.message.role, e.message.text])).toEqual([
      ["owner", "hi"],
      ["note", "Could not reach brew-site. Your message is safe and goes out as soon as it answers."],
    ]));
  });
});

/** A second device, signed in through the passkey route so its session is its own. */
async function signedInDevice(name: string) {
  const res = await call("/v1/client/session", { method: "POST", body: JSON.stringify({ challengeId: "ch_sign_in", response: { ok: true }, device: name }) });
  const cookie = /__Host-session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
  return device(cookie);
}

describe("tabs", () => {
  const tabEvents = (d: Device) => d.frames.filter((f) => f.t === "event" && f.kind === "tab").map((f) => (f as { tab: Record<string, unknown> }).tab);
  const lastTab = (d: Device, id: string) => tabEvents(d).filter((t) => t.id === id).at(-1);
  async function start(box: Box, n: number) {
    await vi.waitFor(() => expect(box.turns()).toHaveLength(n));
    const t = box.turns()[n - 1]!;
    await box.durable({ t: "accepted", turn: t.turn });
    await box.durable({ t: "started", turn: t.turn, session: t.session.id, at: now() });
    return t;
  }
  const finish = (box: Box, turn: string) => box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: `done ${turn}`, usage: null, at: now() });

  it("runs a tab beside the main tab, each its own conversation, named by its first message, with its own history", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", tab: null, clientId: "m1", text: "make the hero blue" });
    const main = await start(box, 1);
    await phone.send({ t: "tab", op: "open", bot: "brew-site", tab: "tab-a" });
    await vi.waitFor(() => expect(lastTab(phone, "tab-a")).toMatchObject({ id: "tab-a", bot: "brew-site", title: "", main: false, closedAt: null, running: false, queued: false }));
    await phone.send({ t: "send", bot: "brew-site", tab: "tab-a", clientId: "m2", text: "fix the login page\nit loops on Safari" });
    const side = await start(box, 2);
    expect(side.session.id).not.toBe(main.session.id);
    expect(side.session.fresh).toBe(true);
    await vi.waitFor(() => expect(lastTab(phone, "tab-a")).toMatchObject({ title: "fix the login page", running: true }));

    await finish(box, main.turn);
    await finish(box, side.turn);
    await phone.send({ t: "send", bot: "brew-site", tab: null, clientId: "m3", text: "and the footer" });
    await phone.send({ t: "send", bot: "brew-site", tab: "tab-a", clientId: "m4", text: "and the signup" });
    await vi.waitFor(() => expect(box.turns()).toHaveLength(4));
    const [third, fourth] = [box.turns()[2]!, box.turns()[3]!].sort((a, b) => a.turn.localeCompare(b.turn));
    expect(third!.session.id).toBe(main.session.id);
    expect(fourth!.session).toEqual({ id: side.session.id, fresh: false });

    const page = async (tab: string) =>
      ((await (await call(`/v1/client/bots/brew-site/messages?tab=${tab}`, { session: "cs_phone" })).json()) as { messages: { role: string; text: string }[] }).messages.map((m) => `${m.role}:${m.text}`);
    expect(await page("tab-a")).toEqual(["owner:fix the login page\nit loops on Safari", "bot:done c:m2", "owner:and the signup"]);
    expect(await page("main:brew-site")).toEqual(["owner:make the hero blue", "bot:done c:m1", "owner:and the footer"]);
    const later = await signedInDevice("Mac Chrome");
    expect(later.frames[0]!.tabs.map((t: { id: string; title: string; main: boolean }) => [t.id, t.title, t.main])).toEqual([
      ["main:brew-site", "make the hero blue", true],
      ["tab-a", "fix the login page", false],
    ]);
    expect(later.frames[0]!.messages.map((m: { tab: string }) => m.tab)).toEqual(["main:brew-site", "tab-a", "main:brew-site", "tab-a", "main:brew-site", "tab-a"]);
  });

  it("runs at most 4 tabs at once: a fifth tab's message waits until one of them finishes", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", tab: null, clientId: "m0", text: "main work" });
    const first = await start(box, 1);
    for (let i = 1; i <= 4; i++) {
      await phone.send({ t: "tab", op: "open", bot: "brew-site", tab: `t${i}` });
      await phone.send({ t: "send", bot: "brew-site", tab: `t${i}`, clientId: `m${i}`, text: `work ${i}` });
      if (i < 4) await start(box, i + 1);
    }
    await vi.waitFor(() => expect(lastTab(phone, "t4")).toMatchObject({ running: false, queued: true }));
    await tick(0);
    expect(box.turns().map((t) => t.text)).toEqual(["main work", "work 1", "work 2", "work 3"]);
    await finish(box, first.turn);
    await vi.waitFor(() => expect(box.turns()).toHaveLength(5));
    expect(box.turns()[4]!.text).toBe("work 4");
    await vi.waitFor(() => expect(lastTab(phone, "t4")).toMatchObject({ running: true, queued: false }));
  });

  it("closes a tab: its running turn stops, its waiting one is dropped, a message to it is refused, and it reopens", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device();
    await phone.send({ t: "tab", op: "open", bot: "brew-site", tab: "tab-a" });
    await phone.send({ t: "send", bot: "brew-site", tab: "tab-a", clientId: "m1", text: "long job" });
    const t = await start(box, 1);
    await phone.send({ t: "send", bot: "brew-site", tab: "tab-a", clientId: "m2", text: "then this" });
    await phone.send({ t: "tab", op: "close", bot: "brew-site", tab: "tab-a" });
    await vi.waitFor(() => expect(box.received.filter((f) => f.t === "stop")).toEqual([{ t: "stop", session: t.session.id }]));
    await vi.waitFor(() => expect(lastTab(phone, "tab-a")).toMatchObject({ closedAt: expect.any(Number), queued: false }));
    expect(await rows("SELECT text, state, outcome FROM turns ORDER BY queued_at, rowid")).toEqual([
      { text: "long job", state: "started", outcome: null },
      { text: "then this", state: "finished", outcome: '{"kind":"stopped"}' },
    ]);
    await phone.send({ t: "send", bot: "brew-site", tab: "tab-a", clientId: "m3", text: "hello?" });
    await vi.waitFor(() => expect(phone.frames.at(-1)).toEqual({ t: "refused", clientId: "m3", reason: "That tab is closed; reopen it to write in it." }));
    await phone.send({ t: "send", bot: "brew-site", tab: "elsewhere", clientId: "m4", text: "hello?" });
    await vi.waitFor(() => expect(phone.frames.at(-1)).toEqual({ t: "refused", clientId: "m4", reason: "That tab is not this bot's." }));

    await phone.send({ t: "tab", op: "rename", bot: "brew-site", tab: "tab-a", title: "  Login  " });
    await phone.send({ t: "tab", op: "reopen", bot: "brew-site", tab: "tab-a" });
    await vi.waitFor(() => expect(lastTab(phone, "tab-a")).toMatchObject({ title: "Login", closedAt: null }));
    await phone.send({ t: "tab", op: "open", bot: "brew-site", tab: "main:other" });
    await phone.send({ t: "hello", since: 0 });
    await tick(0);
    expect(await rows("SELECT id, closed_at FROM tabs ORDER BY created_at, id")).toEqual([
      { id: "main:brew-site", closed_at: null },
      { id: "tab-a", closed_at: null },
    ]);
  });

  it("accepts legacy close for the last tab, and a note from the bot itself reopens Main", async () => {
    const box = await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    const phone = await device();
    await phone.send({ t: "tab", op: "open", bot: "brew-site", tab: "tab-a" });
    await phone.send({ t: "tab", op: "close", bot: "brew-site", tab: "main:brew-site" });
    await vi.waitFor(() => expect(lastTab(phone, "main:brew-site")).toMatchObject({ closedAt: expect.any(Number) }));
    await phone.send({ t: "tab", op: "close", bot: "brew-site", tab: "tab-a" });
    await vi.waitFor(() => expect(lastTab(phone, "tab-a")).toMatchObject({ closedAt: expect.any(Number) }));
    expect(await rows("SELECT id, closed_at IS NULL AS open FROM tabs ORDER BY created_at, id")).toEqual([
      { id: "main:brew-site", open: 0 },
      { id: "tab-a", open: 0 },
    ]);

    await withCoding();
    await box.durable({ t: "landed", id: "e-1", pr: "cychien/brew#3", text: "cychien/brew#3 merged." });
    await vi.waitFor(() => expect(lastTab(phone, "main:brew-site")).toMatchObject({ closedAt: null }));
    expect(await rows("SELECT tab, text FROM chat_messages WHERE role = 'note'")).toEqual([{ tab: "main:brew-site", text: "cychien/brew#3 merged." }]);
  });

  it("deletes the only session, including its history and running work, and stays empty after a restart", async () => {
    await runInDurableObject(desk(env), (_, state) => { new Desk(state, env as unknown as Env); });
    const box = await Box.connect("bot-brew", { caps: ["config"] });
    const sync = box.received.find((f) => f.t === "sync")!;
    await box.send({ t: "synced", rev: sync.rev, ok: true, detail: null });
    const phone = await device();
    const bot = "brew-site";
    const tab = "main:brew-site";
    await phone.send({ t: "send", bot, tab, clientId: "m1", text: "long job" });
    const t = await start(box, 1);
    await phone.send({ t: "send", bot, tab, clientId: "m2", text: "waiting" });
    await phone.send({ t: "tab", op: "delete", bot, tab });
    await vi.waitFor(() => expect(phone.frames).toContainEqual(expect.objectContaining({ kind: "tab-gone", bot, id: tab })));
    expect(box.received).toContainEqual({ t: "stop", session: t.session.id });
    await finish(box, t.turn);
    await runInDurableObject(desk(env), (_, state) => {
      new Desk(state, env as unknown as Env);
      for (const table of ["tabs", "sessions", "turns", "chat_messages"]) {
        expect(state.storage.sql.exec(`SELECT * FROM ${table}`).toArray()).toEqual([]);
      }
    });
    const later = await signedInDevice("Mac Chrome");
    expect(later.frames[0]).toMatchObject({ tabs: [], messages: [], turns: [] });
    await phone.send({ t: "tab", op: "open", bot, tab: "next" });
    await phone.send({ t: "send", bot, tab: "next", clientId: "m3", text: "next job" });
    await vi.waitFor(() => expect(box.turns().at(-1)?.text).toBe("next job"));
    await phone.send({ t: "tab", op: "delete", bot, tab: "next" });
    await vi.waitFor(() => expect(phone.frames).toContainEqual(expect.objectContaining({ kind: "tab-gone", id: "next" })));
    expect(await rows("SELECT id FROM tabs")).toEqual([]);
  });
});

describe("renaming a bot", () => {
  it("keeps the bots in the order the owner gave on every device, through a rename, with a new bot last", async () => {
    await Box.connect();
    await Box.connect("bot-seo", { project: "seo", sprite: "seo", url: "https://http--seo--default--bot-979.sprites.app" });
    const phone = await device();
    const laptop = await device();
    await phone.send({ t: "order", bots: ["seo", "nobody", "brew-site"] });
    await vi.waitFor(() => expect(laptop.events().at(-1)).toMatchObject({ kind: "order", bots: ["seo", "brew-site"] }));
    const sent = laptop.events().length;
    await phone.send({ t: "order", bots: ["seo"] });
    await phone.send({ t: "order", bots: "seo" });
    expect(laptop.events()).toHaveLength(sent);
    await phone.send({ t: "rename", bot: "seo", name: "Zed" });
    await Box.connect("bot-garden-token", { project: "garden", sprite: "bot-garden", url: "https://http--bot-garden--default--bot-979.sprites.app" });
    const later = await device();
    expect((later.frames[0] as { bots: { id: string }[] }).bots.map((b) => b.id)).toEqual(["seo", "brew-site", "garden"]);
  });

  it("shows the new name on every device and in a new snapshot, keeps its id, and ignores a blank or a bot that is not there", async () => {
    await Box.connect();
    await tick(0);
    const phone = await device("cs_phone");
    const laptop = await signedInDevice("Mac Chrome");
    const seed = phone.frames[0]!.bots[0].avatarSeed;
    expect(seed).toBe(String(now()));
    await phone.send({ t: "rename", bot: "brew-site", name: "   " });
    await phone.send({ t: "rename", bot: "nobody", name: "Ghost" });
    await phone.send({ t: "rename", bot: "brew-site", name: "  Engineer  " });
    const names = (frames: Record<string, any>[]) => frames.filter((f) => f.t === "event" && f.kind === "bot").map((f) => [f.bot.id, f.bot.name]);
    await vi.waitFor(() => expect(names(laptop.frames)).toEqual([["brew-site", "Engineer"]]));
    expect(names(phone.frames)).toEqual([["brew-site", "Engineer"]]);
    const later = await signedInDevice("iPad Safari");
    expect(later.frames).toMatchObject([{ t: "snapshot", bots: [{ id: "brew-site", name: "Engineer", avatarSeed: seed }] }]);
    expect(await rows("SELECT name, label FROM projects")).toEqual([{ name: "brew-site", label: "Engineer" }]);
  });
});

describe("setting a repository up from the client", () => {
  it("vouches for the owner's /land-setup to the gateway for that bot's Sprite, and still hands the bot the turn", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device("cs_phone");
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "/land-setup cychien/foo" });
    await phone.send({ t: "send", bot: "brew-site", clientId: "m2", text: "Then set up cychien/bar too" });
    await vi.waitFor(() => expect(box.turns().map((t) => t.text)).toEqual(["/land-setup cychien/foo"]));
    await vi.waitFor(async () => expect(await gateway().permits()).toEqual([["brew-site", "/land-setup cychien/foo"]]));
  });
});

describe("the plan", () => {
  const post = (path: string, body: unknown) => call(path, { method: "POST", session: "cs_phone", body: JSON.stringify(body) });

  it("reads the plan, and asks for the page of Polar's it names, coming back to Billing, for a signed-in device only", async () => {
    expect((await call("/v1/client/plan")).status).toBe(401);
    expect(await (await call("/v1/client/plan", { session: "cs_phone" })).json()).toMatchObject({ plan: "free", usedSeconds: 3600, offers: { plus: true } });
    for (const what of ["plus", "manage", "anything else", undefined]) {
      expect(await (await post("/v1/client/plan/billing", { what })).json()).toEqual({ url: "https://polar.test/checkout/ch_1" });
    }
    expect((await call("/v1/client/plan/billing", { method: "POST", session: "cs_phone", origin: "https://evil.example.net", body: "{}" })).status).toBe(403);
    const asked = (await gateway().bots()).filter((c) => c[0] === "billingLink");
    expect(asked).toEqual(["plus", "manage", "plus", "plus"].map((what) => ["billingLink", "https://app.example.com/billing", what]));
  });

  it("has the gateway set what extra hours may cost a month", async () => {
    expect(await (await post("/v1/client/plan/extra", { usd: 20 })).json()).toEqual({ ok: true });
    expect((await gateway().bots()).filter((c) => c[0] === "setExtraHours")).toEqual([["setExtraHours", 20]]);
  });
});

describe("model sign-ins", () => {
  const post = (path: string, body: unknown) => call(path, { method: "POST", session: "cs_phone", body: JSON.stringify(body) });

  it("lists, adds, picks, and removes the account's sign-ins through the gateway, for a signed-in device only", async () => {
    expect((await call("/v1/client/models")).status).toBe(401);
    expect(await (await call("/v1/client/models", { session: "cs_phone" })).json()).toEqual({
      logins: [{ id: "ml_1", provider: "anthropic", kind: "subscription", label: "Claude subscription", state: "ok", createdAt: 1 }],
      defaults: { anthropic: "ml_1" },
      bots: {},
    });
    const added = await post("/v1/client/models/keys", { provider: "openai", value: "sk-proj-abcd1234" });
    expect(await added.json()).toEqual({ id: "ml_2", provider: "openai", kind: "api-key", label: "API key …1234", state: "ok", createdAt: 1 });
    const refused = await post("/v1/client/models/keys", { provider: "openai", value: "nope" });
    expect([refused.status, await refused.json()]).toEqual([400, { error: "That is not a key." }]);
    expect((await post("/v1/client/models/keys", { provider: "gemini", value: "sk-x" })).status).toBe(404);
    expect((await call("/v1/client/models/keys", { method: "POST", session: "cs_phone", origin: "https://evil.example.net", body: "{}" })).status).toBe(403);
    expect(await (await post("/v1/client/models/signin", { provider: "openai" })).json()).toEqual({ pending: { code: "ABCD-1234", url: "https://auth.openai.com/codex/device", poll: "p1", interval: 5 } });
    expect(await (await post("/v1/client/models/signin", { provider: "openai", finish: "p1" })).json()).toEqual({ waiting: true });
    expect(await (await post("/v1/client/models/use", { provider: "anthropic", bot: "brew-site", login: "ml_1" })).json()).toEqual({ ok: true });
    expect(await (await post("/v1/client/models/use", { provider: "anthropic", bot: "", login: "" })).json()).toEqual({ ok: true });
    expect((await call("/v1/client/models/ml_1", { method: "DELETE", session: "cs_phone" })).status).toBe(200);
    expect((await call("/v1/client/models/ml_9", { method: "DELETE", session: "cs_phone" })).status).toBe(400);
    expect((await gateway().bots()).filter((c) => String(c[0]).includes("odel"))).toEqual([
      ["addModelKey", "openai", "sk-proj-abcd1234"],
      ["addModelKey", "openai", "nope"],
      ["addModelSignIn", "openai", { start: true }],
      ["addModelSignIn", "openai", { finish: "p1" }],
      ["useModelLogin", "brew-site", "anthropic", "ml_1"],
      ["useModelLogin", null, "anthropic", null],
      ["removeModelLogin", "ml_1"],
      ["removeModelLogin", "ml_9"],
    ]);
  });
});

describe("the library", () => {
  const B = "b".repeat(40);
  const C = "c".repeat(40);
  const change = { base: B, writes: [{ path: "global/AGENTS.md", text: "# rules v2\n" }], deletes: [] };
  const save = (challengeId = "ch_save", body: Record<string, unknown> = {}) =>
    call("/v1/client/library/save", { method: "POST", session: "cs_phone", body: JSON.stringify({ challengeId, response: { ok: true }, change, ...body }) });

  it("lists, reads, and saves through the gateway for a signed-in device only, from the client's page", async () => {
    expect((await call("/v1/client/library")).status).toBe(401);
    const listed = await call("/v1/client/library", { session: "cs_phone" });
    expect(await listed.json()).toEqual({ commit: B, repo: "cychien/bot", files: [{ path: "global/AGENTS.md", sha: "a".repeat(40), size: 8 }], sync: { commit: null, bots: [] } });
    const file = await call(`/v1/client/library/file?path=global/AGENTS.md&sha=${"a".repeat(40)}`, { session: "cs_phone" });
    expect(await file.json()).toEqual({ path: "global/AGENTS.md", sha: "a".repeat(40), text: "# rules\n" });
    expect((await call("/v1/client/library/save", { method: "POST", session: "cs_phone", origin: "https://evil.example.net", body: "{}" })).status).toBe(403);
    expect(await (await call("/v1/client/library/save/options", { method: "POST", session: "cs_phone", body: JSON.stringify({ change }) })).json()).toMatchObject({ challengeId: "ch_save" });
    const refused = await save("ch_save", { response: { ok: false } });
    expect(refused.status).toBe(400);
    const stale = await save("ch_save", { change: { ...change, base: "d".repeat(40) } });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "global/AGENTS.md changed since you opened it. Reload it, then make your edit again.", conflict: true });
  });

  it("a save reaches every linked box at once and a sleeping one at its hello, and each bot shows synced once its box says so", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device();
    const saved = await save();
    expect(await saved.json()).toEqual({ commit: C, sync: { commit: C, bots: [{ bot: "brew-site", name: "brew-site", state: "pending", detail: null }] } });
    await vi.waitFor(() => expect(box.received.filter((f) => f.t === "library")).toEqual([{ t: "library", commit: C }]));
    await box.send({ t: "library", commit: C, ok: false, detail: "skit: git fetch failed" });
    const syncs = () => phone.frames.filter((f) => f.t === "library").map((f) => (f as { sync: { bots: unknown[] } }).sync.bots);
    await vi.waitFor(() => expect(syncs().at(-1)).toEqual([{ bot: "brew-site", name: "brew-site", state: "failed", detail: "skit: git fetch failed" }]));
    await box.send({ t: "library", commit: "e".repeat(40), ok: true, detail: null });
    await box.send({ t: "library", commit: C, ok: true, detail: null });
    await vi.waitFor(() => expect(syncs().at(-1)).toEqual([{ bot: "brew-site", name: "brew-site", state: "synced", detail: null }]));
    expect(syncs()).toHaveLength(3);

    const seo = await Box.connect("bot-seo", { project: "seo", sprite: "seo", url: "https://http--seo--default--bot-979.sprites.app" });
    await vi.waitFor(() => expect(seo.received.filter((f) => f.t === "library")).toEqual([{ t: "library", commit: C }]));
    expect(await (await call("/v1/client/library", { session: "cs_phone" })).json()).toMatchObject({
      sync: { commit: C, bots: [{ bot: "brew-site", state: "synced" }, { bot: "seo", state: "pending" }] },
    });
  });
});

describe("models", () => {
  const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
  const MODELS = [
    { value: "default", name: "Default (recommended)", description: "Sonnet 5.5 · Efficient for routine tasks", efforts: EFFORTS },
    { value: "opus", name: "Opus", description: "Opus 5.5 · Best for everyday, complex tasks", efforts: EFFORTS },
    { value: "haiku", name: "Haiku", description: "Haiku 4.5 · Fastest for quick answers", efforts: [] },
  ];
  const lastOf = (d: Device, kind: "tab" | "bot", id: string) =>
    d.frames.filter((f) => f.t === "event" && f.kind === kind && f[kind].id === id).map((f) => f[kind] as Record<string, unknown>).at(-1);
  async function run(box: Box, n: number) {
    await vi.waitFor(() => expect(box.turns()).toHaveLength(n));
    const t = box.turns()[n - 1]!;
    await box.durable({ t: "accepted", turn: t.turn });
    await box.durable({ t: "started", turn: t.turn, session: t.session.id, at: now() });
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });
    return t;
  }

  it("a model picked in a tab runs its next turn and becomes the bot's default for new tabs; a tab keeps its own", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device();
    await box.send({ t: "models", models: MODELS });
    await box.send({ t: "models", models: MODELS });
    await vi.waitFor(() => expect(phone.events().filter((e) => e.kind === "models")).toMatchObject([{ kind: "models", bot: "brew-site", models: MODELS }]));
    await phone.send({ t: "send", bot: "brew-site", tab: null, clientId: "m1", text: "hi" });
    expect((await run(box, 1)).choice).toEqual({ model: null, effort: null });

    await phone.send({ t: "model", bot: "brew-site", tab: null, model: "opus", effort: "high" });
    await vi.waitFor(() => expect(lastOf(phone, "tab", "main:brew-site")).toMatchObject({ model: "opus", effort: "high" }));
    expect(lastOf(phone, "bot", "brew-site")).toMatchObject({ model: "opus", efforts: { opus: "high" } });
    await phone.send({ t: "send", bot: "brew-site", tab: null, clientId: "m2", text: "again" });
    const second = await run(box, 2);
    expect(second.choice).toEqual({ model: "opus", effort: "high" });

    await phone.send({ t: "tab", op: "open", bot: "brew-site", tab: "tab-a" });
    await vi.waitFor(() => expect(lastOf(phone, "tab", "tab-a")).toMatchObject({ model: "opus", effort: "high" }));
    await phone.send({ t: "model", bot: "brew-site", tab: "tab-a", model: "haiku", effort: null });
    await vi.waitFor(() => expect(lastOf(phone, "tab", "tab-a")).toMatchObject({ model: "haiku", effort: null }));
    await phone.send({ t: "send", bot: "brew-site", tab: "tab-a", clientId: "m3", text: "quick one" });
    expect((await run(box, 3)).choice).toEqual({ model: "haiku", effort: null });
    expect(lastOf(phone, "tab", "main:brew-site")).toMatchObject({ model: "opus", effort: "high" });
    await phone.send({ t: "send", bot: "brew-site", tab: null, clientId: "m4", text: "main again" });
    const fourth = await run(box, 4);
    expect([fourth.session.id, fourth.choice]).toEqual([second.session.id, { model: "opus", effort: "high" }]);

    await phone.send({ t: "model", bot: "brew-site", tab: "tab-a", model: "gpt-5", effort: null });
    await phone.send({ t: "model", bot: "brew-site", tab: "tab-a", model: "haiku", effort: "max" });
    await phone.send({ t: "tab", op: "open", bot: "brew-site", tab: "tab-b" });
    await phone.send({ t: "send", bot: "brew-site", tab: "tab-b", clientId: "m5", text: "a new session" });
    const fifth = await run(box, 5);
    expect(fifth.session.fresh).toBe(true);
    expect(fifth.choice).toEqual({ model: "haiku", effort: null });

    const later = await signedInDevice("Mac Chrome");
    expect(later.frames[0]!.models).toEqual({ "brew-site": MODELS });
    expect(later.frames[0]!.bots[0]).toMatchObject({ model: "haiku", efforts: { opus: "high" } });
    expect(later.frames[0]!.tabs.map((t: { id: string; model: string | null; effort: string | null }) => [t.id, t.model, t.effort])).toEqual([
      ["main:brew-site", "opus", "high"],
      ["tab-a", "haiku", null],
      ["tab-b", "haiku", null],
    ]);
  });
});

describe("bots of their own", () => {
  const GARDEN = { project: "garden", sprite: "bot-garden", url: "https://http--bot-garden--default--bot-979.sprites.app" };
  const views = (frames: Record<string, any>[]) => frames.filter((f) => f.t === "event" && f.kind === "bot").map((f) => [f.bot.id, f.bot.state, f.bot.online]);
  const notes = async (bot: string) => (await rows(`SELECT text FROM chat_messages WHERE bot = '${bot}' AND role = 'note' ORDER BY id`)).map((r) => r.text);

  it("makes a bot: listed as making at once, its Sprite asked of the gateway, and ready when its box says hello", async () => {
    const phone = await device();
    await phone.send({ t: "make", clientId: "k1", name: "Garden Site!", job: "Keep the garden site fresh." });
    await vi.waitFor(() => expect(phone.frames.some((f) => f.t === "made")).toBe(true));
    expect(phone.frames.find((f) => f.t === "made")).toEqual({ t: "made", clientId: "k1", bot: { id: "garden-site", name: "Garden Site!", online: false, state: "making", paused: false, job: "Keep the garden site fresh.", model: null, efforts: {}, harness: "claude", harnesses: ["claude"], provider: "sprites", avatar: null, avatarSeed: "k1" } });
    const order = phone.frames.map((f) => (f.t === "event" ? f.kind : f.t));
    expect(order.indexOf("tab")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("tab"), "the bot opens straight into its session").toBeLessThan(order.indexOf("made"));
    expect(await gateway().bots()).toEqual([["make", "garden-site"]]);
    await phone.send({ t: "make", clientId: "k1", name: "Garden Site!", job: "Keep the garden site fresh." });
    expect(await gateway().bots()).toHaveLength(1);

    await phone.send({ t: "make", clientId: "k2", name: "garden", job: "Water the garden." });
    const box = await Box.connect("bot-garden-token", { ...GARDEN, caps: ["config"] });
    await vi.waitFor(() => expect(views(phone.frames).at(-1)).toEqual(["garden", "ready", true]));
    expect(box.received[0]).toMatchObject({ t: "welcome" });
    expect(await notes("garden")).toEqual(["garden is ready."]);
    // The job reaches the machine in its bundle alone, so a bot with no setting changed yet is still told to pull one.
    expect(box.received.filter((f) => f.t === "sync")).toEqual([{ t: "sync", rev: 1 }]);
    const bundle = await (await call("/v1/box/config", { headers: { authorization: "Bearer bot-garden-token" }, origin: null })).json();
    expect(bundle).toMatchObject({ rev: 1, profile: { name: "garden", job: "Water the garden." }, instructions: "Water the garden." });
  });

  it("makes a bot on the agent the owner picked, and refuses one it does not know", async () => {
    const phone = await device();
    await (env.GATEWAY as unknown as { useModelLogins(logins: unknown[]): Promise<void> }).useModelLogins([{ id: "ml_3", provider: "openai", kind: "subscription", label: "ChatGPT", state: "ok", createdAt: 1 }]);
    await phone.send({ t: "make", clientId: "k1", name: "garden", job: "", harness: "codex" });
    await vi.waitFor(() => expect(phone.frames.some((f) => f.t === "made")).toBe(true));
    expect(phone.frames.find((f) => f.t === "made")!.bot).toMatchObject({ id: "garden", harness: "codex" });
    expect(await rows("SELECT harness FROM projects WHERE name = 'garden'")).toEqual([{ harness: "codex" }]);

    await phone.send({ t: "make", clientId: "k2", name: "orchard", job: "", harness: "gemini" });
    await tick(1_000);
    expect(phone.frames.filter((f) => f.t === "made").map((f) => f.bot.id)).toEqual(["garden"]);
  });

  it("refuses a bot on an agent the account has not connected, or whose sign-in expired, so no bot is an empty shell", async () => {
    const phone = await device();
    const logins = (env.GATEWAY as unknown as { useModelLogins(logins: unknown[]): Promise<void> }).useModelLogins;
    await logins([]);
    await phone.send({ t: "make", clientId: "k1", name: "garden", job: "" });
    await vi.waitFor(() => expect(phone.frames.at(-1)).toEqual({ t: "refused", clientId: "k1", reason: "Connect Claude Code first, so the bot has something to think with." }));
    await logins([{ id: "ml_1", provider: "anthropic", kind: "subscription", label: "Claude", state: "expired", createdAt: 1 }]);
    await phone.send({ t: "make", clientId: "k2", name: "garden", job: "" });
    await vi.waitFor(() => expect(phone.frames.at(-1)).toEqual({ t: "refused", clientId: "k2", reason: "Reconnect Claude Code first, so the bot has something to think with." }));
    expect(await rows("SELECT COUNT(*) AS n FROM projects WHERE name = 'garden'")).toEqual([{ n: 0 }]);
    expect(await gateway().bots()).toEqual([]);
  });

  it("keeps distinct avatar seeds for bots created with the same name at the same time, even after renaming", async () => {
    const phone = await device();
    for (const clientId of ["k1", "k2"]) {
      await phone.send({ t: "make", clientId, name: "Fern", job: "" });
      await vi.waitFor(() => expect(phone.frames).toContainEqual(expect.objectContaining({ t: "made", clientId })));
    }
    await phone.send({ t: "rename", bot: "fern", name: "Ivy" });
    await vi.waitFor(() => expect(phone.events().find((f) => f.kind === "bot" && f.bot.name === "Ivy")?.bot.avatarSeed).toBe("k1"));
    const laptop = await signedInDevice("Mac Chrome");
    expect(laptop.frames[0]!.bots).toMatchObject([
      { name: "Ivy", avatarSeed: "k1", avatar: null },
      { name: "Fern", avatarSeed: "k2", avatar: null },
    ]);
  });

  it("keeps a look the owner drew for a bot, and still knows the bot by its first seed", async () => {
    const phone = await device();
    await phone.send({ t: "make", clientId: "k1", name: "Ivy", job: "" });
    await vi.waitFor(() => expect(phone.frames.find((f) => f.t === "made")?.bot).not.toHaveProperty("look"));
    for (const seed of ["", "x".repeat(65), null]) await phone.send({ t: "look", bot: "ivy", seed });
    await phone.send({ t: "look", bot: "ivy", seed: "gem-1" });
    await vi.waitFor(() => expect(phone.events().findLast((f) => f.kind === "bot")?.bot).toMatchObject({ avatarSeed: "k1", look: "gem-1" }));
    expect(await rows("SELECT look FROM projects WHERE name = 'ivy'")).toEqual([{ look: "gem-1" }]);
    const laptop = await device();
    expect(laptop.frames[0]!.bots.find((bot: { id: string }) => bot.id === "ivy")).toMatchObject({ avatarSeed: "k1", look: "gem-1" });
  });

  it("makes a bot with its picture, serves it to the account under its hash, and replaces and removes it", async () => {
    const webp = (fill: number) => {
      const bytes = new Uint8Array(64).fill(fill);
      bytes.set([..."RIFF"].map((c) => c.charCodeAt(0)), 0);
      bytes.set([..."WEBP"].map((c) => c.charCodeAt(0)), 8);
      return { bytes, url: `data:image/webp;base64,${btoa(String.fromCharCode(...bytes))}` };
    };
    const first = webp(1);
    const phone = await device();
    await phone.send({ t: "make", clientId: "k1", name: "garden", job: "", avatar: "data:image/webp;base64,PHN2Zz48L3N2Zz4=" });
    await phone.send({ t: "make", clientId: "k2", name: "garden", job: "", avatar: first.url });
    await vi.waitFor(() => expect(phone.frames.some((f) => f.t === "made")).toBe(true));
    const made = phone.frames.find((f) => f.t === "made")!;
    expect(made.clientId).toBe("k2");
    expect(made.bot.avatar).toMatch(/^\/v1\/client\/bots\/garden\/avatar\/[0-9a-f]{24}$/);
    const served = await call(made.bot.avatar, { session: "cs_phone" });
    expect([served.status, served.headers.get("content-type"), served.headers.get("cache-control")]).toEqual([200, "image/webp", "private, max-age=31536000, immutable"]);
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(first.bytes);
    expect((await call(made.bot.avatar)).status).toBe(401);

    await phone.send({ t: "avatar", bot: "garden", image: webp(2).url });
    const avatars = () => phone.frames.filter((f) => f.t === "event" && f.kind === "bot" && f.bot.id === "garden").map((f) => f.bot.avatar);
    await vi.waitFor(() => expect(avatars().at(-1)).not.toBe(made.bot.avatar));
    expect((await call(made.bot.avatar, { session: "cs_phone" })).status).toBe(404);
    expect((await call(avatars().at(-1), { session: "cs_phone" })).status).toBe(200);

    await phone.send({ t: "avatar", bot: "garden", image: null });
    await vi.waitFor(() => expect(avatars().at(-1)).toBeNull());
    expect(phone.events().findLast((f) => f.kind === "bot")?.bot.avatarSeed).toBe("k2");
    expect(await rows("SELECT COUNT(*) AS n FROM avatars")).toEqual([{ n: 0 }]);
  });

  it("holds a message to a bot being made until its box says hello and holds its settings, ringing no doorbell", async () => {
    const phone = await device();
    await phone.send({ t: "make", clientId: "k1", name: "garden", job: "" });
    await phone.send({ t: "send", bot: "garden", clientId: "m1", text: "hello garden" });
    for (let i = 0; i < 5; i++) await tick(15_000);
    expect(world.rings).toEqual([]);
    expect(await notes("garden")).toEqual([]);
    const box = await Box.connect("bot-garden-token", { ...GARDEN, caps: ["config"] });
    expect(box.turns()).toEqual([]);
    await box.send({ t: "synced", rev: 1, ok: true, detail: null });
    await vi.waitFor(() => expect(box.turns().map((t) => t.text)).toEqual(["hello garden"]));
    expect("attachments" in box.turns()[0]!).toBe(false);
  });

  it("says why a make failed, and a retry makes it", async () => {
    await gateway().refuseBots(["make:garden"]);
    const phone = await device();
    await phone.send({ t: "make", clientId: "k1", name: "garden", job: "" });
    await vi.waitFor(() => expect(views(phone.frames).at(-1)).toEqual(["garden", "failed", false]));
    expect(await notes("garden")).toEqual(["Could not set up garden: forking the template: quota_exceeded"]);
    await gateway().refuseBots([]);
    await phone.send({ t: "focus", bot: "garden" });
    expect((await inbox()).items).toMatchObject([{ kind: "blocked", bot: "garden" }]);
    await phone.send({ t: "retry", bot: "garden" });
    await vi.waitFor(() => expect(views(phone.frames).at(-1)).toEqual(["garden", "making", false]));
    expect((await inbox()).items).toEqual([]);
    expect(await gateway().bots()).toEqual([["make", "garden"], ["make", "garden"]]);
  });

  it("deletes a bot: its Sprite through the gateway, its link, chat, and history, and every device hears it is gone", async () => {
    const phone = await device();
    await phone.send({ t: "make", clientId: "k1", name: "garden", job: "" });
    const box = await Box.connect("bot-garden-token", GARDEN);
    await phone.send({ t: "send", bot: "garden", clientId: "m1", text: "hi" });
    await runInDurableObject(desk(env), (_, state) => {
      state.storage.sql.exec("INSERT INTO automations (id, bot, enabled, trigger_on, body) VALUES ('morning', 'garden', 1, 'schedule', '{}')");
      state.storage.sql.exec("INSERT INTO connections (bot, id, provider, label, at) VALUES ('garden', 'slack', 'slack', 'Garden Co', 0)");
    });
    await phone.send({ t: "delete", bot: "garden" });
    await vi.waitFor(() => expect(phone.events().at(-1)).toMatchObject({ kind: "gone", id: "garden" }));
    expect(await gateway().bots()).toEqual([["make", "garden"], ["delete", "bot-garden"]]);
    await vi.waitFor(() => expect(box.closed).toMatchObject({ code: 1000 }));
    for (const table of ["projects", "sessions", "turns", "chat_messages", "automations", "connections"]) expect(await rows(`SELECT * FROM ${table}`), table).toEqual([]);
    expect((await rows("SELECT body FROM events")).map((r) => JSON.parse(String(r.body)).kind)).toEqual(["gone"]);
    const fresh = await device("cs_phone", null);
    expect(fresh.frames[0]).toMatchObject({ t: "snapshot", bots: [], messages: [] });
  });

  it("allocates one id when a creation request is replayed while checking past ids", async () => {
    const phone = await device();
    const laptop = await device();
    const pool = env.GATEWAY as unknown as { usePool(options: unknown): Promise<void> };
    await pool.usePool({ lateHistory: true });
    const make = { t: "make", clientId: "retry", name: "Garden", job: "" };
    const pending = Promise.all([phone.send(make), laptop.send(make)]);
    try {
      await vi.waitFor(async () => expect((await gateway().poolSeen()).filter((c) => c.op === "history")).toHaveLength(2));
    } finally {
      await pool.usePool({});
      await pending;
    }
    expect(await gateway().bots()).toEqual([["make", "garden"]]);
    for (const client of [phone, laptop]) expect(client.frames.find((f) => f.t === "made")?.bot.id).toBe("garden");
  });

  it("never gives a new bot a deleted bot's id, even after the deletion event expires", async () => {
    const phone = await device();
    await phone.send({ t: "make", clientId: "first", name: "Garden", job: "" });
    await phone.send({ t: "delete", bot: "garden" });
    await vi.waitFor(() => expect(phone.events().at(-1)).toMatchObject({ kind: "gone", id: "garden" }));
    await rows("DELETE FROM events");
    await phone.send({ t: "make", clientId: "second", name: "Garden 負責人", job: "" });
    expect(phone.frames.filter((f) => f.t === "made").map((f) => f.bot.id)).toEqual(["garden", "garden-2"]);
    expect(await rows("SELECT name, sprite FROM projects")).toEqual([{ name: "garden-2", sprite: "bot-garden-2" }]);
  });

  it("keeps a bot whose delete failed", async () => {
    const phone = await device();
    await phone.send({ t: "make", clientId: "k1", name: "garden", job: "" });
    await gateway().refuseBots(["delete:bot-garden"]);
    await phone.send({ t: "delete", bot: "garden" });
    await vi.waitFor(() => expect(views(phone.frames).map((v) => v[1])).toContain("deleting"));
    await vi.waitFor(() => expect(views(phone.frames).at(-1)).toEqual(["garden", "making", false]));
    expect(await notes("garden")).toEqual(["Could not delete garden: deleting the Sprite: Sprites answered 500"]);
    expect((await rows("SELECT name FROM projects ORDER BY name")).map((r) => r.name)).toEqual(["garden"]);
  });

  it("deletes a bot registered outside the client too, by its own Sprite", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device();
    await phone.send({ t: "delete", bot: "brew-site" });
    await vi.waitFor(() => expect(phone.events().at(-1)).toMatchObject({ kind: "gone", id: "brew-site" }));
    expect(await gateway().bots()).toEqual([["delete", "brew-site"]]);
    await vi.waitFor(() => expect(box.closed).toMatchObject({ code: 1000 }));
    expect(await rows("SELECT name FROM projects")).toEqual([]);
  });
});

describe("attachments", () => {
  const upload = (bot: string, name: string, body: BodyInit, type = "image/png", session = "cs_phone") =>
    call(`/v1/client/uploads?bot=${bot}&name=${encodeURIComponent(name)}`, { method: "PUT", session, body, headers: { "content-type": type } });
  const box = (key: string, token = "bot-brew") =>
    exports.default.fetch(new Request(`${APP}/v1/box/attachments/${encodeURIComponent(key)}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }));

  it("stores an upload under the bot's own folder and answers its ref", async () => {
    await Box.connect();
    const res = await upload("brew-site", "menu photo.png", new Uint8Array([1, 2, 3, 4]));
    expect(res.status).toBe(200);
    const ref = await res.json<{ key: string; name: string; mime: string; size: number }>();
    expect(ref).toMatchObject({ name: "menu photo.png", mime: "image/png", size: 4 });
    expect(ref.key).toMatch(/^att\/brew-site\/[0-9a-f-]{36}\/menu photo\.png$/);
    const stored = await env.FILES!.get(ref.key);
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(stored!.httpMetadata?.contentType).toBe("image/png");
  });

  it("refuses a single PUT over 25 MB, to a bot that does not exist, without a session, or from another page", async () => {
    await Box.connect();
    expect((await upload("brew-site", "big.mov", new Uint8Array(25 * 1024 * 1024 + 1), "video/quicktime")).status).toBe(413);
    const edge = await upload("brew-site", "edge.mov", new Uint8Array(25 * 1024 * 1024), "video/quicktime");
    expect(await edge.json()).toMatchObject({ name: "edge.mov", size: 25 * 1024 * 1024 });
    await env.FILES!.delete((await env.FILES!.list()).objects.map((o) => o.key));
    expect(await (await upload("nobody", "a.png", new Uint8Array([1]))).json()).toEqual({ error: "There is no bot named nobody." });
    expect((await upload("brew-site", "a.png", new Uint8Array([1]), "image/png", "")).status).toBe(401);
    expect((await call("/v1/client/uploads?bot=brew-site&name=a.png", { method: "PUT", session: "cs_phone", origin: "https://evil.example", body: new Uint8Array([1]) })).status).toBe(403);
    expect((await env.FILES!.list()).objects).toEqual([]);
  });

  it("sends the attachments with the message to every device and in the turn the box runs", async () => {
    const brew = await Box.connect();
    const phone = await device();
    const laptop = await signedInDevice("MacBook Chrome");
    const ref = await (await upload("brew-site", "shot.png", new Uint8Array([7, 7]))).json<Record<string, unknown>>();
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "", attachments: [ref] });
    await vi.waitFor(() => expect(brew.turns()).toHaveLength(1));
    expect(brew.turns()[0]).toMatchObject({ text: "", attachments: [ref] });
    await vi.waitFor(() => expect(laptop.frames).toContainEqual(expect.objectContaining({ t: "event", kind: "message", message: expect.objectContaining({ role: "owner", clientId: "m1", attachments: [ref] }) })));
    const history = await (await call("/v1/client/bots/brew-site/messages", { session: "cs_phone" })).json<{ messages: { attachments: unknown[] }[] }>();
    expect(history.messages.at(-1)!.attachments).toEqual([ref]);
  });

  it("takes a pasted log whole, and says so when a message is too long instead of leaving it sending", async () => {
    const brew = await Box.connect();
    const phone = await device();
    const log = "2026-12-22 21:04:11 build failed: 磁碟空間不足\n".repeat(2000);
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: log });
    expect(brew.turns().map((t) => t.text)).toEqual([log]);
    await phone.send({ t: "send", bot: "brew-site", clientId: "m2", text: "x".repeat(200_001) });
    await vi.waitFor(() => expect(phone.frames.at(-1)).toEqual({ t: "refused", clientId: "m2", reason: "This message is too long. Send it as a file." }));
    await phone.send({ t: "send", bot: "brew-site", clientId: "m3", text: 7 });
    await vi.waitFor(() => expect(phone.frames.at(-1)).toEqual({ t: "refused", clientId: "m3", reason: "Bucky could not read this. Reload the page and try again." }));
    expect(await rows("SELECT client_id FROM chat_messages WHERE role = 'owner'")).toEqual([{ client_id: "m1" }]);
  });

  it("refuses a message that carries another bot's attachment", async () => {
    await Box.connect();
    const phone = await device();
    const key = "att/seo/0b7d2c1e-6a49-4c8e-9a51-3f0e8d6b2a10/x.png";
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "look", attachments: [{ key, name: "x.png", mime: "image/png", size: 1 }] });
    await vi.waitFor(() => expect(phone.frames.at(-1)).toEqual({ t: "refused", clientId: "m1", reason: "An attachment belongs to another bot." }));
    expect(await rows("SELECT * FROM chat_messages")).toEqual([]);
  });

  it("serves the owner's devices an image inline and any other file as a sandboxed download, only when signed in", async () => {
    await Box.connect();
    const image = await (await upload("brew-site", "shot.png", new Uint8Array([1, 2]))).json<{ key: string }>();
    const page = await (await upload("brew-site", "evil page.html", "<script>alert(1)</script>", "text/html")).json<{ key: string }>();
    const get = (key: string, session = "cs_phone") => call(`/v1/client/attachments/${encodeURIComponent(key)}`, { session });
    const shown = await get(image.key);
    expect([shown.status, shown.headers.get("content-type"), shown.headers.get("content-disposition")]).toEqual([200, "image/png", "inline; filename*=UTF-8''shot.png"]);
    const saved = await get(page.key);
    expect([saved.headers.get("content-type"), saved.headers.get("content-disposition"), saved.headers.get("content-security-policy")]).toEqual([
      "application/octet-stream",
      "attachment; filename*=UTF-8''evil%20page.html",
      "sandbox; default-src 'none'",
    ]);
    expect((await get(image.key, "")).status).toBe(401);
    expect((await get("att/brew-site/00000000-0000-4000-8000-000000000000/x.png")).status).toBe(404);
  });

  it("streams old media attachments for playback and seeks without changing the download", async () => {
    await Box.connect();
    const { key } = await (await upload("brew-site", "clip.MP4", "0123456789", "application/octet-stream")).json<{ key: string }>();
    const path = `/v1/client/attachments/${encodeURIComponent(key)}`;
    const session = "cs_phone";
    const read = (range: string) => call(path + "?preview", { session, headers: { range } });
    expect((await call(path, { session })).headers.get("content-disposition")).toMatch(/^attachment/);
    expect((await call(path + "?preview", { headers: { range: "bytes=0-1" } })).status).toBe(401);
    const whole = await call(path + "?preview", { session });
    expect([whole.status, whole.headers.get("content-type"), whole.headers.get("accept-ranges")]).toEqual([200, "video/mp4", "bytes"]);
    for (const [range, content, bytes] of [["0-1", "01", "0-1"], ["6-", "6789", "6-9"], ["8-90", "89", "8-9"], ["-3", "789", "7-9"]] as const) {
      const response = await read("bytes=" + range);
      expect(response.status).toBe(206);
      expect(response.headers.get("content-range")).toBe(`bytes ${bytes}/10`);
      expect(response.headers.get("content-length")).toBe(String(content.length));
      expect(new TextDecoder().decode(await response.arrayBuffer())).toBe(content);
    }
    const out = await read("bytes=10-");
    expect([out.status, out.headers.get("content-range")]).toEqual([416, "bytes */10"]);
    expect((await read("bytes=5-4")).status).toBe(416);
    expect((await read("bytes=0-1,2-3")).status).toBe(200);
  });

  it("never serves active content as an app page, even for a preview request", async () => {
    await Box.connect();
    for (const [name, type] of [["page.html", "text/html"], ["vector.svg", "image/svg+xml"], ["fake.data", "video/anything"]] as const) {
      const { key } = await (await upload("brew-site", name, "<script>bad()</script>", type)).json<{ key: string }>();
      const response = await call(`/v1/client/attachments/${encodeURIComponent(key)}?preview`, { session: "cs_phone" });
      expect(response.headers.get("content-type")).toBe("application/octet-stream");
      expect(response.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  it("serves a box only its own bot's attachments, under its bot token", async () => {
    await Box.connect();
    const ref = await (await upload("brew-site", "notes.txt", "milk", "text/plain")).json<{ key: string }>();
    const own = await box(ref.key);
    expect([own.status, own.headers.get("content-type"), await own.text()]).toEqual([200, "text/plain", "milk"]);
    expect((await box(ref.key, "bot-seo")).status).toBe(403);
    expect((await box(ref.key, "")).status).toBe(401);
    expect((await box("att/brew-site/00000000-0000-4000-8000-000000000000/gone.txt")).status).toBe(404);
  });

  it("delivers the active bot's generated file in the reply and retains it in history", async () => {
    const brew = await Box.connect();
    const phone = await device();
    const path = "/v1/box/artifacts?turn=c:m1&id=0b7d2c1e-6a49-4c8e-9a51-3f0e8d6b2a10&name=report.html";
    const bytes = "<p>Receipt</p>";
    const put = (token: string, route = path) => call(route, {
      method: "PUT", body: bytes, headers: { authorization: `Bearer ${token}` },
    });
    expect((await put("bot-brew")).status).toBe(409);
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "Give me the receipt." });
    await brew.durable({ t: "accepted", turn: "c:m1" });
    expect((await put("bot-seo")).status).toBeGreaterThanOrEqual(400);
    expect((await env.FILES!.list()).objects).toHaveLength(0);
    const uploaded = await put("bot-brew");
    expect(uploaded.status).toBe(200);
    const ref = await uploaded.json<{ key: string }>();
    expect(await (await put("bot-brew")).json()).toEqual(ref);
    await brew.durable({ t: "finished", turn: "c:m1", outcome: { kind: "done" }, reply: "", usage: null, at: now() });
    await vi.waitFor(() => expect(phone.frames).toContainEqual(expect.objectContaining({
      kind: "message", message: expect.objectContaining({ role: "bot", text: "", attachments: [ref] }),
    })));
    const history = await (await call("/v1/client/bots/brew-site/messages", { session: "cs_phone" })).json<{ messages: { attachments: unknown[] }[] }>();
    expect(history.messages.at(-1)!.attachments).toEqual([ref]);
    const download = `/v1/client/attachments/${encodeURIComponent(ref.key)}`;
    expect((await call(download)).status).toBe(401);
    const saved = await call(download, { session: "cs_phone" });
    expect(saved.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''report.html");
    expect(new TextDecoder().decode(await saved.arrayBuffer())).toBe(bytes);
    expect(await (await put("bot-brew")).json()).toEqual(ref);
    expect((await put("bot-brew", path.replace("report.html", "late.html"))).status).toBe(409);
    expect((await env.FILES!.list()).objects).toHaveLength(1);
  });
});

describe("a look at a bot's screen", () => {
  const open = (init: Parameters<typeof call>[1] = {}) => call("/v1/client/bots/brew-site/screen", { method: "POST", session: "cs_phone", ...init });
  const asks = (box: Box) => box.received.flatMap((f) => (f.t === "screen" ? [f] : []));
  const dial = (path: string, headers: Record<string, string>, init: Parameters<typeof call>[1] = {}) => call(path, { ...init, headers: { upgrade: "websocket", ...headers } });

  it("pairs the owner's device with the bot's machine, and nobody else", async () => {
    const box = await Box.connect("bot-brew", { caps: ["screen"] });
    const phone = await device("cs_phone");
    await phone.send({ t: "hello", since: null, timezone: "Asia/Taipei", language: "zh-TW" });
    const opened = await open();
    expect(opened.status).toBe(200);
    const { ticket } = await opened.json<{ ticket: string }>();
    expect(asks(box)).toEqual([{ t: "screen", ticket, timezone: "Asia/Taipei", language: "zh-TW" }]);

    const [client, machine] = [`/v1/client/screen/${ticket}`, `/v1/box/screen/${ticket}`];
    expect((await dial(client, {})).status).toBe(401);
    expect((await dial(client, {}, { session: "cs_phone", origin: "https://evil.example" })).status).toBe(403);
    expect((await dial(machine, { authorization: "Bearer nobody" }, { origin: null })).status).toBe(401);
    expect((await dial(machine, { authorization: "Bearer bot-seo" }, { origin: null })).status).toBe(403);
    expect((await dial(`/v1/client/terminal/${ticket}`, {}, { session: "cs_phone" })).status).toBe(404);

    const got: unknown[] = [];
    const theirs = await dial(machine, { authorization: "Bearer bot-brew" }, { origin: null });
    theirs.webSocket!.accept();
    theirs.webSocket!.addEventListener("message", (e) => void got.push(e.data));
    const ours = await dial(client, {}, { session: "cs_phone" });
    expect([theirs.status, ours.status]).toEqual([101, 101]);
    ours.webSocket!.accept();
    await vi.waitFor(() => expect(got).toEqual([SCREEN_PAIRED]));
    ours.webSocket!.close(1000, "left");
  });

  it("wakes a sleeping machine for it", async () => {
    await (await Box.connect("bot-brew", { caps: ["screen"] })).leave(1000, "sleeping");
    const opened = open();
    await vi.waitFor(async () => expect(await wakes()).toHaveLength(1));
    const box = await Box.connect("bot-brew", { caps: ["screen"] });
    const { ticket } = await (await opened).json<{ ticket: string }>();
    expect(asks(box)).toEqual([expect.objectContaining({ ticket })]);
  });

  it("says why there is none", async () => {
    await Box.connect("bot-brew", { caps: [] });
    const old = await open();
    expect([old.status, await old.json()]).toEqual([409, { error: "This bot's computer cannot show its screen yet. It can once its software is updated." }]);
    const gone = await call("/v1/client/bots/nobody/screen", { method: "POST", session: "cs_phone" });
    expect([gone.status, await gone.json()]).toEqual([409, { error: "This bot is not here any more." }]);
  });

  it("is not opened by another site's page or without a sign-in", async () => {
    const box = await Box.connect("bot-brew", { caps: ["screen"] });
    expect((await open({ origin: "https://evil.example" })).status).toBe(403);
    expect((await open({ session: "" })).status).toBe(401);
    expect(asks(box)).toEqual([]);
  });

  it("is offered by the question that needs it", async () => {
    const box = await Box.connect("bot-brew", { caps: ["screen"] });
    const phone = await device("cs_phone");
    await phone.send({ t: "send", bot: "brew-site", clientId: "star", text: "Star the repository" });
    const { turn } = box.turns()[0]!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "ask", turn, question: "Sign in to GitHub.", options: ["Done"], multi: false, screen: true });
    const cards = phone.events().flatMap((f) => (f.kind === "message" && f.message.card ? [f.message.card] : []));
    expect(cards.at(-1)).toMatchObject({ card: "question", data: { question: "Sign in to GitHub.", options: ["Done"], multi: false, screen: true } });
  });

  it("is not where a question leads that waits in Chrome on the owner's computer", async () => {
    const box = await Box.connect("bot-brew", { caps: ["screen"] });
    const phone = await device("cs_phone");
    await phone.send({ t: "send", bot: "brew-site", clientId: "forum", text: "Any news for me on Dcard?" });
    const { turn } = box.turns()[0]!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "ask", turn, question: "Sign in to Dcard.", options: ["Done"], multi: false, chrome: true });
    const cards = phone.events().flatMap((f) => (f.kind === "message" && f.message.card ? [f.message.card] : []));
    expect(cards.at(-1)?.data).toEqual({ question: "Sign in to Dcard.", options: ["Done"], multi: false, chrome: true });
  });
});

describe("a link to a file of the workspace", () => {
  const open = (path: string, session = "cs_phone") => call(`/v1/client/bots/brew-site/file?path=${encodeURIComponent(path)}`, { session, redirect: "manual" });
  const asks = (box: Box) => box.received.flatMap((f) => (f.t === "file" ? [f] : []));
  const put = (ask: string, name: string, body: string, { token = "bot-brew", type = "text/plain" } = {}) =>
    call(`/v1/box/artifacts?ask=${ask}&id=0b7d2c1e-6a49-4c8e-9a51-3f0e8d6b2a10&name=${encodeURIComponent(name)}`, { method: "PUT", body, headers: { authorization: `Bearer ${token}`, "content-type": type } });

  it("resolves a workspace preview once so playback and download use the same snapshot", async () => {
    const box = await Box.connect("bot-brew", { caps: ["files"] });
    const path = "/v1/client/bots/brew-site/file?path=sound.mp3&ref";
    const session = "cs_phone";
    expect((await call(path)).status).toBe(401);
    const opened = call(path, { session });
    await vi.waitFor(() => expect(asks(box)).toHaveLength(1));
    const ref = await (await put(asks(box)[0]!.id, "sound.mp3", "data", { type: "application/octet-stream" })).json<{ key: string }>();
    const result = await opened;
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(await result.json()).toEqual(ref);
    const response = await call(`/v1/client/attachments/${encodeURIComponent(ref.key)}?preview`, { session });
    expect(response.headers.get("content-type")).toBe("audio/mpeg");
    expect(asks(box)).toHaveLength(1);
    const missing = call(path, { session });
    await vi.waitFor(() => expect(asks(box)).toHaveLength(2));
    await box.send({ t: "file", id: asks(box)[1]!.id, error: "File is gone." });
    expect(await (await missing).json()).toEqual({ error: "File is gone." });
  });

  it("opens the file as the bot's machine has it now, text to read and anything else to download", async () => {
    const box = await Box.connect("bot-brew", { caps: ["files"] });
    for (const [name, type, shown] of [["筆記.md", "text/plain", ["text/plain; charset=utf-8", "inline"]], ["sales.xlsx", "application/octet-stream", ["application/octet-stream", "attachment"]]] as const) {
      const opened = open(`notes/${name}`);
      await vi.waitFor(() => expect(asks(box).at(-1)).toMatchObject({ path: `notes/${name}` }));
      const { id } = asks(box).at(-1)!;
      expect((await put(id, name, "內容", { token: "bot-seo", type })).status).toBeGreaterThanOrEqual(400);
      expect((await put(id, name, "內容", { type })).status).toBe(200);
      const found = await opened;
      expect(found.status).toBe(302);
      const file = await call(found.headers.get("location")!, { session: "cs_phone" });
      expect([file.headers.get("content-type"), file.headers.get("content-disposition")!.split(";")[0]]).toEqual(shown);
      expect(new TextDecoder().decode(await file.arrayBuffer())).toBe("內容");
      expect((await put(id, name, "內容", { type })).status).toBe(409);
    }
  });

  it("wakes a sleeping machine for it", async () => {
    await (await Box.connect("bot-brew", { caps: ["files"] })).leave(1000, "sleeping");
    const opened = open("notes.md");
    await vi.waitFor(async () => expect(await wakes()).toHaveLength(1));
    const box = await Box.connect("bot-brew", { caps: ["files"] });
    expect((await put(asks(box)[0]!.id, "notes.md", "awake")).status).toBe(200);
    expect((await opened).status).toBe(302);
  });

  it("says why a file does not open, and no name or reason becomes markup", async () => {
    const box = await Box.connect("bot-brew", { caps: ["files"] });
    const opened = open("notes/<img src=x>.md");
    await vi.waitFor(() => expect(asks(box)).toHaveLength(1));
    await box.send({ t: "file", id: asks(box)[0]!.id, error: "There is no such file <b>now</b>." });
    const page = await opened;
    expect([page.status, page.headers.get("content-security-policy")]).toEqual([404, "default-src 'none'; style-src 'unsafe-inline'"]);
    const html = await page.text();
    expect(html).toContain("There is no such file &lt;b&gt;now&lt;/b&gt;.");
    expect(html).not.toContain("<img");
    expect((await open("notes.md", "")).status).toBe(401);
  });

  it("asks for an update when the machine is too old to send files", async () => {
    const box = await Box.connect("bot-brew", { caps: ["terminal"] });
    expect(await (await open("notes.md")).text()).toContain("Update this bot&#39;s machine");
    expect(asks(box)).toEqual([]);
  });
});

describe("cards that need the owner's OK", () => {
  const TICKET = { kind: "ticket", ticket: "t_1", machine: "brew-site", session: null, operation: "dataforseo.search-volume", priceUsd: 0.09, detail: "2 keywords (a, b)", approveUrl: "https://gw/approve/t_1" } as const;
  const cards = (frames: Record<string, any>[]) => frames.filter((f) => f.t === "event" && f.kind === "message" && f.message.role === "card").map((f) => f.message.card);

  it("shows a paid call that waits as a card in the asking bot's chat, with where to decide it, and says how it was decided on every device", async () => {
    await Box.connect();
    const phone = await device();
    const laptop = await signedInDevice("Mac Chrome");
    await desk(env).notice(TICKET);
    const card = { id: "p:t_1", ability: "bucky", card: "approval", data: { title: "dataforseo.search-volume · $0.09", detail: "2 keywords (a, b)", machine: "brew-site", url: "https://gw/approve/t_1" }, state: "open", outcome: null };
    await vi.waitFor(() => expect(cards(laptop.frames)).toEqual([card]));
    expect((await inbox("?filter=actions")).items).toMatchObject([{ kind: "approval" }]);
    expect((await call("/v1/client/cards/t_1/decide", { method: "POST", session: "cs_phone", body: JSON.stringify({ decision: "approve" }) })).status).toBe(404);

    await desk(env).notice({ kind: "decided", id: "t_1", status: "approved", session: null });
    expect((await inbox()).items).toEqual([]);
    const decided = { ...card, state: "closed", outcome: "Approved" };
    for (const d of [phone, laptop]) await vi.waitFor(() => expect(cards(d.frames).at(-1)).toEqual(decided));
    await desk(env).notice(TICKET);
    const history = await (await call("/v1/client/bots/brew-site/messages", { session: "cs_phone" })).json<{ messages: { card: unknown }[] }>();
    expect(history.messages.filter((m) => m.card).map((m) => m.card)).toEqual([decided]);
  });

  it("shows a held pull request as Coding's change-ready card in the bot whose box holds the repository, with its preview, and closes it when it merges", async () => {
    await Box.connect(undefined, { repos: ["cychien/brew-site"] });
    const phone = await device();
    const held = { repo: "cychien/brew-site", number: 12, title: "Make the hero blue", url: "https://github.com/cychien/brew-site/pull/12", preview: "https://pr-12.preview.example", state: "held" } as const;
    await desk(env).landReview([held]);
    expect(await rows("SELECT COUNT(*) AS n FROM chat_messages WHERE card_id IS NOT NULL")).toEqual([{ n: 0 }]);
    await withCoding();
    await desk(env).landReview([held, held, { ...held, repo: "someone/else", number: 3 }]);
    await vi.waitFor(() => expect(cards(phone.frames)).toHaveLength(1));
    expect((await inbox("?filter=actions")).items).toMatchObject([{ kind: "review", summary: held.title }]);
    expect(cards(phone.frames)[0]).toEqual({
      id: "review:cychien/brew-site#12",
      ability: "coding",
      card: "change-ready",
      data: { repo: "cychien/brew-site", number: 12, title: "Make the hero blue", summary: "Make the hero blue", url: "https://github.com/cychien/brew-site/pull/12", preview: "https://pr-12.preview.example" },
      state: "open",
      outcome: null,
    });
    await desk(env).landReview([{ ...held, preview: "https://pr-12b.preview.example" }]);
    await vi.waitFor(() => expect(cards(phone.frames).at(-1)!.data.preview).toBe("https://pr-12b.preview.example"));
    await desk(env).landReview([{ ...held, state: "merged" }]);
    await vi.waitFor(() => expect(cards(phone.frames).at(-1)).toMatchObject({ state: "closed", outcome: "Merged" }));
    expect((await inbox()).items).toEqual([]);
    await desk(env).landReview([held]);
    expect(await rows("SELECT card_id FROM chat_messages WHERE role = 'card'")).toEqual([{ card_id: "review:cychien/brew-site#12" }]);
  });
});

describe("push", () => {
  const subscribe = (sub: { endpoint: string; p256dh: string; auth: string }) =>
    call("/v1/client/push", { method: "POST", session: "cs_phone", body: JSON.stringify({ subscription: { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } } }) });
  /** Say which bot this device shows, then wait for a hello's answer, which the Desk sends after it took the focus. */
  async function focus(d: Device, bot: string | null, tab: string | null = null) {
    const before = d.frames.length;
    await d.send({ t: "focus", bot, tab });
    await d.send({ t: "hello", since: Math.max(0, ...d.events().map((e) => e.seq as number)) });
    await vi.waitFor(() => expect(d.frames.length).toBeGreaterThan(before));
  }
  async function finishTurn(box: Box, n: number) {
    await vi.waitFor(() => expect(box.turns()).toHaveLength(n));
    const t = box.turns()[n - 1]!;
    await box.durable({ t: "accepted", turn: t.turn });
    await box.durable({ t: "started", turn: t.turn, session: t.session.id, at: now() });
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: `**Done** with turn ${n}: the hero is blue now.`, usage: null, at: now() });
  }

  it("keeps a device's subscription and gives the page the public key", async () => {
    const { sub } = await subscriber("https://push.example/phone");
    expect(await (await call("/v1/client/push", { session: "cs_phone" })).json()).toEqual({ key: env.VAPID_PUBLIC_KEY, apple: true });
    expect((await subscribe(sub)).status).toBe(200);
    expect((await subscribe({ ...sub, endpoint: "http://push.example/plain" })).status).toBe(400);
    expect(await rows("SELECT endpoint, device FROM push_subs")).toEqual([{ endpoint: "https://push.example/phone", device: "iPhone Safari" }]);
    expect((await call("/v1/client/push", { method: "POST", body: "{}" })).status).toBe(401);
  });

  it("keeps replies the owner sees quiet and delivers Needs you to every active subscription", async () => {
    const phoneSub = await subscriber("https://push.example/phone");
    const goneSub = await subscriber("https://push.example/gone/old-mac");
    await subscribe(phoneSub.sub);
    await subscribe(goneSub.sub);
    const box = await Box.connect();
    const phone = await device();

    await focus(phone, "brew-site");
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "make it blue" });
    await finishTurn(box, 1);
    await focus(phone, "brew-site");
    await tick(5_000);
    expect(world.pushes).toEqual([]);
    await desk(env).notice({ kind: "ticket", ticket: "t_1", machine: "brew-site", session: null, operation: "reports", priceUsd: 1, detail: "", approveUrl: "https://gw/t_1" });
    await vi.waitFor(() => expect(world.pushes).toHaveLength(2));
    const toPhone = world.pushes.find((p) => p.endpoint === phoneSub.sub.endpoint)!;
    expect(JSON.parse(await phoneSub.read(toPhone.body))).toEqual({ bot: "brew-site", title: "brew-site · make it blue", body: "Needs your OK: reports · $1.00", url: `/bots/brew-site/tabs/main%3Abrew-site?message=${(await inbox()).items[0]!.id}` });
    expect([toPhone.headers.get("content-encoding"), toPhone.headers.get("ttl"), toPhone.headers.get("urgency")]).toEqual(["aes128gcm", "86400", "high"]);
    expect(toPhone.headers.get("authorization")).toMatch(new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${env.VAPID_PUBLIC_KEY}$`));
    await vi.waitFor(async () => expect(await rows("SELECT endpoint FROM push_subs")).toEqual([{ endpoint: "https://push.example/phone" }]));
  });

  const PLACE = "/bots/brew-site/tabs/main%3Abrew-site";
  const iphone = (token: string, more: object = {}) =>
    call("/v1/client/push", { method: "POST", session: "cs_phone", body: JSON.stringify({ apple: { token, topic: "com.hirebucky.app", ...more } }) });

  const quick = (fields: Record<string, unknown>, session = "cs_phone") => call("/v1/client/quick-reply", {
    method: "POST", session,
    body: JSON.stringify({ account: "owner", bot: "brew-site", tab: "main:brew-site", clientId: crypto.randomUUID(), ...fields }),
  });

  it("refuses a late quick reply without answering the next question and accepts only one device's answer", async () => {
    const box = await Box.connect();
    const laptop = await signedInDevice("Mac Chrome");
    async function ask(clientId: string, question: string, options: string[]) {
      await laptop.send({ t: "send", bot: "brew-site", clientId, text: question });
      await vi.waitFor(() => expect(box.turns().at(-1)?.turn).toBe("c:" + clientId));
      const { turn, session } = box.turns().at(-1)!;
      await box.durable({ t: "accepted", turn });
      await box.durable({ t: "started", turn, session: session.id, at: now() });
      await box.durable({ t: "ask", turn, question, options, multi: false });
      await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "Please choose.", usage: null, at: now() });
      return (await inbox()).items.find(i => i.kind === "question")!.id;
    }

    const old = await ask("color", "Which color?", ["Dark ink", "White"]);
    const message = await ask("title", "Which headline?", ["Welcome", "Hello"]);
    expect((await quick({ message: old, choice: 0, text: "Dark ink" })).status).toBe(409);
    expect((await quick({ message: old, text: "Neither" })).status).toBe(409);
    expect((await quick({ message, choice: 0, text: "Dark ink" })).status).toBe(409);
    expect((await quick({ message, account: "another", text: "Hello" })).status).toBe(409);
    expect((await quick({ message, tab: "other", text: "Hello" })).status).toBe(409);
    expect((await quick({ text: "No original message" })).status).toBe(400);
    expect((await quick({ message: 0, text: "Invalid message" })).status).toBe(400);
    expect((await quick({ message, choice: -1, text: "Welcome" })).status).toBe(400);
    expect((await inbox()).items).toMatchObject([{ id: message, kind: "question" }]);
    expect(box.turns()).toHaveLength(2);

    const answers = [{ message, choice: 0, text: "Welcome", clientId: "phone" }, { message, text: "Hola", clientId: "mac" }];
    const results = await Promise.all([quick(answers[0]!), quick(answers[1]!, "cs_signed_in")]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const accepted = answers[results.findIndex(r => r.ok)]!;
    expect((await quick(accepted)).status).toBe(200);
    expect((await quick({ ...accepted, text: "Something else" })).status).toBe(409);
    await vi.waitFor(() => expect(box.turns()).toHaveLength(3));
    expect(box.turns()[2]!.text).toBe(accepted.text);
    expect((await inbox()).items).toEqual([]);
  });

  it("binds a typed notification reply to its report in the original open chat", async () => {
    const box = await Box.connect();
    const phone = await device();
    await phone.send({ t: "tab", op: "open", bot: "brew-site", tab: "design" });
    const command = { tab: "design", text: "Check the button", clientId: "key" };
    await phone.send({ t: "send", bot: "brew-site", ...command });
    await finishTurn(box, 1);
    const report = (await rows("SELECT id FROM chat_messages WHERE tab = 'design' AND role = 'bot'"))[0]!;
    const followUp = { tab: "design", message: report.id, text: "Check dark mode too" };
    expect((await quick({ ...followUp, choice: 0 })).status).toBe(409);
    expect((await quick({ ...followUp, tab: "main:brew-site" })).status).toBe(409);
    expect((await quick(followUp)).status).toBe(200);
    expect((await quick({ ...followUp, text: "Again" })).status).toBe(409);
    await finishTurn(box, 2);
    expect(box.turns().map(t => t.text)).toEqual([command.text, followUp.text]);
    expect(box.turns()[1]!.session.id).toBe(box.turns()[0]!.session.id);
    await phone.send({ t: "tab", op: "close", bot: "brew-site", tab: "design" });
    const latest = (await rows("SELECT id FROM chat_messages WHERE tab = 'design' AND role = 'bot' ORDER BY id DESC LIMIT 1"))[0]!;
    expect((await quick({ ...followUp, message: latest.id })).status).toBe(409);
    expect(box.turns()).toHaveLength(2);
  });

  it("asks in Bucky's app on an iPhone with the answers to tap, and takes that back once the owner saw to it elsewhere", async () => {
    const token = "ab".repeat(32);
    const url = `https://api.push.apple.com/3/device/${token}`;
    expect(await (await iphone(token)).json()).toEqual({ ok: true, endpoint: url });
    const box = await Box.connect();
    const laptop = await signedInDevice("Mac Chrome");
    await laptop.send({ t: "send", bot: "brew-site", clientId: "m1", text: "make it blue" });
    const { turn, session } = box.turns()[0]!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "started", turn, session: session.id, at: now() });
    await box.durable({ t: "ask", turn, question: "Which blue?", options: ["Sky", "Navy"], multi: false });
    await vi.waitFor(() => expect(world.apple).toHaveLength(1));
    const { id } = (await inbox()).items[0]!;
    expect(world.apple[0]!.url).toBe(url);
    expect(world.apple[0]!.headers.get("apns-topic")).toBe("com.hirebucky.app");
    expect(world.apple[0]!.payload).toEqual({
      aps: { alert: { title: "brew-site", subtitle: "make it blue", body: "Asks: Which blue?" }, sound: "default", badge: 1, "thread-id": PLACE, category: "chat", "mutable-content": 1 },
      account: "owner", bot: "brew-site", url: `${PLACE}?message=${id}`, answers: ["Sky", "Navy"],
    });

    await focus(laptop, "brew-site");
    await vi.waitFor(() => expect(world.apple).toHaveLength(2));
    expect(world.apple[1]!.payload).toEqual({ aps: { badge: 1, "content-available": 1 }, seen: { place: PLACE, through: id } });
    await focus(laptop, "brew-site");
    await laptop.send({ t: "send", bot: "brew-site", clientId: "m2", text: "Sky" });
    await vi.waitFor(() => expect(world.apple).toHaveLength(3));
    expect(world.apple[2]!.payload).toEqual({ aps: { badge: 0, "content-available": 1 } });
    expect(world.pushes).toEqual([]);
  });

  it("offers no answers to tap where there is something to do first or too much to choose from", async () => {
    await iphone("ab".repeat(32));
    const box = await Box.connect();
    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "Go on" });
    const { turn, session } = box.turns()[0]!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "started", turn, session: session.id, at: now() });
    const asks = [{ options: ["I signed in"], screen: true }, { options: ["A", "B"], multi: true }, { options: ["1", "2", "3", "4"] }, { options: ["A".repeat(40)] }, { options: [] }];
    for (const [at, ask] of asks.entries()) await box.durable({ t: "ask", turn, question: `Question ${at}?`, multi: false, ...ask });
    await vi.waitFor(() => expect(world.apple).toHaveLength(asks.length));
    expect(world.apple.filter(({ payload }) => "answers" in payload)).toEqual([]);
    const restricted = world.apple.filter(({ payload }) => "openOnly" in payload);
    expect(restricted).toHaveLength(1);
    expect(restricted[0]!.payload.aps).not.toHaveProperty("category");
  });

  it("goes the developer's way to an app of theirs, forgets one that is gone, and tells no device that signed out", async () => {
    const [mine, gone] = ["cd".repeat(32), `${"0".repeat(60)}dead`];
    await iphone(mine, { sandbox: true });
    await iphone(gone);
    expect((await iphone("not a token")).status).toBe(400);
    const { sub } = await subscriber("https://push.example/phone");
    await subscribe(sub);
    await Box.connect();
    await desk(env).notice({ kind: "ticket", ticket: "t_1", machine: "brew-site", session: null, operation: "reports", priceUsd: 1, detail: "", approveUrl: "https://gw/t_1" });
    await vi.waitFor(() => expect(world.apple).toHaveLength(2));
    expect(world.apple[0]!.url).toBe(`https://api.sandbox.push.apple.com/3/device/${mine}`);
    await vi.waitFor(async () => expect(await rows("SELECT endpoint FROM push_subs WHERE topic IS NOT NULL")).toEqual([{ endpoint: world.apple[0]!.url }]));
    await call("/v1/client/session", { method: "DELETE", session: "cs_phone" });
    expect(await rows("SELECT endpoint FROM push_subs")).toEqual([]);
  });

  it.each(["approval", "native", "error"] as const)("pushes a focused %s once without a second push at completion", async (kind) => {
    const { sub, read } = await subscriber("https://push.example/phone");
    await subscribe(sub);
    const box = await Box.connect();
    const phone = await device();
    await focus(phone, "brew-site");
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "Check the report" });
    const { turn, session } = box.turns()[0]!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "started", turn, session: session.id, at: now() });
    if (kind === "error") {
      await box.durable({ t: "finished", turn, outcome: { kind: "interrupted", lost: true }, reply: "", usage: null, at: now() });
    } else if (kind === "native") {
      await box.durable({ t: "finished", turn, outcome: { kind: "native-required" }, reply: "", usage: null, at: now() });
    } else {
      await desk(env).notice({ kind: "ticket", ticket: "t_1", machine: "brew-site", session: session.id, operation: "reports", priceUsd: 1, detail: "", approveUrl: "https://gw/t_1" });
      await focus(phone, null);
      await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "Waiting for you.", usage: null, at: now() });
    }
    expect((await inbox()).items).toMatchObject(kind === "error" ? [] : [{ kind }]);
    await tick(0);
    expect(world.pushes).toHaveLength(1);
    const [listed] = await rows("SELECT id FROM chat_messages WHERE inbox = ?", kind);
    expect(JSON.parse(await read(world.pushes[0]!.body)).url).toBe(`/bots/brew-site/tabs/main%3Abrew-site?message=${listed!.id}`);
  });

  it("keeps replies quiet even when another session is in focus", async () => {
    const { sub } = await subscriber("https://push.example/phone");
    await subscribe(sub);
    const box = await Box.connect();
    const phone = await device();
    await phone.send({ t: "tab", op: "open", bot: "brew-site", tab: "other" });
    await focus(phone, "brew-site", "other");
    for (const [id, kind, reply] of [["a", "done", " "], ["b", "stopped", ""], ["c", "done", "Ready!"]] as const) {
      await phone.send({ t: "send", bot: "brew-site", clientId: id, text: "Check the report" });
      const turn = `c:${id}`;
      await box.durable({ t: "accepted", turn });
      await box.durable({ t: "finished", turn, outcome: { kind }, reply, usage: null, at: now() });
    }
    await tick(0);
    expect(world.pushes).toEqual([]);
    expect((await inbox()).items).toEqual([]);
  });

  it("moves an approval still waiting below the bot's latest words when the bot asks for it again, and pushes it again", async () => {
    const ticket = { kind: "ticket", ticket: "t_1", machine: "brew-site", session: null, operation: "dataforseo.search-volume", priceUsd: 0.09, detail: "2 keywords (a, b)", approveUrl: "https://gw/approve/t_1" } as const;
    const { sub } = await subscriber("https://push.example/phone");
    await subscribe(sub);
    const box = await Box.connect();
    const laptop = await signedInDevice("Mac Chrome");
    await desk(env).notice(ticket);
    await laptop.send({ t: "send", bot: "brew-site", clientId: "m1", text: "how much was it?" });
    await finishTurn(box, 1);
    await desk(env).notice(ticket);
    const asked = (frames: Record<string, any>[]) => frames.filter((f) => f.t === "event" && f.kind === "message" && f.message.card?.id === "p:t_1");
    await vi.waitFor(() => expect(asked(laptop.frames)).toHaveLength(2));
    await vi.waitFor(() => expect(world.pushes.filter((p) => p.endpoint === sub.endpoint)).toHaveLength(2));
    const history = await (await call("/v1/client/bots/brew-site/messages", { session: "cs_phone" })).json<{ messages: { id: number; role: string; card: { id: string } | null }[] }>();
    expect(history.messages.filter((m) => m.card)).toHaveLength(1);
    expect(history.messages.at(-1)).toMatchObject({ role: "card", card: { id: "p:t_1", state: "open" } });
  });

  it("pushes a card that needs the owner's OK and a parked pull request, but not one that merged", async () => {
    const { sub, read } = await subscriber("https://push.example/phone");
    await subscribe(sub);
    await Box.connect(undefined, { repos: ["cychien/brew-site"] });
    await withCoding();
    await desk(env).notice({ kind: "ticket", ticket: "t_1", machine: "brew-site", session: null, operation: "dataforseo.search-volume", priceUsd: 0.09, detail: "", approveUrl: "https://gw/approve/t_1" });
    const held = { repo: "cychien/brew-site", number: 12, title: "Make the hero blue", url: "https://github.com/cychien/brew-site/pull/12", preview: null, state: "held" } as const;
    await desk(env).landReview([held]);
    await desk(env).landReview([{ ...held, state: "merged" }]);
    await desk(env).landReview([{ ...held, number: 13 }]);
    await desk(env).landReview([{ ...held, number: 13, state: "parked" }]);
    await desk(env).landReview([{ ...held, number: 13, state: "parked" }]);
    await vi.waitFor(() => expect(world.pushes).toHaveLength(4));
    const bodies = await Promise.all(world.pushes.map(async (p) => JSON.parse(await read(p.body)).body));
    expect(bodies).toEqual(["Needs your OK: dataforseo.search-volume · $0.09", "Review cychien/brew-site#12: Make the hero blue", "Review cychien/brew-site#13: Make the hero blue", "cychien/brew-site#13 is parked and needs you"]);
    expect((await inbox("?filter=actions")).items).toMatchObject([{ kind: "blocked", summary: "cychien/brew-site#13 is parked and needs you" }, { kind: "approval" }]);
    await desk(env).landReview([{ ...held, number: 13, state: "merged" }]);
    expect((await inbox()).items).toMatchObject([{ kind: "approval" }]);
  });

  it("shares one Inbox and unread count across bots while preserving each source session", async () => {
    const brew = await Box.connect();
    const seo = await Box.connect("bot-seo", { project: "seo", sprite: "seo", url: "https://http--seo--default--bot-979.sprites.app" });
    const phone = await device();
    for (const [bot, box] of [["brew-site", brew], ["seo", seo]] as const) {
      await phone.send({ t: "send", bot, clientId: bot, text: "Review the report" });
      await vi.waitFor(() => expect(box.turns()).toHaveLength(1));
      const { turn, session } = box.turns()[0]!;
      await box.durable({ t: "accepted", turn });
      await box.durable({ t: "started", turn, session: session.id, at: now() });
      await box.durable({ t: "ask", turn, question: "Which project?", options: [], multi: false });
    }
    const laptop = await device();
    expect(laptop.frames[0]).toMatchObject({ inboxUnread: 2, needs: [{ bot: "seo", tab: "main:seo", kind: "question" }, { bot: "brew-site", kind: "question" }] });
    const { items } = await inbox();
    expect(items).toMatchObject([
      { bot: "seo", tab: "main:seo", read: false },
      { bot: "brew-site", tab: "main:brew-site", read: false },
    ]);
    const id = items[0]!.id;
    expect((await inbox(`?before=${id}`)).items).toEqual([items[1]]);
    await phone.send({ t: "inbox-read", id, through: false });
    expect(laptop.events().at(-1)).toMatchObject({ kind: "inbox", unread: 2 });
    expect((await inbox()).items).toEqual([{ ...items[0], read: true }, items[1]]);
    await laptop.send({ t: "inbox-read", id, through: true });
    expect(phone.events().at(-1)).toMatchObject({ kind: "inbox", unread: 2, needs: [{ bot: "seo" }, { bot: "brew-site" }] });
    expect((await inbox("?filter=actions")).items).toMatchObject([{ bot: "seo", read: true }, { bot: "brew-site", read: true }]);
  });

  it("paginates Inbox by message and keeps newer arrivals when marking the listed items read", async () => {
    const box = await Box.connect();
    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "Keep me posted" });
    await vi.waitFor(() => expect(box.turns()).toHaveLength(1));
    const { turn, session } = box.turns()[0]!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "started", turn, session: session.id, at: now() });
    const notify = (n: number) => box.durable({ t: "notify", turn, text: `Notification ${n}` });
    for (let n = 1; n <= 41; n++) await notify(n);
    const page = await inbox();
    expect(page.more).toBe(true);
    expect(page.items).toHaveLength(40);
    await notify(42);
    expect(await inbox(`?before=${page.items.at(-1)!.id}`)).toMatchObject({ more: false, items: [{ summary: "Notification 1" }] });
    await phone.send({ t: "inbox-read", id: page.items[0]!.id, through: true });
    expect((await inbox()).items.map((item) => item.summary)).toEqual(["Notification 42"]);
  });

  it("pushes warnings even when read on arrival and skips the completion after a question", async () => {
    const { sub } = await subscriber("https://push.example/phone");
    await subscribe(sub);
    const box = await Box.connect();
    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "Watch the deploy" });
    await vi.waitFor(() => expect(box.turns()).toHaveLength(1));
    const { turn, session } = box.turns()[0]!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "started", turn, session: session.id, at: now() });
    await box.durable({ t: "notify", turn, text: "The deploy is stuck." });
    await box.durable({ t: "ask", turn, question: "Roll back?", options: [], multi: false });
    const needs = () => phone.events().findLast((e) => e.kind === "inbox")!.needs;
    expect(needs()).toMatchObject([{ kind: "question" }]);
    expect((await inbox()).items).toMatchObject([{ kind: "question" }, { kind: "notice" }]);
    await focus(phone, "brew-site");
    expect((await inbox()).items).toMatchObject([{ kind: "question", read: true }]);
    await vi.waitFor(() => expect(world.pushes).toHaveLength(2));
    await box.durable({ t: "notify", turn, text: "It moved again." });
    expect(needs()).toMatchObject([{ kind: "question" }]);
    await vi.waitFor(() => expect(world.pushes).toHaveLength(3));

    await focus(phone, null);
    await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "I asked whether to roll back.", usage: null, at: now() });
    await tick(0);
    expect(world.pushes).toHaveLength(3);
  });

  it("pushes a question and a connection request even while the owner is in the same session", async () => {
    const { sub, read } = await subscriber("https://push.example/phone");
    await subscribe(sub);
    const box = await Box.connect("bot-brew", { caps: ["config"] });
    const phone = await device();
    await focus(phone, "brew-site");
    await phone.send({ t: "send", bot: "brew-site", clientId: "orders", text: "Check my orders" });
    const turn = "c:orders";
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "started", turn, session: box.turns()[0]!.session.id, at: now() });
    await box.durable({ t: "ask", turn, question: "Which account?", options: [], multi: false });
    const args = { id: "orders", provider: "api", reason: "Read orders.", definition: { host: "orders.example.com", auth: "bearer" } };
    const response = await call("/v1/box/change", {
      method: "POST", origin: null, headers: { authorization: "Bearer bot-brew" },
      body: JSON.stringify({ id: crypto.randomUUID(), turn, tool: "request_connector", args }),
    });
    expect(await response.json()).toMatchObject({ ok: true });
    const { items } = await inbox("?filter=actions");
    expect(items).toMatchObject([{ kind: "connection" }, { kind: "question" }]);
    await vi.waitFor(() => expect(world.pushes).toHaveLength(2));
    const messages = await Promise.all(world.pushes.map(async (p) => JSON.parse(await read(p.body))));
    expect(messages.map(m => m.body)).toEqual(["Asks: Which account?", expect.stringContaining("orders.example.com")]);
    expect(messages.map(m => m.url)).toEqual(items.reverse().map(item => `/bots/brew-site/tabs/main%3Abrew-site?message=${item.id}`));
  });

  it("puts the bot's question in its chat as a card with options and pushes it, and the owner's next message answers it", async () => {
    const { sub, read } = await subscriber("https://push.example/phone");
    await subscribe(sub);
    const box = await Box.connect();
    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "set up the keyword research" });
    await vi.waitFor(() => expect(box.turns()).toHaveLength(1));
    const t = box.turns()[0]!;
    await box.durable({ t: "accepted", turn: t.turn });
    await box.durable({ t: "started", turn: t.turn, session: t.session.id, at: now() });
    const ask = { t: "ask" as const, turn: t.turn, question: "Which **market** should I research?\nThe site sells in both.", context: "Taiwan has **3x** the searches.", options: ["`Taiwan`", "Japan"], multi: false };
    const seq = await box.durable(ask);
    await box.send({ ...ask, seq });
    await box.durable({ t: "notify", turn: t.turn, text: "PR #12 is ready for your review." });
    const { items } = await inbox();
    expect(items).toMatchObject([{ kind: "notice" }, { kind: "question" }]);
    await phone.send({ t: "inbox-read", id: items[0]!.id, through: true });
    expect((await inbox()).items).toMatchObject([{ kind: "question", read: true }]);
    await vi.waitFor(() => expect(world.pushes).toHaveLength(2));
    expect(await Promise.all(world.pushes.map(async (p) => JSON.parse(await read(p.body)).body))).toEqual([
      "Asks: Which market should I research?",
      "PR #12 is ready for your review.",
    ]);
    const cards = () => phone.frames.filter((f) => f.t === "event" && f.kind === "message" && f.message.role === "card").map((f) => f.message.card);
    expect(cards()).toEqual([
      { id: `q:${t.turn}:${seq}`, ability: "bucky", card: "question", data: { question: "Which **market** should I research?\nThe site sells in both.", context: "Taiwan has **3x** the searches.", options: ["Taiwan", "Japan"], multi: false }, state: "open", outcome: null },
    ]);
    expect(phone.frames.some((f) => f.t === "event" && f.kind === "message" && f.message.role === "note" && f.message.text === "PR #12 is ready for your review.")).toBe(true);

    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "Asked which market.", usage: null, at: now() });
    await phone.send({ t: "send", bot: "brew-site", clientId: "m2", text: "Taiwan" });
    await vi.waitFor(() => expect(cards().at(-1)).toMatchObject({ id: `q:${t.turn}:${seq}`, state: "closed", outcome: "Answered" }));
    await vi.waitFor(() => expect(box.turns()).toHaveLength(2));
    expect(box.turns()[1]!.text).toBe("Taiwan");
    expect((await inbox()).items).toEqual([]);
  });

  it("pushes a question with the tab name and resolves it only in that tab", async () => {
    const { sub, read } = await subscriber("https://push.example/phone");
    await subscribe(sub);
    const box = await Box.connect();
    const phone = await device();
    await phone.send({ t: "tab", op: "open", bot: "brew-site", tab: "tab-a" });
    await focus(phone, "brew-site", "tab-a");
    await phone.send({ t: "send", bot: "brew-site", tab: "tab-a", clientId: "m1", text: "fix the login page" });
    await finishTurn(box, 1);
    await tick(0);
    expect(world.pushes).toEqual([]);

    await focus(phone, "brew-site");
    await phone.send({ t: "send", bot: "brew-site", tab: "tab-a", clientId: "m2", text: "which browser?" });
    await vi.waitFor(() => expect(box.turns()).toHaveLength(2));
    const t = box.turns()[1]!;
    await box.durable({ t: "accepted", turn: t.turn });
    await box.durable({ t: "started", turn: t.turn, session: t.session.id, at: now() });
    await box.durable({ t: "ask", turn: t.turn, question: "Safari or Chrome?", options: ["Safari", "Chrome"], multi: false });
    await vi.waitFor(() => expect(world.pushes).toHaveLength(1));
    expect(JSON.parse(await read(world.pushes[0]!.body))).toEqual({
      bot: "brew-site",
      title: "brew-site · fix the login page",
      body: "Asks: Safari or Chrome?",
      url: `/bots/brew-site/tabs/tab-a?message=${(await inbox()).items[0]!.id}`,
    });
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "Asked.", usage: null, at: now() });
    const card = async () => json(String((await rows("SELECT card FROM chat_messages WHERE card_id IS NOT NULL"))[0]!.card)) as { state: string; outcome: string | null };
    await phone.send({ t: "send", bot: "brew-site", tab: null, clientId: "m3", text: "unrelated, in main" });
    await vi.waitFor(() => expect(box.turns()).toHaveLength(3));
    expect(await card()).toMatchObject({ state: "open" });
    await phone.send({ t: "send", bot: "brew-site", tab: "tab-a", clientId: "m4", text: "Safari" });
    await vi.waitFor(async () => expect(await card()).toMatchObject({ state: "closed", outcome: "Answered" }));
  });

  it("refuses a question for a turn of another bot", async () => {
    await Box.connect();
    const other = await Box.connect("bot-garden-token", { project: "garden", sprite: "bot-garden", url: "https://http--bot-garden--default--bot-979.sprites.app" });
    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "hi" });
    await tick(0);
    const [turn] = await rows("SELECT id FROM turns");
    await other.durable({ t: "ask", turn: String(turn!.id), question: "Mine?", options: [], multi: false });
    expect(await rows("SELECT id FROM chat_messages WHERE role = 'card'")).toEqual([]);
  });
});
