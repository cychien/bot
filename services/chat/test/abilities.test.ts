/// <reference types="vite/client" />
// Abilities: the catalog this repository holds, installed on one bot by its owner like any other setting, versioned
// and undone, expanded into the bundle its box pulls, and Coding given to every bot made before abilities.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { catalog, parseManifest } from "../src/abilities";
import { summarize } from "../src/bucky";
import { parseChange, type Settings } from "../src/config";
import { Desk, desk } from "../src/desk";
import { Box, call, fakeWorld, reset, tick } from "./harness";

const CODING_INSTALL = {
  id: "coding",
  version: "2",
  skills: ["eng"],
  setup: [
    { id: "previews", install: ["python3", "services/sprites/remote.py", "preview"], remove: ["python3", "services/sprites/remote.py", "preview", "--remove"] },
    { id: "gh", install: ["python3", "abilities/coding/gh.py", "install"], remove: ["python3", "abilities/coding/gh.py", "uninstall"] },
  ],
};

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
  it("holds every manifest in abilities/, each valid and naming skit targets the library has", () => {
    const manifests = import.meta.glob("../../../abilities/*/ability.json", { eager: true, import: "default" });
    const library = Object.keys(import.meta.glob("../../../skills/*/*/SKILL.md", { query: "?raw" })).map((p) => p.split("/").slice(-3, -1));
    const targets = new Set(library.flat());
    expect(Object.keys(manifests)).toEqual(["../../../abilities/coding/ability.json"]);
    for (const value of Object.values(manifests)) {
      const manifest = parseManifest(value);
      expect(Array.isArray(manifest) ? manifest : []).toEqual([]);
      if (Array.isArray(manifest)) continue;
      expect(catalog().get(manifest.id)).toEqual(manifest);
      expect(manifest.skills.filter((t) => !targets.has(t))).toEqual([]);
    }
  });

  it("names every problem of a manifest that is not one", () => {
    expect(parseManifest({ id: "Coding", name: "", summary: "s", version: "1", skills: [], instructions: "", connectors: ["jira"], setup: [{ id: "x", install: "make" }], features: ["deploy"], ui: { actions: [{ id: "a", label: "A", where: "header", prompt: "p" }] }, panels: [] })).toEqual([
      "id: up to 40 lowercase letters, numbers, and dashes.",
      "name: up to 40 characters.",
      "skills: skit targets, such as eng or quick-feature.",
      "connectors: any of slack, github, google.",
      "setup: steps of {id, install, remove}, each command a list of words.",
      "features: any of land.",
      "ui: actions of {id, label, prompt}.",
      "Unknown fields: panels.",
    ]);
  });

  it("belongs to one bot: the shared scope takes no ability, and only a catalog ability installs", () => {
    expect(parseChange("*", install)).toBe("Only instructions and skills can be shared.");
    expect(parseChange("*", { op: "remove", kind: "ability", key: "coding" })).toBe("Abilities belong to one bot.");
    expect(parseChange("brew-site", { ...install, item: { ...install.item, key: "design" } })).toBe("There is no ability named design.");
    expect(parseChange("brew-site", install)).toEqual({ op: "put", item: { kind: "ability", key: "coding", body: { version: "2" } } });
  });
});

describe("installing an ability", () => {
  it("waits for the connector it needs, then adds its instructions and install to the bundle, and removing or undoing takes them off", async () => {
    await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    const start = await info();
    expect(start.abilities).toEqual([
      {
        id: "coding",
        name: "Coding",
        summary: "Works in the repositories you give it: plans, builds, tests, and opens pull requests that land on their own.",
        installed: null,
        latest: "2",
        blocked: "Coding needs GitHub. Add it to this bot first.",
        ui: catalog().get("coding")!.ui,
      },
    ]);
    expect(await change(install)).toEqual({ status: 400, body: { error: "Coding needs GitHub. Add it to this bot first." } });

    await giveGitHub();
    const added = await change(install);
    expect(added.status).toBe(200);
    expect(added.body.rev).toBeGreaterThan(start.rev);
    expect(added.body.abilities!.map((a) => [a.id, a.installed, a.blocked])).toEqual([["coding", "2", null]]);
    expect(added.body.history[0]).toMatchObject({ kind: "ability", key: "coding", added: true, author: "user" });
    const bundle = await pulled();
    expect(bundle.abilities).toEqual([CODING_INSTALL]);
    expect(bundle.instructions).toBe(catalog().get("coding")!.instructions);

    const removed = await change({ op: "remove", kind: "ability", key: "coding" });
    expect(removed.body.abilities!.map((a) => a.installed)).toEqual([null]);
    expect(await pulled()).toMatchObject({ instructions: "", abilities: [] });

    const undone = await change({ op: "undo", id: removed.body.history[0]!.id });
    expect(undone.body.abilities!.map((a) => a.installed)).toEqual(["2"]);
    expect((await pulled()).abilities).toEqual([CODING_INSTALL]);
  });

  it("reads by the ability's name in a change's title", () => {
    const change = { id: 9, kind: "ability" as const, key: "coding", body: { version: "1" }, before: null, undoes: null, pending: false };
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
    await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    await giveGitHub();
    await change(install);
    const rows = () => runInDurableObject(desk(env), (_, state) => state.storage.sql.exec("SELECT version, body, author FROM config_versions WHERE kind = 'ability' ORDER BY id").toArray());
    await runInDurableObject(desk(env), (_, state) => {
      state.storage.sql.exec("UPDATE config_versions SET body = '{\"version\":\"1\"}' WHERE kind = 'ability'");
      state.storage.sql.exec("INSERT INTO settings (key, value) VALUES ('library_given', '1')");
    });
    const before = (await pulled() as unknown as { rev: number }).rev;

    await runInDurableObject(desk(env), (_, state) => void new Desk(state, env));
    await runInDurableObject(desk(env), (_, state) => void new Desk(state, env));
    expect(await rows()).toEqual([
      { version: 1, body: '{"version":"1"}', author: "user" },
      { version: 2, body: '{"version":"2"}', author: "bucky" },
    ]);
    expect((await pulled() as unknown as { rev: number }).rev).toBe(before + 1);
    const { id, at, ...entry } = (await info()).history[0]!;
    expect(entry).toEqual({ kind: "ability", key: "coding", version: 2, removed: false, undoes: null, author: "bucky", fixed: true });
    expect(await change({ op: "undo", id })).toMatchObject({ status: 400, body: { error: "Coding runs its newest version. Remove it to take it off." } });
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
    expect(await given()).toEqual([{ key: "coding", body: '{"version":"2"}', author: "bucky" }]);
    expect((await pulled()).abilities).toEqual([CODING_INSTALL]);

    await change({ op: "remove", kind: "ability", key: "coding" });
    await runInDurableObject(desk(env), (_, state) => void new Desk(state, env));
    expect((await given()).map((r) => r.body)).toEqual(['{"version":"2"}', null]);
  });
});
