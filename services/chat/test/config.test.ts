// A bot's settings: versioned changes with Undo through the info route, the bundle its box pulls, the turn that waits
// for the box to hold the newest revision, and devices that only hear `info` events when they said they understand them.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bundle, parseChange, type Settings } from "../src/config";
import { Box, call, device, fakeWorld, reset, tick } from "./harness";

const SKILL = (description: string, body = "Do it.") => `---\nname: x\ndescription: ${description}\n---\n\n${body}\n`;

beforeEach(async () => {
  await reset();
  fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function info(scope: string): Promise<Settings> {
  const res = await call(`/v1/client/bots/${encodeURIComponent(scope)}/info`, { session: "cs_phone" });
  expect(res.status).toBe(200);
  return res.json();
}

async function change(scope: string, base: number, body: unknown, request: string = crypto.randomUUID()) {
  const res = await call(`/v1/client/bots/${encodeURIComponent(scope)}/info`, { session: "cs_phone", method: "POST", body: JSON.stringify({ request, base, change: body }) });
  return { status: res.status, body: (await res.json()) as Settings & { error?: string } };
}

const soul = (text: string) => ({ op: "put", item: { kind: "soul", key: "", body: { text } } });

describe("parseChange", () => {
  it("takes a skill's description from its SKILL.md and refuses one without", () => {
    expect(parseChange("brew-site", { op: "put", item: { kind: "skill", key: "weekly", body: { files: [{ path: "SKILL.md", text: SKILL("Sum up the week") }] } } })).toEqual({
      op: "put",
      item: { kind: "skill", key: "weekly", body: { description: "Sum up the week", files: [{ path: "SKILL.md", text: SKILL("Sum up the week") }] } },
    });
    expect(parseChange("brew-site", { op: "put", item: { kind: "skill", key: "weekly", body: { files: [{ path: "SKILL.md", text: "no frontmatter" }] } } })).toBe(
      "Add a description to the SKILL.md frontmatter.",
    );
    expect(parseChange("brew-site", { op: "put", item: { kind: "skill", key: "Weekly", body: { files: [] } } })).toBe("Use up to 40 lowercase letters, numbers and dashes for a skill name.");
    expect(parseChange("brew-site", { op: "put", item: { kind: "skill", key: "x", body: { files: [{ path: "../escape", text: "" }] } } })).toBe("Invalid skill file.");
  });

  it("shares only instructions and skills across the account", () => {
    expect(parseChange("*", soul("calm"))).toBe("Only instructions and skills can be shared.");
    expect(parseChange("*", { op: "put", item: { kind: "instructions", key: "", body: { text: "Be brief." } } })).toEqual({ op: "put", item: { kind: "instructions", key: "", body: { text: "Be brief." } } });
  });

  it("lets the bot's own skill win over a shared one of the same name", () => {
    const skill = (description: string) => ({ kind: "skill" as const, key: "report", body: { description, files: [] } });
    const shared = { scope: "*", rev: 3, synced: true, detail: null, history: [], runs: [], items: [skill("shared"), { kind: "instructions" as const, key: "" as const, body: { text: "Account rule." } }] };
    const own = { scope: "brew-site", rev: 5, synced: true, detail: null, history: [], runs: [], items: [{ kind: "profile" as const, key: "" as const, body: { name: "Brew", job: "Runs the site." } }, skill("own")] };
    expect(bundle(shared, own)).toEqual({ rev: 5, profile: { name: "Brew", job: "Runs the site." }, soul: "", instructions: "Runs the site.\n\nAccount rule.", skills: [{ name: "report", description: "own", files: [] }], abilities: [] });
  });

  it("gives the soul apart from the instructions, so every harness reads it first", () => {
    const shared = { scope: "*", rev: 3, synced: true, detail: null, history: [], runs: [], items: [{ kind: "instructions" as const, key: "" as const, body: { text: "Account rule." } }] };
    const own = { scope: "brew-site", rev: 5, synced: true, detail: null, history: [], runs: [], items: [{ kind: "soul" as const, key: "" as const, body: { text: "Calm and brief." } }, { kind: "instructions" as const, key: "" as const, body: { text: "Bot rule." } }] };
    const made = bundle(shared, own);
    expect(made.soul).toBe("Calm and brief.");
    expect(made.instructions).toBe("Account rule.\n\nBot rule.");
  });
});

describe("the info route", () => {
  it("versions every change, refuses a stale base, and undoes back to the previous body", async () => {
    await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    const start = await info("brew-site");
    expect(start.items).toEqual([{ kind: "profile", key: "", body: { name: "brew-site", job: "" } }]);
    expect(start.rev).toBe(0);

    const first = await change("brew-site", 0, soul("Warm and brief."));
    expect(first.status).toBe(200);
    const second = await change("brew-site", first.body.rev, soul("Formal."));
    expect(second.body.items.find((i) => i.kind === "soul")!.body).toEqual({ text: "Formal." });

    const stale = await change("brew-site", first.body.rev, soul("Lost."));
    expect(stale).toEqual({ status: 400, body: { error: "Settings changed on another device. Reload before saving." } });

    const latest = second.body.history[0]!;
    expect(latest).toMatchObject({ kind: "soul", version: 2, undoes: null, author: "user", removed: false });
    const undone = await change("brew-site", second.body.rev, { op: "undo", id: latest.id }, "undo-1");
    expect(undone.body.items.find((i) => i.kind === "soul")!.body).toEqual({ text: "Warm and brief." });
    const again = await change("brew-site", undone.body.rev, { op: "undo", id: latest.id }, "undo-2");
    expect(again.body.rev).toBe(undone.body.rev);
    expect(again.body.history.filter((v) => v.undoes === latest.id)).toHaveLength(1);

    const older = await change("brew-site", undone.body.rev, { op: "undo", id: first.body.history[0]!.id });
    expect(older.body.error).toBe("Only the latest version of this setting can be undone.");
  });

  it("retries a request id once, and renames the bot through its profile", async () => {
    await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    const profile = { op: "put", item: { kind: "profile", key: "", body: { name: "Brewer", job: "Keeps the blog." } } };
    const a = await change("brew-site", 0, profile, "same");
    const b = await change("brew-site", 0, profile, "same");
    expect(b.body.rev).toBe(a.body.rev);
    expect(b.body.history.filter((v) => v.kind === "profile")).toHaveLength(1);
    const phone = await device("cs_phone", null, ["info"]);
    const snapshot = phone.frames.find((f) => f.t === "snapshot")!;
    expect(snapshot.bots[0]).toMatchObject({ id: "brew-site", name: "Brewer", job: "Keeps the blog." });
  });

  it("serves the box its bundle with the account's shared settings, and refuses an unknown token", async () => {
    await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    const shared = await change("*", 0, { op: "put", item: { kind: "instructions", key: "", body: { text: "Answer in English." } } });
    expect(shared.status).toBe(200);
    const own = await info("brew-site");
    await change("brew-site", own.rev, { op: "put", item: { kind: "skill", key: "weekly", body: { files: [{ path: "SKILL.md", text: SKILL("Sum up the week") }] } } });
    const res = await call("/v1/box/config", { headers: { authorization: "Bearer bot-brew" }, origin: null });
    expect(res.status).toBe(200);
    const pulled = await res.json();
    expect(pulled).toEqual({
      rev: (await info("brew-site")).rev,
      profile: { name: "brew-site", job: "" },
      soul: "",
      instructions: "Answer in English.",
      skills: [{ name: "weekly", description: "Sum up the week", files: [{ path: "SKILL.md", text: SKILL("Sum up the week") }] }],
      abilities: [],
    });
    expect((await call("/v1/box/config", { headers: { authorization: "Bearer nope" }, origin: null })).status).toBe(401);
  });
});

describe("a change reaches the bot by its next turn", () => {
  it("holds the turn until the box says it holds the revision", async () => {
    const box = await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    const changed = await change("brew-site", 0, soul("Calm."));
    await tick(0);
    const rev = changed.body.rev;
    expect(box.received.filter((f) => f.t === "sync")).toEqual([{ t: "sync", rev }]);

    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", clientId: "c1", text: "hi" });
    expect(box.received.filter((f) => f.t === "turn")).toEqual([]);

    await box.send({ t: "synced", rev, ok: true, detail: null });
    await tick(0);
    expect(box.received.filter((f) => f.t === "turn").map((f) => f.t === "turn" && f.rev)).toEqual([rev]);
    expect((await info("brew-site")).synced).toBe(true);
  });

  it("moves past a revision the box holds that is newer than the Desk's, and runs the turn once the box takes it", async () => {
    const box = await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    const rev = (await change("brew-site", 0, soul("Calm."))).body.rev;
    await box.send({ t: "synced", rev: rev + 5, ok: true, detail: null });
    await tick(0);
    expect(box.received.filter((f) => f.t === "sync")).toEqual([{ t: "sync", rev }, { t: "sync", rev: rev + 6 }]);

    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", clientId: "c1", text: "hi" });
    await box.send({ t: "synced", rev: rev + 6, ok: true, detail: null });
    await tick(0);
    expect(box.received.filter((f) => f.t === "turn").map((f) => f.t === "turn" && f.rev)).toEqual([rev + 6]);
  });

  it("tells the owner an older box must update before it runs turns on new settings", async () => {
    const box = await Box.connect("bot-brew");
    await tick(0);
    await change("brew-site", 0, soul("Calm."));
    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", clientId: "c1", text: "hi" });
    expect(box.received.filter((f) => f.t === "turn" || f.t === "sync")).toEqual([]);
    const snapshot = phone.frames.find((f) => f.t === "snapshot")!;
    expect(snapshot.messages.map((m: { role: string; text: string }) => [m.role, m.text])).toEqual([["note", "Update the box to apply settings. Messages will wait until it reconnects."]]);
    expect(phone.lines("brew-site")).toEqual([["owner", "hi"]]);
  });
});

describe("devices hear only what they understand (A30)", () => {
  it("sends info events live and in catch-up only to a device that declared them", async () => {
    await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    const old = await device("cs_phone", null);
    const fresh = await device("cs_phone", null, ["info"]);
    const since = Math.max(...fresh.frames.filter((f) => f.t === "snapshot").map((f) => f.seq));
    await change("brew-site", 0, soul("Calm."));
    await tick(0);
    expect(old.events().filter((e) => e.kind === "info")).toEqual([]);
    expect(fresh.events().filter((e) => e.kind === "info").map((e) => e.bot)).toEqual(["brew-site"]);

    const oldLater = await device("cs_phone", since);
    const freshLater = await device("cs_phone", since, ["info"]);
    expect(oldLater.events().map((e) => e.kind)).not.toContain("info");
    expect(freshLater.events().map((e) => e.kind)).toContain("info");
  });
});
