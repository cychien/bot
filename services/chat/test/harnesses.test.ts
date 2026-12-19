// Which harnesses the Welcome page and the New bot dialog call connected, from the account's model sign-ins.
import { describe, expect, it } from "vitest";
import type { ModelLoginView } from "../../gateway/src/modelauth";
import { connectionOf } from "../web/src/harnesses";

const login = (provider: ModelLoginView["provider"], state: ModelLoginView["state"]): ModelLoginView => ({ id: `${provider}-${state}`, provider, kind: "subscription", label: provider, state, createdAt: 0 });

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
