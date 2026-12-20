/// <reference types="vite/client" />
// Abilities: the catalog this repository holds, installed on one bot by its owner like any other setting, versioned
// and undone, expanded into the bundle its box pulls, and Coding given to every bot made before abilities.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { catalog, installOf } from "../src/abilities";
import { checkManifest } from "../src/abilityCheck";
import { summarize } from "../src/bucky";
import { parseChange, type Settings } from "../src/config";
import { Desk, desk } from "../src/desk";
import { Box, call, fakeWorld, reset, tick } from "./harness";

const CODING_INSTALL = installOf(catalog().get("coding")!);

const CODING_VIEW = {
  id: "coding",
  name: "Coding",
  summary: "Builds, fixes, and ships changes in your repositories.",
  installed: null,
  latest: "3.1.0",
  needs: [{ connector: "github", why: "The bot reads your code there and opens a pull request for every change; you approve one as yourself." }],
  actions: [
    { id: "feature", label: "Build a feature", where: ["composer"], do: { skill: "feature" } },
    { id: "quick", label: "Quick change", where: ["composer"], do: { skill: "quick-feature" } },
    { id: "bug", label: "Fix a bug", where: ["composer"], do: { skill: "bug-fix" } },
    { id: "land", label: "Open a pull request", where: ["composer"], do: { compose: "Land the work in this conversation: commit it on its own branch and open its pull request with the land skill." } },
    { id: "review", label: "What needs my review?", where: ["composer", "menu"], do: { compose: "List the changes waiting for my review, one line each: what it changes and why it waits." } },
  ],
  skills: [
    { name: "feature", label: "Build a feature", hint: "Something new, planned, built, and tested end to end", ask: "What should it do?" },
    { name: "plan-feature", label: "Plan a big feature", hint: "A spec and phases before any code", ask: "What do you want to build?" },
    { name: "quick-feature", label: "Quick change", hint: "A small edit, done fast", ask: "What should change?" },
    { name: "bug-fix", label: "Fix a bug", hint: "Reproduce it, find the cause, fix it", ask: "What goes wrong?" },
    { name: "architect", label: "Design the structure", hint: "Types and modules before building", ask: null },
    { name: "make-preview", label: "Set up previews", hint: "", ask: null },
  ],
  uses: catalog().get("coding")!.skills.map((s) => ({ use: s.use, invoke: s.invoke ?? null })),
  config: null,
  setup: null,
};

/** A small valid manifest to break one part of at a time. */
const minimal = () => ({
  format: 1,
  id: "notes",
  version: "1.0.0",
  name: "Notes",
  summary: "Keeps notes.",
  requires: { connectors: [{ id: "slack", why: "To read the channel." }] },
  config: { channel: { type: "text", title: "Channel" } },
  setup: [{ id: "slack", kind: "connect", connector: "slack", title: "Connect Slack", why: "To read it." }],
  targets: {},
  skills: [{ use: "teach", invoke: "manual" }],
  commands: { list: { run: ["python3", "list.py"] } },
  actions: [] as unknown[],
  cards: {} as Record<string, unknown>,
});

