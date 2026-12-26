// A bot's settings: versioned changes with Undo through the info route, the bundle its box pulls, the turn that waits
// for the box to hold the newest revision, and devices that only hear `info` events when they said they understand them.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComposerOffers } from "../src/abilities";
import { BOT_ROLE_LIMIT } from "../src/clientwire";
import { accountId, legacyIdentity } from "../../gateway/src/identity";
import { bundle, parseChange, type Settings } from "../src/config";
import { Desk, desk, deskOf } from "../src/desk";
import { Versions } from "../src/versions";
import { DEFAULT_SKILLS } from "../src/defaultSkills";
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

const role = (job: string) => ({ op: "put", item: { kind: "profile", key: "", body: { name: "brew-site", job } } });

describe("default shared skills", () => {
  const restart = () => runInDurableObject(desk(env), (_, state) => void new Desk(state, env));
  const defaults = DEFAULT_SKILLS.map(({ key, files }) => ({ name: key, files }));

  it("offers manual commands to new accounts and existing and future bots without an ability", async () => {
    const fresh = await deskOf(env, accountId("abcdefghijklmnop")).info("*");
    expect(fresh?.items.map(item => item.key)).toEqual(["create-skill", "reflect"]);
    for (const { name, files } of defaults) {
      expect(files[0]!.text).toContain(`name: ${name}\n`);
      expect(files[0]!.text).toMatch(/^disable-model-invocation: true$/m);
      expect(files[0]!.text).toContain("numbered steps in execution order");
      expect(files[1]).toEqual({ path: "agents/openai.yaml", text: "policy:\n  allow_implicit_invocation: false\n" });
    }
    const box = await Box.connect("bot-brew", { caps: ["config"] });
    await runInDurableObject(desk(env), (_, state) => {
      state.storage.sql.exec("INSERT INTO settings (key, value) VALUES ('coding_given', '1')");
    });
    await restart();
    await tick(0);
    const shared = await info("*");
    expect(shared.items).toEqual(fresh?.items);
    expect(box.received).toContainEqual({ t: "sync", rev: (await info("brew-site")).rev });
    await Box.connect("bot-seo", { project: "seo", sprite: "seo", url: "https://http--seo--default--bot-979.sprites.app", caps: ["config"] });
    for (const bot of ["brew-site", "seo"]) {
      expect(await desk(env).bundleFor(legacyIdentity(bot))).toMatchObject({ skills: defaults, abilities: [] });
    }
    await restart();
    expect(await info("*")).toEqual(shared);
  });

  it("upgrades an existing reflect while adding create-skill, and respects Undo", async () => {
    const old = [{ path: "SKILL.md", text: "---\nname: reflect\ndescription: Earlier guidance\n---\n" }];
    await runInDurableObject(desk(env), (_, state) => {
      new Versions(state.storage).syncSharedSkills([{ key: "reflect", files: old }], Date.now());
    });
    await restart();
    const updated = await info("*");
    expect(updated.items).toMatchObject(DEFAULT_SKILLS.map(({ key, files }) => ({ kind: "skill", key, body: { files } })));
    const edits = updated.history.filter(item => item.key === "reflect");
    expect(edits).toMatchObject([{ version: 2, author: "bucky" }, { version: 1, author: "bucky" }]);
    const undo = await change("*", updated.rev, { op: "undo", id: edits[0]!.id });
    expect(undo.status).toBe(200);
    await restart();
    expect((await info("*")).items.find(item => item.key === "reflect")).toMatchObject({ body: { files: old } });
  });

  it("offers invocable skills before the box reports, with bot settings overriding shared ones", async () => {
    await Box.connect("bot-brew", { caps: ["config"] });
    await restart();
    const offers = async () => (await call("/v1/client/bots/brew-site/composer", { session: "cs_phone" })).json<ComposerOffers>();
    const put = async (key: string, description: string, enabled = true) => {
      const files = [{ path: "SKILL.md", text: SKILL(description) }];
      const result = await change("brew-site", (await info("brew-site")).rev, { op: "put", item: { kind: "skill", key, body: { enabled, files } } });
      expect(result.status).toBe(200);
    };
    const shared = await offers();
    expect(shared.globalSkills?.sort()).toEqual(["create-skill", "reflect"]);
    expect(Object.keys(shared.skillDescriptions!).sort()).toEqual(["create-skill", "reflect"]);
    await put("weekly", "Sum up the week");
    await put("private", "Agent only\nuser-invocable: false");
    await put("reflect", "Custom reflection");
    await put("create-skill", "Paused", false);
    const overridden = await offers();
    expect(overridden.globalSkills ?? []).toEqual([]);
    expect(overridden.skillDescriptions).toEqual({
      weekly: "Sum up the week", private: null, reflect: "Custom reflection", "create-skill": null,
    });
    for (const key of ["reflect", "weekly"]) {
      const result = await change("brew-site", (await info("brew-site")).rev, { op: "remove", kind: "skill", key });
      expect(result.status).toBe(200);
    }
    const restored = await offers();
    expect(restored.globalSkills).toEqual(["reflect"]);
    expect(restored.skillDescriptions).toMatchObject({ reflect: shared.skillDescriptions!.reflect, weekly: null });
  });

  it.each(DEFAULT_SKILLS)("preserves user edits, overrides, pauses, removal and Undo for $key", async ({ key, files }) => {
    const skill = { kind: "skill", key };
    const custom = [{ path: "SKILL.md", text: files[0]!.text + "\nUse my template." }];
    const set = async (scope: string, body: object) => {
      const result = await change(scope, (await info(scope)).rev, { op: "put", item: { ...skill, body } });
      expect(result.status).toBe(200);
    };
    const pulled = async () => (await desk(env).bundleFor(legacyIdentity("brew-site")))!.skills.find(s => s.name === key);
    await restart();
    await set("*", { files: custom });
    await restart();
    await Box.connect("bot-brew", { caps: ["config"] });
    expect(await pulled()).toMatchObject({ files: custom });
    await set("*", { files: custom, enabled: false });
    await restart();
    expect(await pulled()).toBeUndefined();
    await set("brew-site", { files });
    await restart();
    expect(await pulled()).toMatchObject({ files });
    const removed = await change("*", (await info("*")).rev, { op: "remove", ...skill });
    await restart();
    expect((await info("*")).items.map(item => item.key)).toEqual(defaults.map(s => s.name).filter(name => name !== key));
    const undo = await change("*", removed.body.rev, { op: "undo", id: removed.body.history[0]!.id });
    expect(undo.body.items.find(item => item.key === key)).toMatchObject({ ...skill, body: { files: custom, enabled: false } });
  });
});

