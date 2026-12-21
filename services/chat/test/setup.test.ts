import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "../src/config";
import { Desk, desk } from "../src/desk";
import type { SetupReport } from "../src/wire";
import { Box, call, fakeWorld, reset, rows, tick } from "./harness";

beforeEach(async () => {
  await reset();
  fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const CAPS = ["config", "setup"];

async function info(): Promise<Settings> {
  return (await call("/v1/client/bots/brew-site/info", { session: "cs_phone" })).json();
}

async function change(body: unknown) {
  const base = (await info()).rev;
  const res = await call("/v1/client/bots/brew-site/info", { session: "cs_phone", method: "POST", body: JSON.stringify({ request: crypto.randomUUID(), base, change: body }) });
  return { status: res.status, body: (await res.json()) as Settings & { error?: string } };
}

const install = (config?: Record<string, unknown>) => change({ op: "put", item: { kind: "ability", key: "coding", body: config ? { config } : {} } });

async function ask(run: boolean, target?: string) {
  return call("/v1/client/bots/brew-site/abilities/coding/setup", { session: "cs_phone", method: "POST", body: JSON.stringify({ run, ...(target ? { target } : {}) }) });
}

/** The bot gets GitHub, and the owner is signed in to it as themselves unless `asOwner` is false. */
async function giveGitHub(asOwner = true) {
  await runInDurableObject(desk(env), async (instance: Desk, state) => {
    state.storage.sql.exec("INSERT INTO connections (bot, id, provider, label, at) VALUES ('brew-site', 'github', 'github', 'cychien', 0)");
    if (asOwner) await instance.ownerSignedIn("github", "cychien");
  });
}

const coding = async () => (await info()).abilities!.find((a) => a.id === "coding")!;
const states = async () => (await coding()).setup!.steps.map((s) => [s.id, s.rows.map((r) => [r.label, r.state])]);

const REPORT = (at: number, repos: string[], rowsBy: Record<string, string>): SetupReport => ({
  at,
  targets: { repo: repos.map((r) => ({ id: `/home/sprite/${r}`, label: `cychien/${r}` })) },
  rows: [
    { step: "gh", target: null, state: "done", detail: null },
    ...repos.flatMap((r) => [
      { step: "gate", target: `/home/sprite/${r}`, state: (rowsBy[r] ?? "todo") as "todo", detail: null },
      { step: "previews", target: `/home/sprite/${r}`, state: "waiting" as const, detail: null },
    ]),
  ],
});

it("allows the owner to check and enable a repository only on a bot with Coding", async () => {
  const check = (plan: unknown) => call("/v1/client/bots/brew-site/github/coding", {
    session: "cs_phone", method: "POST", body: JSON.stringify({ repo: "cychien/garden", id: 501, plan }),
  });
  await Box.connect("bot-brew", { caps: CAPS });
  await tick(0);
  await giveGitHub();
  expect((await check(null)).status).toBe(400);
  await install();
  const plan = { state: "enable", branch: "main", protect: true, settings: true };
  expect(await (await check(null)).json()).toEqual(plan);
  expect((await check({ state: "enable" })).status).toBe(400);
  expect(await (await check(plan)).json()).toEqual({ state: "ready" });
});

describe("the setup report", () => {
  it("asks for the connector and the owner's own sign-in, judges the form from the config, and shows the machine's steps unchecked until it reports", async () => {
    await Box.connect("bot-brew", { caps: CAPS });
    await tick(0);
    await install();
    expect(await states()).toEqual([
      ["github", [[null, "todo"]]],
      ["review", [[null, "done"]]],
      ["gh", [[null, "waiting"]]],
      ["gate", []],
      ["previews", []],
    ]);
    expect((await coding()).setup!.ready).toBe(false);

    await giveGitHub(false);
    const waiting = (await coding()).setup!.steps[0]!.rows[0]!;
    expect([waiting.state, waiting.detail]).toEqual(["todo", "Sign in to verify repository access."]);

    await runInDurableObject(desk(env), (instance: Desk) => instance.ownerSignedIn("github", "cychien"));
    expect((await states()).slice(0, 3)).toEqual([["github", [[null, "done"]]], ["review", [[null, "done"]]], ["gh", [[null, "todo"]]]]);
  });

  it("fills each step from the box's report, a row per repository it found, and is ready once every step without a target is", async () => {
    const box = await Box.connect("bot-brew", { caps: CAPS });
    await tick(0);
    await giveGitHub();
    await install();
    await box.send({ t: "setup", ability: "coding", report: REPORT(1000, ["site", "api"], { site: "done" }) });
    const setup = (await coding()).setup!;
    expect(setup.ready).toBe(true);
    expect(setup.checkedAt).toBe(1000);
    expect(setup.targets).toEqual([{ kind: "repo", title: "Repositories", found: [{ id: "/home/sprite/site", label: "cychien/site" }, { id: "/home/sprite/api", label: "cychien/api" }] }]);
    expect((await states()).slice(3)).toEqual([
      ["gate", [["cychien/site", "done"], ["cychien/api", "todo"]]],
      ["previews", [["cychien/site", "waiting"], ["cychien/api", "waiting"]]],
    ]);
  });

  it("keeps a report only for an ability the bot has", async () => {
    const box = await Box.connect("bot-brew", { caps: CAPS });
    await tick(0);
    await box.send({ t: "setup", ability: "coding", report: REPORT(1000, ["site"], {}) });
    expect(await rows("SELECT * FROM ability_setup")).toEqual([]);
  });
});

describe("asking for setup", () => {
  it("reaches a box that can set up at once, for one target or all", async () => {
    const box = await Box.connect("bot-brew", { caps: CAPS });
    await tick(0);
    await install();
    box.received.length = 0;
    expect((await ask(true)).status).toBe(200);
    expect((await ask(true, "/home/sprite/site")).status).toBe(200);
    expect((await ask(false)).status).toBe(200);
    expect(box.received.filter((f) => f.t === "setup")).toEqual([
      { t: "setup", ability: "coding", target: null, run: true },
      { t: "setup", ability: "coding", target: "/home/sprite/site", run: true },
      { t: "setup", ability: "coding", target: null, run: false },
    ]);
  });

  it("waits for a box that cannot set up yet, and reaches it when it links with setup", async () => {
    const old = await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    await install();
    expect((await ask(true)).status).toBe(200);
    expect(old.received.some((f) => f.t === "setup")).toBe(false);
    await old.leave(1000, "upgrading");

    const box = await Box.connect("bot-brew", { caps: CAPS });
    expect(box.received.filter((f) => f.t === "setup")).toEqual([{ t: "setup", ability: "coding", target: null, run: true }]);
    expect(await rows("SELECT * FROM setup_asks")).toEqual([]);
  });

  it("looks again on a link open once the last report is an hour old, and not before", async () => {
    let box = await Box.connect("bot-brew", { caps: CAPS });
    await tick(0);
    await install();
    await box.send({ t: "setup", ability: "coding", report: REPORT(Date.now(), ["site"], {}) });
    await box.leave(1000, "sleeping");
    box = await Box.connect("bot-brew", { caps: CAPS });
    expect(box.received.some((f) => f.t === "setup")).toBe(false);
    await box.leave(1000, "sleeping");

    await runInDurableObject(desk(env), (_, state) => void state.storage.sql.exec("UPDATE ability_setup SET at = at - 3600001"));
    box = await Box.connect("bot-brew", { caps: CAPS });
    expect(box.received.filter((f) => f.t === "setup")).toEqual([{ t: "setup", ability: "coding", target: null, run: false }]);
  });

  it("refuses an ability the bot does not have", async () => {
    await Box.connect("bot-brew", { caps: CAPS });
    await tick(0);
    expect(await (await ask(true)).json()).toEqual({ error: "That ability is not on this bot." });
  });
});

describe("a step only the bot can do", () => {
  it("opens a tab of its own whose turn does it", async () => {
    const box = await Box.connect("bot-brew", { caps: CAPS });
    await tick(0);
    await install();
    await box.send({ t: "setup-turn", ability: "coding", step: "gate", target: "/home/sprite/site", title: "Set up site", text: "Check repository rules using the Coding setup guide for /home/sprite/site" });
    const tabs = await rows("SELECT id, title FROM tabs WHERE bot = 'brew-site' AND main = 0");
    expect(tabs.map((t) => t.title)).toEqual(["Set up site"]);
    expect(await rows("SELECT t.text FROM turns t JOIN sessions s ON s.id = t.session WHERE s.tab = ?", tabs[0]!.id)).toEqual([
      { text: "Check repository rules using the Coding setup guide for /home/sprite/site" },
    ]);
  });
});

describe("the ability's config", () => {
  it("is saved with the install, checked against its fields, and decides which steps the box runs", async () => {
    await Box.connect("bot-brew", { caps: CAPS });
    await tick(0);
    expect((await install({ review: "sometimes" })).body).toEqual({ error: "Approval on GitHub is not a valid value." });
    expect((await install({ colour: "blue" })).body).toEqual({ error: "Coding has no setting named colour." });

    await install({ review: "none" });
    expect((await coding()).config!.values).toEqual({ review: "none" });
    const bundle = (await (await call("/v1/box/config", { headers: { authorization: "Bearer bot-brew" }, origin: null })).json()) as { abilities: { steps: { id: string; active?: boolean }[] }[] };
    expect(bundle.abilities[0]).toMatchObject({ config: { review: "none" }, skills: expect.arrayContaining([expect.objectContaining({ use: "./skills/pull-request", invoke: "manual" })]) });
    expect(bundle.abilities[0]!.steps.find((s) => s.id === "previews")!.active).toBe(false);
    expect((await states()).at(-1)).toEqual(["previews", []]);
    expect((await coding()).actions).toEqual([]);
  });

  it("is the bot's to change once the owner installed the ability, never to install it", async () => {
    await Box.connect("bot-brew", { caps: CAPS });
    await tick(0);
    const put = (config: Record<string, unknown>) => ({ op: "put", item: { kind: "ability", key: "coding", body: { config } } });
    const asBot = (request: string, c: unknown) => runInDurableObject(desk(env), (instance: Desk) => instance.configure("brew-site", request, c, "bot"));
    expect(await asBot("bot-1", put({ review: "all" }))).toEqual({ error: "Only the owner adds or removes abilities." });
    await install();
    expect(await asBot("bot-2", put({ review: "all" }))).toMatchObject({ duplicate: false });
    expect((await coding()).config!.values).toEqual({ review: "all" });
  });
});
