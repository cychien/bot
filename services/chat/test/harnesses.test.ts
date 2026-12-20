// Which harnesses the Welcome page and the New bot dialog call connected, from the account's model sign-ins.
import { describe, expect, it } from "vitest";
import type { ModelLoginView } from "../../gateway/src/modelauth";
import { connectionOf, visibleLogins } from "../web/src/harnesses";

const login = (provider: ModelLoginView["provider"], state: ModelLoginView["state"]): ModelLoginView => ({ id: `${provider}-${state}`, provider, kind: "subscription", label: provider, state, createdAt: 0 });

describe("visibleLogins", () => {
  const first = { ...login("openai", "ok"), label: "ChatGPT (sam@example.com)" };
  const next = { ...first, id: "next", createdAt: 1 };

  it("shows one ChatGPT account and keeps the selected login regardless of order", () => {
    expect(visibleLogins([first, next], first.id)).toEqual([first]);
    expect(visibleLogins([first, next], next.id)).toEqual([next]);
    expect(visibleLogins([next, first], undefined)).toEqual([next]);
    expect(visibleLogins([first, { ...next, state: "expired" }], undefined)).toEqual([first]);
  });

  it("keeps different accounts, unidentified subscriptions and keys with matching suffixes separate", () => {
    const unknown = { ...first, id: "unidentified", label: "ChatGPT" };
    const key = { ...first, id: "key", kind: "api-key" as const, label: "OpenAI API key …1234" };
    const saved = [first, { ...next, label: "ChatGPT (casey@example.com)" }, unknown, { ...unknown, id: "other" }, key, { ...key, id: "second-key" }];
    expect(visibleLogins(saved, first.id)).toEqual(saved);
  });
});

describe("connectionOf", () => {
  it("names a harness connected by a working sign-in of its own provider only", () => {
    const logins = [login("anthropic", "ok")];
    expect(connectionOf(logins, "claude")).toBe("connected");
    expect(connectionOf(logins, "codex")).toBe("none");
  });

  it("calls a harness expired when every sign-in it has expired, and connected when any still works", () => {
    expect(connectionOf([login("openai", "expired")], "codex")).toBe("expired");
    expect(connectionOf([login("openai", "expired"), login("openai", "ok")], "codex")).toBe("connected");
  });

  it("calls a harness with no sign-in at all none", () => {
    expect(connectionOf([], "claude")).toBe("none");
  });
});