describe("parseChange", () => {
  it("validates memory entries and never accepts a shared memory", () => {
    const put = (key: unknown, title: unknown, text: unknown) => ({ op: "put", item: { kind: "memory", key, body: { title, text } } });
    expect(parseChange("brew", put("language", " Language ", " 中文 "))).toEqual(put("language", "Language", "中文"));
    for (const bad of [
      put("../x", "Title", "Text"), put("a", "", "Text"), put("a", "First\nSecond", "Text"),
      put("a", "a".repeat(81), "Text"), put("a", "Title", 42), put("a", "Title", "   "), put("a", "Title", "a".repeat(1001)),
    ]) expect(typeof parseChange("brew", bad)).toBe("string");
    expect(typeof parseChange("*", put("a", "Title", "Text"))).toBe("string");
    expect(typeof parseChange("*", { op: "remove", kind: "memory", key: "a" })).toBe("string");
  });

  it("keeps memories bot-local and encodes multiline content as data", () => {
    const memory = (text: string) => ({ kind: "memory" as const, key: "notes", body: { title: "Notes", text } });
    const note = memory('Line 1\n## Header\n"Line 2"');
    const result = bundle({ items: [memory("other")] }, { scope: "brew", rev: 1, items: [note] });
    expect(result.instructions).not.toContain("other");
    expect(JSON.parse(result.instructions.split("\n").at(-1)!)).toEqual([{ key: note.key, ...note.body }]);
  });

  it("bounds the directory of reference memories without clipping a preference or accepting unknown recall modes", () => {
    const references = Array.from({ length: 60 }, (_, i) => ({
      kind: "memory" as const, key: "office-" + i, body: { title: "Regional office " + i, text: "Meeting room " + i, recall: "search" as const },
    }));
    const own = { scope: "brew", rev: 1, items: [...references, { kind: "memory" as const, key: "tone", body: { title: "Tone", text: "Be concise" } }] };
    const { instructions } = bundle({ items: [] }, own, true);
    expect(instructions).toContain("60 additional reference memories");
    expect(instructions).toContain("Be concise");
    expect(instructions).not.toMatch(/Meeting room|Regional office/);
    expect(bundle({ items: [] }, own).instructions).toContain("Meeting room 59");
    expect(typeof parseChange("brew", { op: "put", item: { ...references[0], body: { ...references[0]!.body, recall: "never" } } })).toBe("string");
  });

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

  it("shares only the role and skills across the account", () => {
    expect(parseChange("*", role("calm"))).toBe("Only the role and skills can be shared.");
    expect(parseChange("*", { op: "put", item: { kind: "role", key: "", body: { text: "Be brief." } } })).toEqual({ op: "put", item: { kind: "role", key: "", body: { text: "Be brief." } } });
  });

  it("lets the bot's own skill win over a shared one of the same name", () => {
    const skill = (description: string) => ({ kind: "skill" as const, key: "report", body: { description, files: [] } });
    const shared = { scope: "*", rev: 3, synced: true, detail: null, history: [], runs: [], items: [skill("shared"), { kind: "role" as const, key: "" as const, body: { text: "Account rule." } }] };
    const own = { scope: "brew-site", rev: 5, synced: true, detail: null, history: [], runs: [], items: [{ kind: "profile" as const, key: "" as const, body: { name: "Brew", job: "Runs the site." } }, skill("own")] };
    expect(bundle(shared, own)).toEqual({ rev: 5, profile: { name: "Brew", job: "Runs the site." }, instructions: "Runs the site.\n\nAccount rule.", skills: [{ name: "report", description: "own", files: [] }], abilities: [] });
  });

  it("accepts one full role in the profile and rejects separate bot settings", () => {
    for (const kind of ["soul", "instructions", "role"]) {
      expect(parseChange("brew-site", { op: "put", item: { kind, key: "", body: { text: "Calm." } } })).toBe("Unknown setting.");
    }
    const full = role("a".repeat(BOT_ROLE_LIMIT));
    expect(parseChange("brew-site", full)).toEqual(full);
    expect(parseChange("brew-site", role("a".repeat(BOT_ROLE_LIMIT + 1)))).toMatch(/role/);
  });
});

