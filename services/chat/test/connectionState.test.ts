import { describe, expect, it } from "vitest";
import { connectionState, matchesReturn } from "../web/src/connectionState";
import { repositorySelection } from "../web/src/githubSelection";

describe("connection setup", () => {
  const connection = { id: "github", provider: "github", label: "GitHub orbit, 1 repository", canAsk: [] };
  const authorize = { provider: null, url: async () => "https://example.com" };

  it("only shows Connected for the bot with an explicit connection, even when the same account can authorize another bot", () => {
    expect(connectionState([], "github", {})).toEqual({
      action: "Connect", connected: false, installed: false, ended: false, detail: undefined, connection: undefined,
    });
    expect(connectionState([connection], "github", {})).toMatchObject({
      action: "Configure", connected: true, installed: true, detail: connection.label, connection,
    });
    expect(connectionState([{ ...connection, id: "other" }], "github")).toMatchObject({ installed: false, connected: false });
    expect(connectionState([], "google", {})).toMatchObject({ installed: false, connected: false });
  });

  it("distinguishes accounts that need consent, sign-in or resuming", () => {
    expect(connectionState([], "github", { authorize })).toMatchObject({ action: "Connect", connected: false, installed: false });
    expect(connectionState([{ ...connection, pending: true }], "github")).toMatchObject({ action: "Connect", installed: false });
    expect(connectionState([connection], "google")).toMatchObject({ action: "Connect", installed: false });
    expect(connectionState([connection], "github", { authorize })).toMatchObject({ action: "Sign in", installed: true, connected: false });
    expect(connectionState([{ ...connection, enabled: false }], "github", { authorize })).toMatchObject({ action: "Resume", connected: false });
  });

  it("asks to connect again what the provider ended, unless the owner paused it", () => {
    const google = { id: "google", provider: "google", label: "me@example.com, Gmail", canAsk: [], ended: true };
    expect(connectionState([google], "google")).toMatchObject({ action: "Reconnect", installed: true, connected: false, detail: "Access ended" });
    expect(connectionState([{ ...google, enabled: false }], "google")).toMatchObject({ action: "Resume", detail: "Paused" });
  });

  it("lets the bot configure a selected identity even before it has repository access", () => {
    expect(connectionState([], "github", { identity: "garden" })).toMatchObject({
      action: "Configure", connected: true, installed: true, detail: "Signed in as garden",
    });
    expect(connectionState([connection], "github", { identity: "new-user" })).toMatchObject({
      action: "Configure", connected: true, detail: "Signed in as new-user",
    });
    expect(connectionState([{ ...connection, enabled: false }], "github", { identity: "garden" })).toMatchObject({ action: "Resume", connected: false });
  });

  it("only resumes the matching bot, provider and callback shape during an authorization attempt", () => {
    const attempt = { bot: "garden", provider: "github", channel: "tab", expires: Date.now() + 60_000 };
    const callback = new URL("https://app.example.com/bots/garden/info?section=connections&github=77");
    expect(matchesReturn(attempt, callback)).toBe(true);
    expect(matchesReturn({ ...attempt, expires: 0 }, callback)).toBe(false);
    expect(matchesReturn({ ...attempt, bot: "desk" }, callback)).toBe(false);
    expect(matchesReturn({ ...attempt, provider: "google" }, callback)).toBe(false);
    expect(matchesReturn({ ...attempt, provider: null }, callback)).toBe(false);
    callback.searchParams.set("github", "");
    expect(matchesReturn(attempt, callback)).toBe(false);
    callback.searchParams.delete("github");
    expect(matchesReturn({ ...attempt, provider: null }, callback)).toBe(true);
    callback.searchParams.set("review", "request");
    expect(matchesReturn({ ...attempt, provider: null }, callback)).toBe(false);
  });
});

describe("repository access after reauthorization", () => {
  const repos = ["orbit", "sun", "moon", "sky"].map((name, id) => ({ id, slug: "team/" + name, private: true, access: "write" as const }));

  it("keeps draft edits, drops missing or renamed repositories and respects reduced permissions", () => {
    const draft = repositorySelection(77, repos, repos);
    draft.chosen.delete(0);
    draft.chosen.set(1, "read");
    const next = repositorySelection(77, [
      repos[0]!, repos[1]!, { ...repos[2]!, slug: "TEAM/Moon", access: "read" },
      { ...repos[3]!, slug: "team/moved" }, { ...repos[1]!, id: 5, slug: "team/new" },
    ], repos, draft);
    expect([...next.chosen]).toEqual([[1, "read"], [2, "read"]]);
    expect(repositorySelection(77, [], repos, draft).chosen.size).toBe(0);
    expect(repositorySelection(92, repos, [], draft).chosen.size).toBe(0);
  });
});
