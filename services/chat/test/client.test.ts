// The owner's chat client through the Worker: sign-in through the gateway, the session cookie, and the client socket.
// A browser that is not signed in gets nothing but 401s.
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Box, fakeWorld, reset, tick } from "./harness";

const APP = "https://app.example.com";

beforeEach(async () => {
  await reset();
  fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function call(path: string, init: RequestInit & { session?: string; origin?: string | null } = {}) {
  const headers = new Headers(init.headers);
  if (init.session) headers.set("cookie", `__Host-session=${init.session}`);
  if (init.origin !== null) headers.set("origin", init.origin ?? APP);
  if (init.body !== undefined) headers.set("content-type", "application/json");
  return exports.default.fetch(new Request(`${APP}${path}`, { ...init, headers }));
}

async function socket(session: string) {
  const res = await call("/v1/client/connect", { session, headers: { upgrade: "websocket" } });
  if (res.status !== 101 || !res.webSocket) return { status: res.status, frames: [] as unknown[], ws: null };
  res.webSocket.accept();
  const frames: unknown[] = [];
  res.webSocket.addEventListener("message", (e) => frames.push(JSON.parse(String(e.data))));
  return { status: 101, frames, ws: res.webSocket };
}

describe("a browser that is not signed in", () => {
  it("is refused by every client route and the socket, whatever cookie it makes up", async () => {
    for (const [path, method] of [
      ["/v1/client/me", "GET"],
      ["/v1/client/connect", "GET"],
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
    expect(await (await call("/v1/client/me", { session: "cs_signed_in" })).json()).toEqual({ device: "Mac Chrome" });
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
    expect(phone.frames).toEqual([{ t: "snapshot", seq: 0, bots: [{ id: "brew-site", name: "brew-site" }] }]);
    void box;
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

describe("the client's files", () => {
  it("are not served for /v1 paths the Worker does not know", async () => {
    expect((await call("/v1/nothing")).status).toBe(404);
  });
});