it("bounds the active memory context on save and Undo without evicting a fact", async () => {
  await Box.connect("bot-brew", { caps: ["config"] });
  const put = (key: string) => ({ op: "put", item: { kind: "memory", key, body: { title: "Large", text: "\\".repeat(1000) } } });
  let view = await info("brew-site");
  for (let i = 0; i < 7; i++) view = (await change("brew-site", view.rev, put("entry-" + i))).body;
  const full = await change("brew-site", view.rev, put("new"));
  expect(full.body.error).toMatch(/Memory is full/);
  const entry = put("reference").item;
  const reference = await change("brew-site", view.rev, { op: "put", item: { ...entry, body: { ...entry.body, recall: "search" } } });
  expect(reference.body.error).toMatch(/Memory is full/);
  const removed = await change("brew-site", view.rev, { op: "remove", kind: "memory", key: "entry-0" });
  const replacement = await change("brew-site", removed.body.rev, put("new"));
  expect(replacement.status).toBe(200);
  const restored = await change("brew-site", replacement.body.rev, { op: "undo", id: removed.body.history[0]!.id });
  expect(restored.body.error).toMatch(/Memory is full/);
  expect((await info("brew-site")).items).toEqual(replacement.body.items);
});

describe("upgrading to a single role", () => {
  async function upgrade(rows: [string, string, number, unknown][]) {
    await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    await runInDurableObject(desk(env), (_, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('coding_given', '1')");
      sql.exec("UPDATE projects SET job = 'Original.', rev = ?, synced_rev = ? WHERE name = 'brew-site'", rows.length, rows.length);
      for (const [index, [scope, kind, version, body]] of rows.entries()) {
        sql.exec(
          "INSERT INTO config_versions(id, scope, kind, key, version, body, author, state, at) VALUES (?, ?, ?, '', ?, ?, 'user', 'applied', ?)",
          index + 1, scope, kind, version, body === null ? null : JSON.stringify(body), Date.now(),
        );
      }
      new Desk(state, env);
    });
    return info("brew-site");
  }

  it("replays interleaved edits, preserves Undo and keeps the account role separate across restarts", async () => {
    const merged = await upgrade([
      ["*", "instructions", 1, { text: "Account rule." }],
      ["brew-site", "soul", 1, { text: "Brief." }],
      ["brew-site", "profile", 0, { name: "brew-site", job: "Original." }],
      ["brew-site", "profile", 1, { name: "brew-site", job: "Manage my inbox." }],
      ["brew-site", "instructions", 1, { text: "Ask first." }],
      ["brew-site", "soul", 2, { text: "Friendly." }],
    ]);
    const job = "Manage my inbox.\n\nFriendly.\n\nAsk first.";
    expect(merged.items).toEqual([role(job).item]);
    expect(merged.history.map((v) => [v.kind, v.id, v.version])).toEqual([["profile", 6, 4], ["profile", 5, 3], ["profile", 4, 2], ["profile", 2, 1]]);
    expect(merged.rev).toBeGreaterThan(6);
    expect(merged.synced).toBe(false);
    expect((await info("*")).items).toMatchObject([{ kind: "role", key: "", body: { text: "Account rule." } }, { kind: "skill", key: "create-skill" }, { kind: "skill", key: "reflect" }]);
    const pulled = await call("/v1/box/config", { headers: { authorization: "Bearer bot-brew" }, origin: null });
    expect(await pulled.json()).toMatchObject({ instructions: `${job}\n\nAccount rule.`, rev: merged.rev });
    await runInDurableObject(desk(env), (_, state) => void new Desk(state, env));
    expect(await info("brew-site")).toEqual(merged);
    const undone = await change("brew-site", merged.rev, { op: "undo", id: 6 });
    expect(undone.body.items).toEqual([role("Manage my inbox.\n\nBrief.\n\nAsk first.").item]);
    const cleared = await change("brew-site", undone.body.rev, role(""));
    expect(cleared.body.items).toEqual([role("").item]);
  });

  it("keeps the original profile when only the old text fields changed, skipping duplicates and removed text", async () => {
    const merged = await upgrade([
      ["brew-site", "soul", 1, { text: " Original. " }],
      ["brew-site", "instructions", 1, { text: "Retired." }],
      ["brew-site", "instructions", 2, null],
    ]);
    expect(merged.items).toEqual([role("Original.").item]);
    const undone = await change("brew-site", merged.rev, { op: "undo", id: merged.history[0]!.id });
    expect(undone.body.items).toEqual([role("Original.\n\nRetired.").item]);
  });
});