beforeEach(async () => {
  await reset();
  fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function info(): Promise<Settings> {
  return (await call("/v1/client/bots/brew-site/info", { session: "cs_phone" })).json();
}

async function change(body: unknown) {
  const base = (await info()).rev;
  const res = await call("/v1/client/bots/brew-site/info", { session: "cs_phone", method: "POST", body: JSON.stringify({ request: crypto.randomUUID(), base, change: body }) });
  return { status: res.status, body: (await res.json()) as Settings & { error?: string } };
}

async function pulled() {
  return (await call("/v1/box/config", { headers: { authorization: "Bearer bot-brew" }, origin: null })).json() as Promise<{ instructions: string; abilities: unknown[] }>;
}

async function giveGitHub() {
  await runInDurableObject(desk(env), (_, state) => {
    state.storage.sql.exec("INSERT INTO connections (bot, id, provider, label, at) VALUES ('brew-site', 'github', 'github', 'cychien', 0)");
  });
}

const install = { op: "put", item: { kind: "ability", key: "coding", body: {} } };

describe("the catalog", () => {
  it("holds every package in abilities/, each passing the check, and naming only skills and bundles the library has", () => {
    const manifests = import.meta.glob("../../../abilities/*/ability.json", { eager: true, import: "default" });
    const library = Object.keys(import.meta.glob("../../../skills/*/*/SKILL.md", { query: "?raw" })).map((p) => p.split("/").slice(-3, -1));
    const known = new Set(library.flat());
    expect(Object.keys(manifests).sort()).toEqual([...catalog().keys()].map((id) => `../../../abilities/${id}/ability.json`).sort());
    for (const value of Object.values(manifests)) {
      expect(checkManifest(value)).toEqual([]);
      const manifest = value as { id: string; skills: { use: string }[] };
      expect(catalog().get(manifest.id)).toEqual(manifest);
      expect(manifest.skills.map((s) => s.use).filter((use) => !known.has(use))).toEqual([]);
    }
  });

  it("names the shape a manifest breaks, from the spec's schema", () => {
    expect(checkManifest({ ...minimal(), id: "Notes" })).toEqual(["id: String does not match pattern."]);
    expect(checkManifest({ ...minimal(), panels: [] })).toEqual(["panels: not a field here; remove it"]);
    expect(checkManifest({ ...minimal(), setup: [{ id: "s", kind: "connect", title: "S", why: "w" }] })).toContain("setup.0: Instance does not have required property \"connector\".");
  });

  it("names every part a manifest refers to but lacks", () => {
    const m = minimal();
    m.setup.push(
      { id: "fill", kind: "form", fields: ["nope"], title: "Fill", why: "w" } as never,
      { id: "run", kind: "command", command: "missing", title: "Run", why: "w" } as never,
      { id: "each", kind: "agent", per: "repo", prompt: "p", check: "list", title: "Each", why: "w" } as never,
      { id: "gh", kind: "connect", connector: "github", title: "GitHub", why: "w" } as never,
    );
    m.commands = { list: { run: ["python3", "list.py", "{repo}", "x{y}"] } } as never;
    m.actions = [{ id: "a", label: "A", where: ["composer"], do: { skill: "nope" } }, { id: "b", label: "B", where: ["menu"], do: { compose: "Hi {secret.x}" } }];
    expect(checkManifest(m)).toEqual([
      "setup[1] (fill): no config field \"nope\"",
      "setup[2] (run): no command \"missing\"; declare it under commands",
      "setup[3] (each): no target \"repo\"; declare it under targets",
      "setup[3] (each) check: command \"list\" runs once per target, so it must declare the parameter \"repo\"",
      "setup[4] (gh): github is not in requires.connectors",
      "commands.list: {repo} is not a declared parameter",
      "commands.list: \"x{y}\" puts a parameter inside other text; a parameter must be a whole word",
      "actions[0] (a): \"nope\" is not a manual skill of this ability",
      "actions[1] (b): {secret.x} must start at data, config, or card",
    ]);
  });

  it("checks a card's view: its elements, the state it reads, and the outcomes it closes with", () => {
    const m = minimal();
    m.cards = {
      done: {
        title: "Done",
        data: { title: { type: "text" } },
        outcomes: ["ok"],
        view: {
          root: "card",
          elements: {
            card: { type: "Stack", props: {}, children: ["head", "gone"] },
            head: { type: "Heading", props: { text: { $state: "/secrets/key" } } },
            yes: { type: "Button", props: { label: "Yes" }, on: { press: { action: "bucky.resolve", params: { resolve: "maybe" } } } },
            undo: { type: "Button", props: { label: "Undo" }, on: { press: { action: "bucky.undo", params: { undo: 1 } } } },
          },
        },
      },
      file: { title: "File", data: {}, view: "views/file.json" },
    };
    expect(checkManifest(m)).toEqual([
      "cards.done.view.elements.card: child \"gone\" is not an element",
      "cards.done.view.elements.head: /secrets/key must start at /data, /config, /card, /result, /ui",
      "cards.done.view.elements.yes.on.press: resolve \"maybe\" is not an outcome of its card",
      "cards.done.view.elements.undo.on.press: only Bucky's own ability may undo a change to the settings",
      "cards.file.view: views/file.json is not in the package",
    ]);
  });

  it("belongs to one bot: the shared scope takes no ability, and only a catalog ability installs", () => {
    expect(parseChange("*", install)).toBe("Only the role and skills can be shared.");
    expect(parseChange("*", { op: "remove", kind: "ability", key: "coding" })).toBe("Abilities belong to one bot.");
    expect(parseChange("brew-site", { ...install, item: { ...install.item, key: "design" } })).toBe("There is no ability named design.");
    expect(parseChange("brew-site", install)).toEqual({ op: "put", item: { kind: "ability", key: "coding", body: { version: "3.1.0" } } });
  });
});

describe("installing an ability", () => {
  it("installs before the connector it needs is there, adds its instructions and install to the bundle, and removing or undoing takes them off", async () => {
    await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    const start = await info();
    expect(start.abilities).toEqual([CODING_VIEW]);

    const added = await change(install);
    expect(added.status).toBe(200);
    expect(added.body.rev).toBeGreaterThan(start.rev);
    expect(added.body.abilities!.map((a) => [a.id, a.installed, a.setup!.steps[0]!.rows[0]!.state])).toEqual([["coding", "3.1.0", "todo"]]);
    expect(added.body.history[0]).toMatchObject({ kind: "ability", key: "coding", added: true, author: "user" });
    const bundle = await pulled();
    expect(bundle.abilities).toEqual([CODING_INSTALL]);
    expect(CODING_INSTALL.skills.map(s => s.use)).not.toContain("skill-master");
    expect(bundle.instructions).toBe(catalog().get("coding")!.instructions);

    const removed = await change({ op: "remove", kind: "ability", key: "coding" });
    expect(removed.body.abilities!.map((a) => a.installed)).toEqual([null]);
    expect(await pulled()).toMatchObject({ instructions: "", abilities: [] });

    const undone = await change({ op: "undo", id: removed.body.history[0]!.id });
    expect(undone.body.abilities!.map((a) => a.installed)).toEqual(["3.1.0"]);
    expect((await pulled()).abilities).toEqual([CODING_INSTALL]);
  });

  it("reads by the ability's name in a change's title", () => {
    const change = { id: 9, kind: "ability" as const, key: "coding", body: { version: "1" }, before: null, undoes: null };
    expect(summarize(change)).toEqual({ title: "Added the Coding ability", detail: "Version 1" });
    expect(summarize({ ...change, body: null, before: { version: "1" } }).title).toBe("Removed the Coding ability");
  });

  it("is the owner's alone: the bot cannot undo one", async () => {
    await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    await giveGitHub();
    const added = await change(install);
    const outcome = await runInDurableObject(desk(env), (instance: Desk) => instance.configure("brew-site", "bot-undo", { op: "undo", id: added.body.history[0]!.id }, "bot"));
    expect(outcome).toEqual({ error: "Only the owner adds or removes abilities." });
  });
});

describe("a release that changes an ability", () => {
  it("moves each bot that has it to the new version once, so its box pulls a new revision and applies it", async () => {
    await runInDurableObject(desk(env), (_, state) => void new Desk(state, env));
    await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    await giveGitHub();
    await change(install);
    const rows = () => runInDurableObject(desk(env), (_, state) => state.storage.sql.exec("SELECT version, body, author FROM config_versions WHERE kind = 'ability' ORDER BY id").toArray());
    await runInDurableObject(desk(env), (_, state) => {
      state.storage.sql.exec("UPDATE config_versions SET body = '{\"version\":\"1\"}' WHERE kind = 'ability'");
    });
    const before = (await pulled() as unknown as { rev: number }).rev;

    await runInDurableObject(desk(env), (_, state) => void new Desk(state, env));
    await runInDurableObject(desk(env), (_, state) => void new Desk(state, env));
    expect(await rows()).toEqual([
      { version: 1, body: '{"version":"1"}', author: "user" },
      { version: 2, body: '{"version":"3.1.0"}', author: "bucky" },
    ]);
    expect((await pulled() as unknown as { rev: number }).rev).toBe(before + 1);
    const { id, at, ...entry } = (await info()).history[0]!;
    expect(entry).toEqual({ kind: "ability", key: "coding", version: 2, removed: false, undoes: null, author: "bucky", fixed: true });
    expect(await change({ op: "undo", id })).toMatchObject({ status: 400, body: { error: "Coding runs its newest version. Remove it to take it off." } });
  });
});

describe("retiring inline packages", () => {
  it("keeps history but removes the scheduled jobs, invalidates pending packages and refuses Undo", async () => {
    await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    const old = { version: "1", package: { items: [{ kind: "automation", key: "old-daily" }], instructions: "retired" } };
    await runInDurableObject(desk(env), (_, state) => {
      const sql = state.storage.sql;
      sql.exec("DELETE FROM settings WHERE key = 'catalog_only'");
      sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('coding_given', '1')");
      sql.exec("INSERT INTO config_versions(scope,kind,key,version,body,author,state,at) VALUES ('brew-site','ability','old',1,?,'bot','applied',0),('brew-site','ability','old',-1,?,'bot','pending',1)", JSON.stringify(old), JSON.stringify(old));
      sql.exec("INSERT INTO automations(bot,id,body,trigger_on,enabled,next_due) VALUES ('brew-site','old-daily','{}','schedule',1,1234)");
      new Desk(state, env);
      new Desk(state, env);
      expect(sql.exec("SELECT state FROM config_versions WHERE key = 'old' ORDER BY id").toArray().map((r) => r.state)).toEqual(["applied", "superseded", "applied"]);
    });
    const settings = await info();
    expect(settings.runs).toEqual([]);
    expect(settings.items.some((i) => i.kind === "ability")).toBe(false);
    expect(settings.history[0]).toMatchObject({ removed: true, fixed: true });
    expect(await pulled()).toMatchObject({ abilities: [], instructions: "" });
    expect((await change({ op: "undo", id: settings.history[0]!.id })).status).toBe(400);
  });
});

describe("bots made before abilities", () => {
  it("each get Coding once, with no connector check, so land work keeps reaching them", async () => {
    await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    expect((await pulled()).abilities).toEqual([]);
    const given = () => runInDurableObject(desk(env), (_, state) => state.storage.sql.exec("SELECT key, body, author FROM config_versions WHERE kind = 'ability'").toArray());
    await runInDurableObject(desk(env), (_, state) => {
      expect(state.storage.sql.exec("SELECT 1 FROM settings WHERE key = 'coding_given'").toArray()).toEqual([]);
      new Desk(state, env);
    });
    expect(await given()).toEqual([{ key: "coding", body: '{"version":"3.1.0"}', author: "bucky" }]);
    expect((await pulled()).abilities).toEqual([CODING_INSTALL]);

    await change({ op: "remove", kind: "ability", key: "coding" });
    await runInDurableObject(desk(env), (_, state) => void new Desk(state, env));
    expect((await given()).map((r) => r.body)).toEqual(['{"version":"3.1.0"}', null]);
  });
});
