import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { caller, sessionName, TOKEN_CACHE_MS } from "../src/caller";

function gateway(tokens: Record<string, string>) {
  const asked: string[] = [];
  const env = {
    GATEWAY: {
      async identify(token: string) {
        asked.push(token);
        return tokens[token] ? { account: "owner", bot: tokens[token], legacyMachine: tokens[token] } : null;
      },
    },
  } as unknown as Env;
  return { env, asked };
}

function request(headers: Record<string, string>): Request {
  return new Request("https://tools.test/mcp", { method: "POST", headers });
}

const SESSION = "0f8fad5b-d9cb-469f-a165-70867728950e";
// SHA-256 of "tok-a" and "tok-b", from Python's hashlib.
const TOK_A = "4f66a4283f8bc9768c3cb97fd06d267b79315aee941c9c1727b9354509242ffe";
const TOK_B = "efa1cd32d437a4dd30463a379503cadfb2b13481660f6345110f3bde01f2e773";

describe("caller", () => {
  it("keeps the same session across scoped lease rotation and checks revocation on every request", async () => {
    let revoked = false;
    const env = { GATEWAY: { async runtimeIdentity(token: string, scope: string) {
      if (revoked || scope !== "tools" || !token.startsWith("bks1.tools.")) return null;
      return { account: "account", bot: "brew", credential: TOK_A };
    } } } as unknown as Env;
    const run = (token: string) => caller(request({ authorization: "Bearer " + token, "x-session": SESSION }), env, 0);
    const expected = { owner: "account", machine: "brew", credential: TOK_A, session: SESSION };
    expect(await run("bks1.tools.one")).toEqual(expected);
    expect(await run("bks1.tools.two")).toEqual(expected);
    expect((await run("bks1.logs.one") as Response).status).toBe(401);
    revoked = true;
    expect((await run("bks1.tools.two") as Response).status).toBe(401);
  });

  it("names the machine its bot token was issued to, the token's SHA-256, and the session the box sent", async () => {
    const { env } = gateway({ "tok-a": "laptop" });
    expect(await caller(request({ authorization: "Bearer tok-a" }), env, 0)).toEqual({ owner: "owner", machine: "laptop", credential: TOK_A, session: null });
    expect(await caller(request({ authorization: "Bearer tok-a", "x-session": SESSION }), env, 0)).toEqual({
      owner: "owner",
      machine: "laptop",
      credential: TOK_A,
      session: SESSION,
    });
  });

  it("ignores a session header that is not a lowercase UUID", async () => {
    const { env } = gateway({ "tok-b": "sprite" });
    for (const session of ["", "abc", SESSION.toUpperCase(), `${SESSION}x`, `owner:${SESSION}`]) {
      expect(await caller(request({ authorization: "Bearer tok-b", "x-session": session }), env, 0)).toEqual({
        owner: "owner",
        machine: "sprite",
        credential: TOK_B,
        session: null,
      });
    }
  });

  it("asks the gateway once per token per TOKEN_CACHE_MS", async () => {
    const { env, asked } = gateway({ "tok-c": "laptop" });
    await caller(request({ authorization: "Bearer tok-c" }), env, 1_000);
    await caller(request({ authorization: "Bearer tok-c" }), env, 1_000 + TOKEN_CACHE_MS - 1);
    expect(asked).toEqual(["tok-c"]);
    await caller(request({ authorization: "Bearer tok-c" }), env, 1_000 + TOKEN_CACHE_MS);
    expect(asked).toEqual(["tok-c", "tok-c"]);
  });

  it("answers 401 for a missing, malformed, or unknown token, and never caches a refusal", async () => {
    const { env, asked } = gateway({});
    for (const headers of [{} as Record<string, string>, { authorization: "tok-d" }, { authorization: "Basic tok-d" }, { authorization: "Bearer " }]) {
      const refused = (await caller(request(headers), env, 0)) as Response;
      expect(refused.status).toBe(401);
      expect(refused.headers.get("www-authenticate")).toBe("Bearer");
    }
    expect(asked).toEqual([]);
    for (let i = 0; i < 2; i++) {
      const refused = (await caller(request({ authorization: "Bearer tok-unknown" }), env, 0)) as Response;
      expect(refused.status).toBe(401);
      expect(await refused.json()).toEqual({ error: "unauthorized" });
    }
    expect(asked).toEqual(["tok-unknown", "tok-unknown"]);
  });

  it("keys a session's own object apart from the credential's shared one, and a reissued token apart from the revoked one", () => {
    expect(sessionName({ owner: "owner", machine: "laptop", credential: TOK_A, session: null })).toBe(`owner:laptop:${TOK_A}`);
    expect(sessionName({ owner: "owner", machine: "sprite", credential: TOK_B, session: SESSION })).toBe(`owner:sprite:${TOK_B}:${SESSION}`);
    expect(sessionName({ owner: "owner", machine: "laptop", credential: TOK_B, session: null })).toBe(`owner:laptop:${TOK_B}`);
  });
});

it("isolates identical bot names and does not extend a signed token's gateway epoch cache", async () => {
  let active = true;
  const env = { GATEWAY: { identify: async () => active ? { account: "aaaaaaaaaaaaaaaa", bot: "laptop" } : null } } as unknown as Env;
  const input = request({ authorization: "Bearer bk1.tenant" });
  const who = await caller(input, env, 1);
  if (who instanceof Response) throw new Error("Expected a caller");
  expect(sessionName(who)).toBe("aaaaaaaaaaaaaaaa:laptop:" + who.credential);
  active = false;
  expect((await caller(input, env, 2) as Response).status).toBe(401);
});