describe("the info route", () => {
  it("tracks a shared specialty as a profile edit and preserves it across role-only edits and undo", async () => {
    await Box.connect("bot-brew", { caps: ["config"] });
    const set = (specialty: string) => ({ op: "put", item: { kind: "profile", key: "", body: { name: "brew-site", job: "", specialty } } });
    const first = await change("brew-site", 0, set("Lead generation"));
    expect(first.body.history[0]?.roleOnly).toBeUndefined();
    const second = await change("brew-site", first.body.rev, role("Internal rules"));
    expect(second.body.history[0]?.roleOnly).toBe(true);
    expect(second.body.items[0]?.body).toMatchObject({ specialty: "Lead generation", job: "Internal rules" });
    const cleared = await change("brew-site", second.body.rev, set(""));
    expect(cleared.body.items[0]?.body).toMatchObject({ specialty: "" });
    const undone = await change("brew-site", cleared.body.rev, { op: "undo", id: cleared.body.history[0]!.id });
    expect(undone.body.items[0]?.body).toMatchObject({ specialty: "Lead generation", job: "Internal rules" });
  });

  it("versions every change, refuses a stale base, and undoes back to the previous body", async () => {
    await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    const start = await info("brew-site");
    expect(start.items).toEqual([{ kind: "profile", key: "", body: { name: "brew-site", job: "" } }]);
    expect(start.rev).toBe(0);

    const first = await change("brew-site", 0, role("Warm and brief."));
    expect(first.status).toBe(200);
    const second = await change("brew-site", first.body.rev, role("Formal."));
    expect(second.body.items.find((i) => i.kind === "profile")!.body).toEqual({ name: "brew-site", job: "Formal." });

    const stale = await change("brew-site", first.body.rev, role("Lost."));
    expect(stale).toEqual({ status: 400, body: { error: "Settings changed on another device. Reload before saving." } });

    const latest = second.body.history[0]!;
    expect(latest).toMatchObject({ kind: "profile", roleOnly: true, version: 2, undoes: null, author: "user", removed: false });
    const undone = await change("brew-site", second.body.rev, { op: "undo", id: latest.id }, "undo-1");
    expect(undone.body.items.find((i) => i.kind === "profile")!.body).toEqual({ name: "brew-site", job: "Warm and brief." });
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

  it("applies global AGENTS.md to existing and future bots alongside their own roles", async () => {
    const brew = await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    const own = await change("brew-site", (await info("brew-site")).rev, role("Manage the site."));
    expect(own.status).toBe(200);
    const save = async (text: string) => {
      const saved = await change("*", (await info("*")).rev, { op: "put", item: { kind: "role", key: "", body: { text } } });
      expect(saved.status).toBe(200);
    };
    const instructions = async (token: string) => {
      const res = await call("/v1/box/config", { headers: { authorization: `Bearer ${token}` }, origin: null });
      expect(res.status).toBe(200);
      return (await res.json<{ instructions: string }>()).instructions;
    };

    await save("Be brief.");
    const seo = await Box.connect("bot-seo", { project: "seo", sprite: "seo", url: "https://http--seo--default--bot-979.sprites.app", caps: ["config"] });
    await tick(0);
    expect(await instructions("bot-brew")).toBe("Manage the site.\n\nBe brief.");
    expect(await instructions("bot-seo")).toBe("Be brief.");

    await save("Ask first.");
    await tick(0);
    expect(brew.received).toContainEqual({ t: "sync", rev: (await info("brew-site")).rev });
    expect(seo.received).toContainEqual({ t: "sync", rev: (await info("seo")).rev });
    expect(await instructions("bot-brew")).toBe("Manage the site.\n\nAsk first.");
    expect(await instructions("bot-seo")).toBe("Ask first.");
  });

  it("serves the box its bundle with the account's shared settings, and refuses an unknown token", async () => {
    await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    const shared = await change("*", 0, { op: "put", item: { kind: "role", key: "", body: { text: "Answer in English." } } });
    expect(shared.status).toBe(200);
    const own = await info("brew-site");
    await change("brew-site", own.rev, { op: "put", item: { kind: "skill", key: "weekly", body: { files: [{ path: "SKILL.md", text: SKILL("Sum up the week") }] } } });
    const res = await call("/v1/box/config", { headers: { authorization: "Bearer bot-brew" }, origin: null });
    expect(res.status).toBe(200);
    const pulled = await res.json();
    expect(pulled).toEqual({
      rev: (await info("brew-site")).rev,
      profile: { name: "brew-site", job: "" },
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
    const changed = await change("brew-site", 0, role("Calm."));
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
    const rev = (await change("brew-site", 0, role("Calm."))).body.rev;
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
    await change("brew-site", 0, role("Calm."));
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
    await change("brew-site", 0, role("Calm."));
    await tick(0);
    expect(old.events().filter((e) => e.kind === "info")).toEqual([]);
    expect(fresh.events().filter((e) => e.kind === "info").map((e) => e.bot)).toEqual(["brew-site"]);

    const oldLater = await device("cs_phone", since);
    const freshLater = await device("cs_phone", since, ["info"]);
    expect(oldLater.events().map((e) => e.kind)).not.toContain("info");
    expect(freshLater.events().map((e) => e.kind)).toContain("info");
  });
});
