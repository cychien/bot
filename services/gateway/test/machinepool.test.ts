import { applyD1Migrations, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { type BotId, FOUNDER, type Identity, accountId } from "../src/identity";
import type { Generation, IdleAnswer, LivenessReport, MachineRef } from "../src/machine";
import { MachinePool, machinePool } from "../src/machinepool";
import { Ledger, ledger } from "../src/ledger";
import { spriteUrl } from "../src/machines/sprites";
import { type CellState, DEFAULT_SETTINGS } from "../src/pool";
import { setBeta } from "../src/directory";
import { monthOf } from "../src/meter";
import { runtimeRoute } from "../src/runtime";
import { runtimeSection } from "../src/pages";

const ORG = "bot-979";
const API = "https://api.sprites.dev/v1";

/** Sprites' control plane for one organization, with Fly's behavior at the limit: a doorbell past it answers 502
 * "sprite is unavailable", and the listing counts what runs. */
class FakeSprites {
  readonly deliveries: { name: string; challenge: string; token: string; expiresAt: number }[] = [];
  limit = 2;
  /** A suspend takes until the test ends it. */
  slow = false;
  /** What the answer to a lease waits for. */
  leasing: Promise<void> = Promise.resolve();
  /** Keeps back the answer to a list, which says what ran as it was asked for. */
  listing = false;
  lists = 0;
  readonly status = new Map<string, "running" | "suspended" | "stopping">();
  readonly leases = new Map<string, number | null>();
  readonly log: string[] = [];
  readonly execs: { name: string; argv: string[]; env: Record<string, string> }[] = [];
  /** Running but not yet in the listing, as Fly's count lags a start under races. */
  readonly unlisted = new Set<string>();
  /** Machines falling asleep, which takes Fly seconds: meanwhile a lease is refused, and a doorbell waits to wake it. */
  readonly stopping = new Set<string>();
  readonly startedAt = new Map<string, number>();
  /** The organizations besides ORG, by the authorization that reads them. */
  readonly orgs = new Map<string, string>();
  readonly stoppedAt = new Map<string, number>();
  /** Machines with a page that anyone may open. */
  readonly open = new Set<string>();
  refusesPages = false;
  refusesLeases = false;
  /** What the answer to a stop waits for. */
  stops: Promise<void> = Promise.resolve();
  /** What Fly bills a machine for in the minute from `at`, the machines of `orgs` by their organization. */
  readonly uses = new Map<string, (at: number) => Record<string, number>>();
  /** Which hours were read, and of which organization. */
  readonly usageReads: string[] = [];
  refusesUsage = false;
  /** What the answer about usage waits for. */
  billing: Promise<void> = Promise.resolve();

  asleep(name: string): void {
    this.status.set(name, "suspended");
    this.stopping.delete(name);
  }

  /** A visitor opens a page of the machine, which starts it. */
  visited(name: string, at: number): void {
    this.open.add(name);
    this.status.set(name, "running");
    this.startedAt.set(name, at);
  }

  /** Nobody had a request open for as long as its idle timeout. */
  timedOut(name: string, at: number): void {
    this.status.set(name, "suspended");
    this.stoppedAt.set(name, at);
  }

  private async stopped(name: string): Promise<void> {
    while (this.stopping.has(name)) await new Promise((later) => setTimeout(later, 5));
  }

  private async listed(): Promise<void> {
    while (this.listing) await new Promise((later) => setTimeout(later, 5));
  }

  private start(name: string): Response {
    if (this.status.get(name) !== "running" && this.running().length >= this.limit) return Response.json({ error: "sprite is unavailable" }, { status: 502 });
    this.status.set(name, "running");
    return new Response(null, { status: 202 });
  }

  running(): string[] {
    return [...this.status].filter(([, s]) => s === "running").map(([n]) => n);
  }

  handle(url: string, init?: RequestInit): Response | Promise<Response> {
    const method = init?.method ?? "GET";
    const bell = /^https:\/\/http--([a-z0-9-]+)--default--([a-z0-9-]+)\.sprites\.app\/doorbell$/.exec(url);
    if (bell) {
      const name = bell[1]!;
      const { session } = JSON.parse(String(init?.body ?? "{}"));
      if (session) this.deliveries.push({ name, ...session });
      this.log.push(`doorbell ${name}`);
      return this.stopping.has(name) ? this.stopped(name).then(() => this.start(name)) : this.start(name);
    }
    const path = url.slice(API.length);
    if (path.startsWith("/sprites?")) {
      this.lists++;
      const org = this.orgs.get(new Headers(init?.headers).get("authorization") ?? "") ?? ORG;
      const list = Response.json({
        sprites: [...this.status].filter(([name]) => !this.unlisted.has(name)).map(([name, status]) => ({
          name, status, organization: org, last_start: { at_ms: this.startedAt.get(name) ?? 0 }, updated_at_ms: this.stoppedAt.get(name) ?? 0,
          url_settings: { auth: "sprite", services: { page: { auth: this.open.has(name) ? "public" : "sprite" } } },
        })),
        org: { name: org, running: this.running().filter((n) => !this.unlisted.has(n)).length, running_limit: this.limit },
        pagination: { next_page_token: null },
      });
      return this.listed().then(() => list);
    }
    if (path.startsWith("/usage?")) {
      const org = this.orgs.get(new Headers(init?.headers).get("authorization") ?? "") ?? ORG;
      const { start, end } = Object.fromEntries(new URL(url).searchParams) as { start: string; end: string };
      this.usageReads.push(`${org} ${start.slice(11, 16)}`);
      if (this.refusesUsage) return Response.json({ error: "try again" }, { status: 503 });
      const usage: object[] = [];
      for (let at = Date.parse(start); at < Date.parse(end); at += 60_000) {
        for (const [name, use] of this.uses) if ((name.split("/")[1] ? name.split("/")[0] : ORG) === org) usage.push({ sprite_ref: `default/${name.split("/").at(-1)}`, start: new Date(at).toISOString(), ...use(at) });
      }
      return this.billing.then(() => Response.json({ usage }));
    }
    const lease = /^\/sprites\/([a-z0-9-]+)\/keep-awake$/.exec(path);
    if (lease) {
      if (this.stopping.has(lease[1]!)) return Response.json({ error: { code: "sprite_stopping" } }, { status: 409 });
      if (this.refusesLeases) return Response.json({ error: "try again" }, { status: 503 });
      const body = init?.body ? (JSON.parse(String(init.body)) as { duration_ms: number }) : null;
      this.leases.set(lease[1]!, method === "DELETE" ? null : body!.duration_ms);
      this.log.push(`${method === "DELETE" ? "release" : "hold"} ${lease[1]}`);
      return this.leasing.then(() => Response.json({}));
    }
    const fork = /^\/sprites\/bot-template\/fork$/.exec(path);
    if (fork && method === "POST") {
      const name = (JSON.parse(String(init!.body)) as { new_sprite_name: string }).new_sprite_name;
      this.status.set(name, "suspended");
      this.log.push(`fork ${name}`);
      return new Response(`${JSON.stringify({ type: "complete" })}\n`);
    }
    const exec = /^\/sprites\/([a-z0-9-]+)\/exec$/.exec(path);
    if (exec && method === "POST") {
      const name = exec[1]!;
      const body = JSON.parse(String(init!.body)) as { argv: string[]; env: Record<string, string> };
      if (this.status.get(name) !== "running" && this.running().length >= this.limit) {
        return new Response(`${JSON.stringify({ type: "error", error: { code: "org_limit_exceeded" } })}\n`);
      }
      this.status.set(name, "running");
      this.execs.push({ name, argv: body.argv, env: body.env });
      this.log.push(`exec ${name} ${body.argv[0]}`);
      return new Response(`${JSON.stringify({ type: "exec", exit_status: 0, stdout: "", stderr: "" })}\n`);
    }
    const one = /^\/sprites\/([a-z0-9-]+)$/.exec(path);
    if (one && method === "PUT") {
      if (this.refusesPages) return Response.json({ error: "Your account is restricted from updating sprites." }, { status: 403 });
      const { services } = (JSON.parse(String(init!.body)) as { url_settings: { services: Record<string, { auth: string }> } }).url_settings;
      const [service, { auth }] = Object.entries(services)[0]!;
      if (auth === "public") this.open.add(one[1]!);
      else this.open.delete(one[1]!);
      this.log.push(`${auth === "public" ? "open" : "close"} ${one[1]} ${service}`);
      return Response.json({});
    }
    if (one && method === "DELETE") {
      this.status.delete(one[1]!);
      this.log.push(`destroy ${one[1]}`);
      return Response.json({});
    }
    if (one && method === "GET") {
      const status = this.status.get(one[1]!);
      return status ? Response.json({ name: one[1], status, organization: ORG, last_start: { at_ms: this.startedAt.get(one[1]!) ?? 0 } }) : Response.json({ error: "not found" }, { status: 404 });
    }
    const stop = /^\/sprites\/([a-z0-9-]+)\/stop$/.exec(path);
    if (stop) {
      this.log.push(`stop ${stop[1]}${(JSON.parse(String(init!.body)) as { cold?: boolean }).cold ? " cold" : ""}`);
      return this.stops.then(() => Response.json({}));
    }
    const suspend = /^\/sprites\/([a-z0-9-]+)\/suspend$/.exec(path);
    if (suspend) {
      const name = suspend[1]!;
      this.log.push(`suspend ${name}`);
      if (this.stopping.has(name)) return Response.json({ error: { code: "sprite_stopping" } }, { status: 409 });
      this.status.set(name, this.slow ? "stopping" : "suspended");
      if (!this.slow) return Response.json({});
      this.stopping.add(name);
      return this.stopped(name).then(() => Response.json({}));
    }
    throw new Error(`unmocked Sprites request ${method} ${url}`);
  }
}

let fly: FakeSprites;
let idleAnswer: IdleAnswer | (() => boolean);
let confirms: string[];
let told: { account: string; bot: string; state: unknown }[];
let paces: [bot: string, pace: number][];
let closed: { account: string; bot: string; why: string }[];

const pool = () => machinePool(env as unknown as Env);
const ref = (bot: string): MachineRef => ({ provider: "sprites", cell: ORG, name: `bot-${bot}`, origin: spriteUrl(ORG, `bot-${bot}`)! });
const who = (bot: string): Identity => ({ account: FOUNDER, bot: bot as BotId });
const DANA = accountId("aaaaaaaaaaaaaaaa");
const dana = (bot: string): Identity => ({ account: DANA, bot: bot as BotId });
async function danaOn(plan: string, usedSeconds: number) {
  await setBeta(env as unknown as Env, false);
  await env.DIRECTORY.prepare("INSERT OR REPLACE INTO accounts (id, email, name, plan, created_at) VALUES (?, 'dana@example.com', 'Dana', ?, 1)").bind(DANA, plan).run();
  const start = monthOf(Date.now()).start;
  await ledger(env as unknown as Env, DANA).recordWork({ bot: "earlier", generation: 1, seq: 1, fromMs: start, toMs: start + usedSeconds * 1000 });
}
const promised = () => runInDurableObject(ledger(env as unknown as Env, DANA), (_, state) => state.storage.sql.exec<{ bot: string; ms: number }>("SELECT bot, until_ms - from_ms AS ms FROM permits ORDER BY bot").toArray());
const report = (generation: Generation, seq: number, over: Partial<LivenessReport> = {}): LivenessReport => ({ generation, seq, busy: [], interactedAt: null, workDueAt: null, ...over });

async function withPool<T>(fn: (instance: MachinePool, state: DurableObjectState) => Promise<T> | T): Promise<T> {
  return runInDurableObject(pool(), fn);
}

beforeEach(async () => {
  await applyD1Migrations(env.DIRECTORY, env.TEST_MIGRATIONS);
  fly = new FakeSprites();
  idleAnswer = "fenced";
  confirms = [];
  told = [];
  paces = [];
  closed = [];
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(API) || url.includes(".sprites.app/")) return fly.handle(url, init);
    return realFetch(input, init);
  });
  for (const account of [FOUNDER, DANA]) {
    await runInDurableObject(ledger(env as unknown as Env, account), async (_, state) => {
      for (const table of ["awake", "work", "permits", "programs", "periods", "spans", "costs"]) state.storage.sql.exec(`DELETE FROM ${table}`);
      state.storage.sql.exec("DELETE FROM settings WHERE key IN ('account', 'refused')");
      await state.storage.deleteAlarm();
    });
  }
  await withPool((instance, state) => {
    for (const table of ["settings", "cells", "residents", "waiting", "pending_starts", "pending_forks", "runtime_reports", "pending_work", "shares", "cost_hours", "gone"]) state.storage.sql.exec(`DELETE FROM ${table}`);
    (instance as unknown as { load(): void }).load();
    const e = (instance as unknown as { env: Env }).env as { SPRITES_TOKEN?: string; NOTICES?: unknown };
    e.SPRITES_TOKEN = "org-token";
    e.NOTICES = {
      notice: async () => {},
      confirmIdle: async (_account: string, bot: string) => {
        confirms.push(bot);
        while (typeof idleAnswer === "function" && !idleAnswer()) await new Promise((resolve) => setTimeout(resolve, 1));
        return typeof idleAnswer === "function" ? "fenced" : idleAnswer;
      },
      machineState: async (account: string, bot: string, state: unknown) => void told.push({ account, bot, state }),
      pagesClosed: async (account: string, bot: string, why: string) => void closed.push({ account, bot, why }),
      usesFast: async (_account: string, bot: string, pace: number) => void paces.push([bot, Math.round(pace * 10) / 10]),
    };
  });
});

afterEach(() => vi.restoreAllMocks());

it("serves only the signed runtime to its machine and records a scoped, validated report", async () => {
  const machine = "bot-runtime";
  const token = await ledger(env).createToken(machine, "runtime");
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as CryptoKeyPair;
  const base64 = (data: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(data)));
  const runtime = { ...env, RUNTIME_PUBLIC_KEY: base64(await crypto.subtle.exportKey("spki", keys.publicKey) as ArrayBuffer) };
  const route = (name: string, body?: unknown, suffix = "") => {
    const path = "/v1/machine/runtime" + suffix;
    const request = new Request("https://gw.example.com" + path, {
      method: body ? "POST" : "GET", headers: { authorization: "Bearer " + token, "X-Machine": name },
      body: body ? JSON.stringify(body) : undefined,
    });
    return runtimeRoute(request, runtime, path);
  };
  const box = { version: "a".repeat(40), digest: "b".repeat(64) };
  const target = { revision: 1, box, claude: null, codex: null };
  const signature = base64(await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(JSON.stringify(target))));
  const current = "runtime/current.json";
  const artifact = "runtime/box/" + box.digest;
  const report = { revision: 1, phase: "waiting", box: "c".repeat(40), claude: "2.1.352", codex: "0.178.0" };
  try {
    await env.RUNTIME.put(current, JSON.stringify({ target, signature }));
    await env.RUNTIME.put(artifact, "bundle");
    expect((await route("bot-wrong")).status).toBe(401);
    expect(await (await route(machine)).json()).toEqual(target);
    expect(new TextDecoder().decode(await (await route(machine, undefined, "/" + box.digest)).arrayBuffer())).toBe("bundle");
    expect((await route(machine, undefined, "/" + "0".repeat(64))).status).toBe(404);
    expect((await route("bot-wrong", report)).status).toBe(401);
    expect((await route(machine, { ...report, phase: "<script>" })).status).toBe(400);
    expect((await route(machine, report)).status).toBe(204);
    const poolView = await pool().view();
    expect(runtimeSection(poolView, target)).toContain("Waiting for idle");
    expect(runtimeSection(poolView, target)).toContain("2.1.352");
    expect(runtimeSection(poolView, { ...target, revision: 2 })).toContain("Pending");
    await env.RUNTIME.put(current, JSON.stringify({ target: { ...target, revision: 2 }, signature }));
    expect((await route(machine)).status).toBe(503);
  } finally {
    await env.RUNTIME.delete([current, artifact]);
    await ledger(env).revokeToken(machine);
  }
});

describe("machine RPC authorization", () => {
  beforeEach(async () => sellAll(0, 1));
  const rpc = exports.GatewayRpc;
  const garden = who("garden");
  const spec = { name: "Garden", warm: null };

  it("requires a live session and an exact placement before minting, revoking or destroying", async () => {
    const session = await ledger(env).createClientSession("owner phone");
    const other = await ledger(env, DANA).createClientSession("other phone", `cs2.${DANA}.`);
    const machine = ref("garden");
    Object.assign(env, { SPRITES_TOKEN: "org-token" });
    expect(await rpc.placeMachine(FOUNDER, garden.bot, machine.name, "sprites", session)).toEqual({ machine });
    const original = await ledger(env).createToken(machine.name, garden.bot);
    for (const token of [other, "cs_forged", null]) {
      expect(await rpc.makeMachine(FOUNDER, garden.bot, machine, spec, token)).toHaveProperty("error");
    }
    expect(await rpc.makeMachine(FOUNDER, garden.bot, { ...machine, origin: "https://other.example" }, spec, session)).toHaveProperty("error");
    expect(await rpc.deleteBot(machine.name, FOUNDER, garden.bot, other)).toHaveProperty("error");
    expect(await rpc.deleteBot(machine.name, DANA, garden.bot, other)).toHaveProperty("error");
    expect(await rpc.deleteBot(machine.name, FOUNDER, who("fern").bot, session)).toHaveProperty("error");
    expect(await rpc.deleteBot("bot-template", FOUNDER, garden.bot, session)).toHaveProperty("error");
    expect(await ledger(env).tokenName(original)).toBe(machine.name);
    expect(fly.log).toEqual(["fork bot-garden"]);
    expect(await rpc.makeMachine(FOUNDER, garden.bot, machine, spec, session)).toMatchObject({ kind: "made" });
    const issued = fly.execs[0]!.env.BOT_TOKEN!;
    expect(await ledger(env).tokenName(issued)).toBe(machine.name);
    await rpc.clientSignOut(session);
    expect(await rpc.deleteBot(machine.name, FOUNDER, garden.bot, session)).toHaveProperty("error");
    expect(await ledger(env).tokenName(issued)).toBe(machine.name);
    const fresh = await ledger(env).createClientSession("owner phone");
    expect(await rpc.deleteBot(machine.name, FOUNDER, garden.bot, fresh)).toEqual({ ok: true });
    expect(await ledger(env).tokenName(issued)).toBeNull();
    expect(fly.log.at(-1)).toBe("destroy bot-garden");
  });

  it("delivers short sessions only to the active assigned machine and stores no reusable bearer there", async ({ onTestFinished }) => {
    await danaOn("free", 0);
    const { MACHINE_SESSIONS, CLAUDE_CODE_OAUTH_TOKEN } = env;
    onTestFinished(() => { Object.assign(env, { MACHINE_SESSIONS, CLAUDE_CODE_OAUTH_TOKEN }); });
    Object.assign(env, { SPRITES_TOKEN: "org-token", MACHINE_SESSIONS: "1", CLAUDE_CODE_OAUTH_TOKEN: "old-template-only" });
    const session = await ledger(env, DANA).createClientSession("phone", `cs2.${DANA}.`);
    const machine = ref("m5n6p7q2r3s4");
    expect(await rpc.placeMachine(DANA, garden.bot, machine.name, "sprites", session)).toEqual({ machine });
    expect(await rpc.makeMachine(DANA, garden.bot, machine, spec, session)).toMatchObject({ kind: "made" });
    const locator = fly.execs[0]!.env.BOT_TOKEN!;
    expect(fly.execs[0]!.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(locator).toMatch(/^bkl1\./);
    expect(await rpc.identify(locator)).toBeNull();
    const challenge = "c".repeat(64);
    const request = (token: string, path = "session") => exports.default.fetch(new Request("https://gw.example.com/v1/machine/" + path, {
      method: path === "session" ? "POST" : "GET", headers: { authorization: "Bearer " + token, "x-bucky-challenge": challenge, "x-machine": "attacker" },
    }));
    expect((await request(locator, "auth")).status).toBe(401);
    expect((await request(locator.replace(machine.name, "other"))).status).toBe(401);
    const delivered = await request(locator);
    expect(delivered.status).toBe(204);
    expect(await delivered.text()).toBe("");
    expect(fly.deliveries).toEqual([expect.objectContaining({ name: machine.name, challenge })]);
    const { token, expiresAt } = fly.deliveries[0]!;
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 900_000);
    expect(await rpc.identify(token)).toEqual(dana("garden"));
    expect((await request(token)).status).toBe(401);
    const auth = await (await request(token, "auth")).json() as { leases: { tools: string; preview: string } };
    expect(auth.leases.tools).toMatch(/^bks1\./);
    expect(await rpc.identify(auth.leases.tools)).toBeNull();
    const preview = (credential: string, sprite: string) => exports.default.fetch(new Request("https://gw.example.com/v1/sprites/url-auth", {
      method: "POST", headers: { authorization: "Bearer " + credential },
      body: JSON.stringify({ sprite, service: "draft-0fedcba98765", auth: "public" }),
    }));
    expect((await preview(auth.leases.tools, machine.name)).status).toBe(401);
    expect((await preview(auth.leases.preview, "bot-someone-else")).status).toBe(403);
    expect((await preview(auth.leases.preview, machine.name)).status).toBe(200);
    expect(fly.log.filter((line) => line.startsWith("open "))).toEqual([`open ${machine.name} draft-0fedcba98765`]);
    expect(await rpc.deleteBot(machine.name, DANA, garden.bot, session)).toEqual({ ok: true });
    expect((await request(locator)).status).toBe(401);
    expect(await rpc.identify(token)).toBeNull();
    expect(fly.deliveries).toHaveLength(1);
  });

  it("uses the same session handoff for newly provisioned founder bots", async ({ onTestFinished }) => {
    const { MACHINE_SESSIONS } = env;
    onTestFinished(() => { Object.assign(env, { MACHINE_SESSIONS }); });
    Object.assign(env, { SPRITES_TOKEN: "org-token", MACHINE_SESSIONS: "1" });
    const session = await ledger(env).createClientSession("owner phone");
    const machine = ref("garden");
    expect(await rpc.placeMachine(FOUNDER, garden.bot, machine.name, "sprites", session)).toEqual({ machine });
    expect(await rpc.makeMachine(FOUNDER, garden.bot, machine, spec, session)).toMatchObject({ kind: "made" });
    const locator = fly.execs[0]!.env.BOT_TOKEN!;
    expect(locator).toMatch(/^bkl1\./);
    expect(await rpc.identify(locator)).toBeNull();
    expect(await rpc.deleteBot(machine.name, FOUNDER, garden.bot, session)).toEqual({ ok: true });
  });

  it("makes any number of an account's bots and revokes only its own issued token", async () => {
    await danaOn("free", 0);
    Object.assign(env, { SPRITES_TOKEN: "org-token" });
    const session = await ledger(env, DANA).createClientSession("phone", `cs2.${DANA}.`);
    const machine = ref("k3j7qa2b7c4d");
    expect(await rpc.placeMachine(DANA, garden.bot, machine.name, "sprites", session)).toEqual({ machine });
    expect(await rpc.placeMachine(DANA, who("rose").bot, "bot-m5n6p7q2r3s4", "sprites", session)).toEqual({ machine: ref("m5n6p7q2r3s4") });
    expect(await rpc.makeMachine(DANA, garden.bot, machine, spec, session)).toMatchObject({ kind: "made" });
    const token = fly.execs[0]!.env.BOT_TOKEN!;
    expect(await rpc.identify(token)).toEqual(dana("garden"));
    expect(await rpc.deleteBot(machine.name, DANA, garden.bot, session)).toEqual({ ok: true });
    expect(await rpc.identify(token)).toBeNull();
  });

  it("never takes over a machine outside the pool, or one assigned to another account, and forks beside it instead", async () => {
    fly.status.set("bot-garden", "suspended");
    const beside = await pool().placeMachine(garden, "bot-garden");
    const name = "machine" in beside ? beside.machine.name : "";
    expect(name).toMatch(/^bot-garden-[a-z2-7]{6}$/);
    expect(beside).toEqual({ machine: { provider: "sprites", cell: ORG, name, origin: spriteUrl(ORG, name) } });
    expect(await pool().placeMachine(garden, "bot-garden")).toEqual(beside);
    const other = await pool().placeMachine(dana("garden"), name);
    expect("machine" in other && other.machine.name).toMatch(new RegExp(`^${name}-[a-z2-7]{6}$`));
    const theirs = (beside as { machine: MachineRef }).machine;
    expect(await rpc.wakeMachine(DANA, garden.bot, theirs, "message", null)).toHaveProperty("kind", "failed");
    expect(await rpc.reportMachine(DANA, garden.bot, theirs, report(1, 1))).toMatchObject({ held: false });
    expect(fly.log).toEqual([`fork ${name}`, `fork ${(other as { machine: MachineRef }).machine.name}`]);
  });

  it("gives up on a new bot whose every name another machine has, and frees its claim", async () => {
    const handle = fly.handle.bind(fly);
    fly.handle = (url, init) => (/\/sprites\/bot-fern[a-z2-7-]*$/.test(url) && (init?.method ?? "GET") === "GET" ? Response.json({ name: "taken", status: "suspended" }) : handle(url, init));
    expect(await pool().placeMachine(who("fern"), "bot-fern")).toEqual({ error: expect.stringMatching(/^Could not make its machine: A machine named bot-fern-[a-z2-7]{6} already exists\.$/) });
    fly.handle = handle;
    expect(fly.log).toEqual([]);
    expect(await pool().placeMachine(who("fern"), "bot-fern")).toEqual({ machine: ref("fern") });
  });

  it("only adopts a legacy project with its Ledger identity", async () => {
    const session = await ledger(env).createClientSession("owner phone");
    const token = await ledger(env).createToken("project-blog");
    expect(await rpc.deleteBot("project-blog", FOUNDER, garden.bot, session)).toHaveProperty("error");
    expect(await ledger(env).tokenName(token)).toBe("project-blog");
    expect(await rpc.deleteBot("project-blog", FOUNDER, who("blog").bot, session)).toEqual({ ok: true });
    expect(fly.log).toEqual(["destroy project-blog"]);
  });
});

describe("the machine pool against Sprites", () => {
  beforeEach(() => sellAll());

  it("wakes a sleeping bot by taking a slot, holding its lease, and ringing its doorbell without waiting for the lease", async () => {
    let leased!: () => void;
    fly.leasing = new Promise((resolve) => (leased = resolve));
    const woken = pool().wake(who("garden"), ref("garden"), "message", "s1");
    await vi.waitFor(() => expect(fly.log).toEqual(["hold bot-garden", "doorbell bot-garden"]));
    leased();
    expect(await woken).toEqual({ kind: "waking", generation: 1 });
    expect(fly.leases.get("bot-garden")).toBeGreaterThan(9 * 60_000);
    expect(fly.status.get("bot-garden")).toBe("running");
  });

  it("answers a second wake of a running bot by ringing its doorbell only", async () => {
    await pool().wake(who("garden"), ref("garden"), "message", null);
    fly.log.length = 0;
    expect(await pool().wake(who("garden"), ref("garden"), "intent", null)).toEqual({ kind: "awake", generation: 1 });
    expect(fly.log).toEqual(["doorbell bot-garden"]);
  });

  it("holds a machine whose first wake got lost along with its lease, once a later one brings it", async () => {
    await pool().report(who("garden"), ref("garden"), report(0, 1));
    const handle = fly.handle.bind(fly);
    fly.handle = () => Promise.reject(new TypeError("internal error; DNS lookup failed."));
    expect(await pool().wake(who("garden"), ref("garden"), "message", "s1")).toMatchObject({ kind: "failed" });
    fly.handle = handle;
    expect(await pool().wake(who("garden"), ref("garden"), "message", "s1")).toEqual({ kind: "awake", generation: 1 });
    await pool().report(who("garden"), ref("garden"), report(1, 1, { busy: ["turn"] }));
    await vi.waitFor(() => expect(fly.log).toEqual(["doorbell bot-garden", "hold bot-garden"]));
    expect(fly.leases.get("bot-garden")).toBeGreaterThan(9 * 60_000);
  });

  it("refuses a machine another bot of the pool already holds", async () => {
    await pool().wake(who("garden"), ref("garden"), "message", null);
    expect(await pool().wake(who("other"), ref("garden"), "message", null)).toEqual({ kind: "failed", message: "bot-garden belongs to another bot." });
  });

  it("refuses an origin that is not the Sprite's own URL", async () => {
    const forged = { ...ref("garden"), origin: "https://evil.example" };
    expect(await pool().wake(who("garden"), forged, "message", null)).toEqual({ kind: "failed", message: "bot-garden does not live at https://evil.example." });
    expect(fly.log).toEqual([]);
  });

  it("keeps a busy bot's lease and releases it once the bot is idle and not watched", async () => {
    await pool().wake(who("garden"), ref("garden"), "message", null);
    expect(await pool().report(who("garden"), ref("garden"), report(1, 1, { busy: ["turn"] }))).toEqual({ generation: 1, held: true });
    expect(await pool().report(who("garden"), ref("garden"), report(1, 2))).toEqual({ generation: 1, held: false });
    await vi.waitFor(() => expect(fly.log.at(-1)).toBe("release bot-garden"));
  });

  it("meters one stretch from the wake until it sleeps, with all its waits and even across a restart", async () => {
    const start = monthOf(Date.now()).end + 24 * 3600_000;
    let now = start;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const machine = ref("garden");
    const user = who("garden");
    const meter = () => ledger(env as unknown as Env).meterState(FOUNDER, now);
    const activity = (seq: number, busy: string[]) => pool().report(user, machine, report(1, seq, { busy, interactedAt: start }));
    await pool().wake(user, machine, "intent", null);
    await activity(1, ["box"]);
    await activity(2, ["library", "settings"]);
    now += 5_000;
    expect(await meter()).toMatchObject({ usedSeconds: 0, runningSeconds: 5, byBot: [{ bot: "garden", seconds: 5 }] });
    await activity(3, ["turn"]);
    now += 4_000;
    await activity(4, ["session", "turn"]);
    await reload();
    expect(await meter()).toMatchObject({ usedSeconds: 0, runningSeconds: 9, heldSeconds: 900 });
    now += 11_000;
    await pool().report(user, machine, report(1, 5, { firstAttemptAt: now - 5_000 }));
    now += 2_000;
    expect(await meter()).toMatchObject({ usedSeconds: 0, runningSeconds: 22, byBot: [{ bot: "garden", seconds: 22 }] });
    expect(fly.status.get(machine.name)).toBe("running");
    await activity(6, ["turn"]);
    now += 2_000;
    await activity(7, ["session"]);
    await activity(5, []);
    now += 3_000;
    await activity(8, []);
    now += 11_000;
    await runDurableObjectAlarm(pool());
    expect(fly.status.get(machine.name)).toBe("suspended");
    expect(await meter()).toMatchObject({ usedSeconds: 38, runningSeconds: 0, heldSeconds: 0, byBot: [{ bot: "garden", seconds: 38 }] });
    expect(await ledger(env as unknown as Env).awakeSeconds(start, now)).toEqual([{ bot: "garden", seconds: 38 }]);
  });

  describe("with nobody there", () => {
    const start = monthOf(Date.now()).end + 24 * 3600_000;
    let clock: ReturnType<typeof vi.spyOn>;
    const at = (seconds: number) => void clock.mockReturnValue(start + seconds * 1000);
    const says = (generation: Generation, seq: number, over: Partial<LivenessReport> = {}) => pool().report(who("garden"), ref("garden"), report(generation, seq, { freezable: true, ...over }));
    const used = async () => (await ledger(env as unknown as Env).meterState(FOUNDER, Date.now())).usedSeconds;
    /** The suspend ends at `seconds`. */
    const asleep = async (seconds: number) => {
      await vi.waitFor(() => expect(fly.stopping.has("bot-garden")).toBe(true));
      at(seconds);
      fly.asleep("bot-garden");
      await vi.waitFor(async () => expect((await pool().view()).cells[0]!.residents[0]!.phase).toBe("asleep"));
    };
    beforeEach(() => {
      clock = vi.spyOn(Date, "now").mockReturnValue(start);
      fly.slow = true;
    });

    it("sleeps right after a routine's work, and counts its start and its falling asleep with it", async () => {
      await pool().wake(who("garden"), ref("garden"), "automation", null);
      at(3);
      await says(1, 1, { busy: ["turn", "session"], interactedAt: start - 60_000 });
      at(4);
      expect(await says(1, 2, { interactedAt: start - 60_000 })).toEqual({ generation: 1, held: false });
      await asleep(7);
      expect(await used()).toBe(7);
    });

    it("gives a box that a freeze would hurt time to close its connections, which counts too", async () => {
      const older = { freezable: undefined };
      await pool().wake(who("garden"), ref("garden"), "automation", null);
      at(3);
      await says(1, 1, { busy: ["check"], ...older });
      at(4);
      await says(1, 2, older);
      at(13);
      await runDurableObjectAlarm(pool());
      expect(fly.status.get("bot-garden")).toBe("running");
      at(14);
      const sleeping = runDurableObjectAlarm(pool());
      await asleep(17);
      await sleeping;
      expect(await used()).toBe(17);
    });

    it("bears what a start and falling asleep take beyond ten seconds each", async () => {
      await pool().wake(who("garden"), ref("garden"), "event", null);
      at(40);
      await says(1, 1, { busy: ["turn"] });
      at(45);
      await says(1, 2);
      await asleep(65);
      expect(await used()).toBe(25);
    });

    it("sleeps after the usual idle time once a person came, even across a restart", async () => {
      await pool().wake(who("garden"), ref("garden"), "automation", null);
      at(3);
      await says(1, 1, { busy: ["turn"] });
      at(5);
      await says(1, 2, { busy: ["turn"], interactedAt: start + 5_000 });
      await reload();
      at(20);
      await says(1, 3, { interactedAt: start + 5_000 });
      at(29);
      await runDurableObjectAlarm(pool());
      expect(fly.status.get("bot-garden")).toBe("running");
      at(30);
      const sleeping = runDurableObjectAlarm(pool());
      await asleep(33);
      await sleeping;
      expect(await used()).toBe(33);
    });

    it("waits for new software on its way, no longer than two minutes for a release and at Bucky's expense", async () => {
      fly.slow = false;
      const phase = (phase: string) => pool().runtimeReport(who("garden"), "bot-garden", { revision: 7, phase, box: null, claude: null, codex: null } as never);
      const run = async (generation: Generation, from: number) => {
        at(from);
        await pool().wake(who("garden"), ref("garden"), "automation", null);
        await says(generation, generation * 2, { busy: ["check"] });
        at(from + 1);
        await phase("downloading");
        await says(generation, generation * 2 + 1);
      };
      await run(1, 0);
      at(30);
      await runDurableObjectAlarm(pool());
      expect(fly.status.get("bot-garden")).toBe("running");
      expect(await used()).toBe(11);
      await phase("current");
      await vi.waitFor(() => expect(fly.status.get("bot-garden")).toBe("suspended"));
      expect(await used()).toBe(11);
      await run(2, 60);
      at(120);
      await runDurableObjectAlarm(pool());
      expect(fly.status.get("bot-garden")).toBe("running");
      at(121);
      await runDurableObjectAlarm(pool());
      expect(fly.status.get("bot-garden")).toBe("suspended");
      await run(3, 300);
      await vi.waitFor(() => expect(fly.status.get("bot-garden")).toBe("suspended"));
    });

    it("has the provider keep it up while new software is on its way, and no longer", async () => {
      fly.slow = false;
      const phase = (phase: string) => pool().runtimeReport(who("garden"), "bot-garden", { revision: 7, phase, box: null, claude: null, codex: null } as never);
      await pool().wake(who("garden"), ref("garden"), "automation", null);
      await phase("downloading");
      await says(1, 1, { busy: ["check"] });
      expect(await says(1, 2)).toEqual({ generation: 1, held: true });
      expect(fly.log).not.toContain("release bot-garden");
      await phase("current");
      await vi.waitFor(() => expect(fly.log.slice(-2)).toEqual(["release bot-garden", "suspend bot-garden"]));
    });

    it("asks a Desk that says busy again only after a while", async () => {
      idleAnswer = "busy";
      await pool().wake(who("garden"), ref("garden"), "automation", null);
      await says(1, 1, { busy: ["check"] });
      await says(1, 2);
      await vi.waitFor(() => expect(confirms).toEqual(["garden"]));
      at(9);
      await runDurableObjectAlarm(pool());
      expect(confirms).toEqual(["garden"]);
      at(10);
      await runDurableObjectAlarm(pool());
      expect(confirms).toEqual(["garden", "garden"]);
      expect(fly.status.get("bot-garden")).toBe("running");
    });
  });

  describe("a visit to a page", () => {
    const start = monthOf(Date.now()).end + 24 * 3600_000;
    let clock: ReturnType<typeof vi.spyOn>;
    const at = (seconds: number) => void clock.mockReturnValue(start + seconds * 1000);
    const second = (seconds: number) => start + seconds * 1000;
    const meter = (account = FOUNDER) => ledger(env as unknown as Env, account).meterState(account, Date.now());
    const garden = async () => (await pool().view()).cells[0]!.residents.find((r) => r.machine === "bot-garden")!;
    const alarm = async (seconds: number) => {
      at(seconds);
      await runDurableObjectAlarm(pool());
    };
    /** A bot asleep since the start, which used nothing yet. */
    const asleep = async (owner: Identity) => {
      await pool().report(owner, ref("garden"), report(0, 1));
      await withPool((instance) => (instance as unknown as { sql: SqlStorage }).sql.exec("UPDATE residents SET since = ?", start));
      await reload();
      fly.status.set("bot-garden", "suspended");
    };
    beforeEach(() => void (clock = vi.spyOn(Date, "now").mockReturnValue(start)));

    it("counts from when it started the computer until that sleeps again, which is its provider's to decide", async () => {
      await asleep(who("garden"));
      fly.visited("bot-garden", second(60));
      at(62);
      await pool().machineAwake(who("garden"), "bot-garden");
      expect(await meter()).toMatchObject({ usedSeconds: 0, runningSeconds: 2, byBot: [{ bot: "garden", seconds: 2 }] });
      await alarm(92);
      expect((await garden()).phase).toBe("running");
      fly.timedOut("bot-garden", second(94));
      await alarm(122);
      expect((await garden()).phase).toBe("asleep");
      expect(await meter()).toMatchObject({ usedSeconds: 34, runningSeconds: 0 });
      expect(await ledger(env as unknown as Env).awakeSeconds(start, Date.now())).toEqual([{ bot: "garden", seconds: 34 }]);
      expect(fly.log).toEqual([]);
    });

    it("counts each of two that the pool finds only by the second one's start, for as long as it saw them", async () => {
      await asleep(who("garden"));
      fly.visited("bot-garden", second(60));
      at(61);
      await pool().machineAwake(who("garden"), "bot-garden");
      await alarm(91);
      fly.visited("bot-garden", second(100));
      at(101);
      await pool().machineAwake(who("garden"), "bot-garden");
      fly.timedOut("bot-garden", second(130));
      await alarm(131);
      expect(await meter()).toMatchObject({ usedSeconds: 31 + 30, runningSeconds: 0 });
    });

    it("goes on as the person's use once they come, whose wake finds the computer on", async () => {
      await asleep(who("garden"));
      fly.visited("bot-garden", second(60));
      at(61);
      await pool().machineAwake(who("garden"), "bot-garden");
      at(70);
      expect(await pool().wake(who("garden"), ref("garden"), "message", null)).toEqual({ kind: "awake", generation: 1 });
      await pool().report(who("garden"), ref("garden"), report(1, 1, { busy: ["turn"], interactedAt: second(70) }));
      expect(fly.log).toEqual(["doorbell bot-garden", "hold bot-garden"]);
      at(80);
      await pool().report(who("garden"), ref("garden"), report(1, 2, { interactedAt: second(70) }));
      await alarm(90);
      expect(fly.status.get("bot-garden")).toBe("suspended");
      expect(await meter()).toMatchObject({ usedSeconds: 30, runningSeconds: 0 });
    });

    it("ends at once and costs nothing when the account has no hours left, which its Desk hears", async () => {
      await danaOn("free", 15 * 3600);
      await asleep(dana("garden"));
      fly.visited("bot-garden", second(60));
      at(62);
      await pool().machineAwake(dana("garden"), "bot-garden");
      expect(fly.log).toEqual(["close bot-garden page", "suspend bot-garden"]);
      expect(closed).toEqual([{ account: DANA, bot: "garden", why: "hours" }]);
      expect(told).toMatchObject([{ account: DANA, bot: "garden", state: { kind: "paused", reason: "plan_limit" } }]);
      expect(await meter(DANA)).toMatchObject({ usedSeconds: 15 * 3600, byBot: [{ bot: "earlier", seconds: 15 * 3600 }] });
    });

    it("closes the page after an hour that visitors had the computer on, which its Desk hears once, until it is shared again", async () => {
      await asleep(who("garden"));
      fly.visited("bot-garden", second(60));
      at(62);
      await pool().machineAwake(who("garden"), "bot-garden");
      await alarm(60 + 3599);
      expect([fly.log, closed]).toEqual([[], []]);
      await reload();
      await alarm(60 + 3600 + 30);
      expect(fly.log).toEqual(["close bot-garden page", "suspend bot-garden"]);
      expect(confirms).toEqual(["garden"]);
      expect(closed).toEqual([{ account: FOUNDER, bot: "garden", why: "visits" }]);
      expect(await meter()).toMatchObject({ usedSeconds: 3630, runningSeconds: 0 });
      await alarm(60 + 3600 + 700);
      expect(closed).toHaveLength(1);
      const share = { sprite: "bot-garden", service: "draft-0123456789ab", auth: "public" } as const;
      expect(await pool().previewAuth(who("garden"), share)).toMatchObject({ status: 200 });
      fly.visited("bot-garden", second(5000));
      at(5002);
      await pool().machineAwake(who("garden"), "bot-garden");
      await alarm(5000 + 3599);
      expect((await garden()).phase).toBe("running");
      expect(closed).toHaveLength(1);
    });

    it("adds up over several, also when the pool starts anew between them", async () => {
      await asleep(who("garden"));
      fly.visited("bot-garden", second(60));
      at(62);
      await pool().machineAwake(who("garden"), "bot-garden");
      fly.timedOut("bot-garden", second(60 + 2400));
      await alarm(60 + 2400 + 20);
      expect((await garden()).phase).toBe("asleep");
      await reload();
      fly.visited("bot-garden", second(3000));
      at(3002);
      await pool().machineAwake(who("garden"), "bot-garden");
      await alarm(3000 + 1199);
      expect(closed).toEqual([]);
      await alarm(3000 + 1200);
      expect(closed).toEqual([{ account: FOUNDER, bot: "garden", why: "visits" }]);
    });

    it("starts a new hour only once the page is open to anyone again", async () => {
      await asleep(who("garden"));
      const visitAt = async (seconds: number) => {
        fly.visited("bot-garden", second(seconds));
        at(seconds + 2);
        await pool().machineAwake(who("garden"), "bot-garden");
      };
      await visitAt(60);
      await alarm(60 + 3600);
      expect(closed).toHaveLength(1);
      const set = (auth: "public" | "sprite") => pool().previewAuth(who("garden"), { sprite: "bot-garden", service: "draft-0123456789ab", auth });
      expect(await set("sprite")).toMatchObject({ status: 200 });
      fly.refusesPages = true;
      expect(await set("public")).toMatchObject({ status: 502 });
      fly.refusesPages = false;
      await visitAt(5000);
      expect(closed).toHaveLength(2);
    });

    it("costs nothing more after that hour while its provider leaves the page open, which is tried again each time", async () => {
      await asleep(who("garden"));
      fly.visited("bot-garden", second(60));
      at(62);
      await pool().machineAwake(who("garden"), "bot-garden");
      fly.refusesPages = true;
      await alarm(60 + 3600);
      expect(fly.log).toEqual(["suspend bot-garden"]);
      expect(await meter()).toMatchObject({ usedSeconds: 3600, runningSeconds: 0 });
      fly.visited("bot-garden", second(3700));
      at(3702);
      await pool().machineAwake(who("garden"), "bot-garden");
      await alarm(3702);
      expect(fly.log).toEqual(["suspend bot-garden", "suspend bot-garden"]);
      expect(closed).toEqual([]);
      fly.refusesPages = false;
      fly.visited("bot-garden", second(3800));
      at(3802);
      await pool().machineAwake(who("garden"), "bot-garden");
      await alarm(3802);
      expect(fly.log.slice(2)).toEqual(["close bot-garden page", "suspend bot-garden"]);
      expect(closed).toEqual([{ account: FOUNDER, bot: "garden", why: "visits" }]);
      expect(await meter()).toMatchObject({ usedSeconds: 3600, runningSeconds: 0 });
    });

    it("is found as the computer asks for a new session after a long sleep, which it gets only while it runs", async () => {
      await asleep(who("garden"));
      const asks = () => pool().deliverSession(who("garden"), "bot-garden", "c".repeat(64), "bks1.token", second(900));
      expect(await asks()).toBe(false);
      expect(fly.log).toEqual([]);
      fly.visited("bot-garden", second(60));
      at(62);
      expect(await asks()).toBe(true);
      expect(fly.deliveries).toMatchObject([{ name: "bot-garden", token: "bks1.token" }]);
      expect(await meter()).toMatchObject({ runningSeconds: 2, byBot: [{ bot: "garden", seconds: 2 }] });
    });

    it("is not looked for while the pool knows why the computer is on", async () => {
      await pool().wake(who("garden"), ref("garden"), "message", null);
      const before = fly.lists;
      await pool().machineAwake(who("garden"), "bot-garden");
      await pool().report(who("garden"), ref("garden"), report(1, 1, { busy: ["turn"] }));
      await pool().machineAwake(who("garden"), "bot-garden");
      await pool().machineAwake(who("other"), "bot-garden");
      expect(fly.lists).toBe(before);
    });
  });

  it("asks again within seconds for the lease of a working bot that its provider refused, before that puts it to sleep", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const due = () => runInDurableObject(pool(), async (_, state) => ((await state.storage.getAlarm()) ?? Infinity) - Date.now());
    fly.refusesLeases = true;
    await pool().wake(who("garden"), ref("garden"), "message", null);
    await pool().report(who("garden"), ref("garden"), report(1, 1, { busy: ["turn"] }));
    await vi.waitFor(async () => expect(await due()).toBeLessThanOrEqual(5_000));
    clock.mockReturnValue(start + 5_000);
    await runDurableObjectAlarm(pool());
    expect(await due()).toBeLessThanOrEqual(5_000);
    fly.refusesLeases = false;
    clock.mockReturnValue(start + 10_000);
    await runDurableObjectAlarm(pool());
    expect(fly.log).toEqual(["doorbell bot-garden", "hold bot-garden"]);
    expect(await due()).toBeGreaterThan(5_000);
  });

  it("puts a woken machine whose box never says a word back to sleep, whatever its Desk waits for, at Bucky's expense", async () => {
    const start = monthOf(Date.now()).end + 24 * 3600_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    idleAnswer = "busy";
    await pool().wake(who("garden"), ref("garden"), "automation", null);
    clock.mockReturnValue(start + 3 * 60_000 - 1);
    await runDurableObjectAlarm(pool());
    expect(fly.status.get("bot-garden")).toBe("running");
    clock.mockReturnValue(start + 3 * 60_000);
    await runDurableObjectAlarm(pool());
    expect(fly.status.get("bot-garden")).toBe("suspended");
    expect(confirms).toEqual([]);
    expect(await ledger(env as unknown as Env).meterState(FOUNDER, Date.now())).toMatchObject({ usedSeconds: 0, heldSeconds: 0 });
  });

  it("counts a program in the cloud a minute a day and a second a run, unless the computer is on, and refuses it once the hours are used", async () => {
    const start = monthOf(Date.now()).end + 24 * 3600_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const book = ledger(env as unknown as Env, DANA);
    await danaOn("free", 15 * 3600 - 130);
    const used = async () => (await book.meterState(DANA, Date.now())).usedSeconds - (15 * 3600 - 130);
    const run = (program = "seats") => book.program(DANA, "garden", program, Date.now());
    expect([await run(), await run()]).toEqual([{ ok: true }, { ok: true }]);
    expect(await used()).toBe(62);
    await book.recordWork({ bot: "garden", generation: 1, seq: 1, fromMs: start, toMs: null });
    expect(await run()).toEqual({ ok: true });
    await book.recordWork({ bot: "garden", generation: 1, seq: 1, fromMs: start, toMs: start });
    expect(await used()).toBe(62);
    clock.mockReturnValue(start + 23 * 3600_000);
    expect([await run(), await run("prices")]).toEqual([{ ok: true }, { ok: true }]);
    expect(await used()).toBe(124);
    clock.mockReturnValue(start + 24 * 3600_000);
    expect(await run()).toMatchObject({ ok: false, reason: "plan_limit" });
    expect(await used()).toBe(124);
    await book.recordWork({ bot: "garden", generation: 2, seq: 1, fromMs: start + 24 * 3600_000, toMs: null });
    expect(await run()).toEqual({ ok: true });
    expect(await used()).toBe(184);
  });

  it("counts a new program once, though two of its runs start together", async () => {
    const start = monthOf(Date.now()).end + 24 * 3600_000;
    vi.spyOn(Date, "now").mockReturnValue(start);
    const book = ledger(env as unknown as Env, DANA);
    await danaOn("free", 0);
    expect(await Promise.all([1, 2].map(() => book.program(DANA, "garden", "seats", start)))).toEqual([{ ok: true }, { ok: true }]);
    expect((await book.meterState(DANA, start)).usedSeconds).toBe(62);
  });

  it("lets a program run on what the account has not used, though its bots hold windows of all of it", async () => {
    const start = monthOf(Date.now()).end + 24 * 3600_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const book = ledger(env as unknown as Env, DANA);
    await danaOn("free", 15 * 3600 - 120);
    expect(await book.permit(DANA, "garden", start)).toEqual({ ok: true, until: start + 120_000, running: 3 });
    expect(await book.permit(DANA, "shop", start)).toMatchObject({ ok: false, reason: "plan_limit" });
    expect(await book.program(DANA, "shop", "seats", start)).toEqual({ ok: true });
    await book.recordWork({ bot: "garden", generation: 1, seq: 1, fromMs: start, toMs: null });
    clock.mockReturnValue(start + 58_000);
    expect(await book.program(DANA, "shop", "seats", Date.now())).toEqual({ ok: true });
    clock.mockReturnValue(start + 59_000);
    expect(await book.program(DANA, "shop", "seats", Date.now())).toMatchObject({ ok: false, reason: "plan_limit" });
  });

  it("stays awake for a minute after an answer still in front, and sleeps and stops counting as soon as the person leaves", async () => {
    const start = monthOf(Date.now()).end + 24 * 3600_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const at = async (seconds: number) => {
      clock.mockReturnValue(start + seconds * 1000);
      await runDurableObjectAlarm(pool());
      return fly.status.get("bot-garden");
    };
    const say = (generation: Generation, seq: number, over: Partial<LivenessReport>) => pool().report(who("garden"), ref("garden"), report(generation, seq, over));
    const used = async () => (await ledger(env as unknown as Env).meterState(FOUNDER, Date.now())).usedSeconds;

    await pool().wake(who("garden"), ref("garden"), "message", null);
    await say(1, 1, { busy: ["turn"], interactedAt: start });
    clock.mockReturnValue(start + 5_000);
    expect(await say(1, 2, { interactedAt: start, answeredAt: start + 5_000 })).toEqual({ generation: 1, held: true });
    expect(await at(64)).toBe("running");
    expect(await at(65)).toBe("suspended");
    expect(await used()).toBe(65);

    clock.mockReturnValue(start + 100_000);
    await pool().wake(who("garden"), ref("garden"), "message", null);
    await say(2, 3, { busy: ["turn"] });
    clock.mockReturnValue(start + 104_000);
    await say(2, 4, { answeredAt: start + 104_000 });
    expect(await at(124)).toBe("running");
    expect(await say(2, 5, { answeredAt: null })).toEqual({ generation: 2, held: false });
    await vi.waitFor(() => expect(fly.status.get("bot-garden")).toBe("suspended"));
    expect(await used()).toBe(89);
  });

  it("goes on with what was up, and counting, under the tables from before", async () => {
    const start = monthOf(Date.now()).end + 24 * 3600_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    await pool().wake(who("garden"), ref("garden"), "automation", null);
    await pool().report(who("garden"), ref("garden"), report(1, 1, { busy: ["turn"] }));
    await pool().wake(who("fern"), ref("fern"), "message", null);
    await withPool(async (instance, state) => {
      state.storage.sql.exec(`
        ALTER TABLE residents DROP COLUMN awake_for;
        ALTER TABLE residents ADD COLUMN unattended INTEGER NOT NULL DEFAULT 0;
        UPDATE residents SET unattended = 1 WHERE machine = 'bot-garden';
        ALTER TABLE pending_work DROP COLUMN untilMs;
      `);
      new MachinePool(state, (instance as unknown as { env: Env }).env);
      await state.blockConcurrencyWhile(async () => {});
      expect(state.storage.sql.exec("SELECT machine, awake_for FROM residents ORDER BY machine").toArray()).toEqual([
        { machine: "bot-fern", awake_for: "person" },
        { machine: "bot-garden", awake_for: "background" },
      ]);
    });
    await reload();
    clock.mockReturnValue(start + 5_000);
    await pool().report(who("garden"), ref("garden"), report(1, 2, { freezable: true }));
    await vi.waitFor(() => expect(fly.status.get("bot-garden")).toBe("suspended"));
    expect(await ledger(env as unknown as Env).meterState(FOUNDER, Date.now())).toMatchObject({ byBot: [{ bot: "garden", seconds: 5 }] });
  });

  it("retries a lost Ledger write after a restart with the original end time", async () => {
    const start = monthOf(Date.now()).end + 24 * 3600_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const book = ledger(env as unknown as Env);
    await pool().wake(who("garden"), ref("garden"), "message", null);
    await pool().report(who("garden"), ref("garden"), report(1, 1, { busy: ["turn"] }));
    clock.mockReturnValue(start + 3_000);
    await pool().report(who("garden"), ref("garden"), report(1, 2));
    clock.mockReturnValue(start + 13_000);
    vi.spyOn(Ledger.prototype, "recordWork").mockRejectedValueOnce(new Error("Ledger unavailable"));
    await runDurableObjectAlarm(pool());
    const pending = () => withPool((_, state) => state.storage.sql.exec("SELECT toMs FROM pending_work").toArray());
    expect(await pending()).toEqual([{ toMs: start + 13_000 }]);
    await reload();
    clock.mockReturnValue(start + 25_000);
    await runDurableObjectAlarm(pool());
    expect(await pending()).toEqual([]);
    expect(await book.meterState(FOUNDER, Date.now())).toMatchObject({ usedSeconds: 13, runningSeconds: 0, heldSeconds: 0 });
  });

  it("settles running background work when the provider loses a machine", async () => {
    const start = monthOf(Date.now()).end + 24 * 3600_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    await pool().wake(who("garden"), ref("garden"), "message", null);
    await pool().report(who("garden"), ref("garden"), report(1, 1, { busy: ["land"] }));
    clock.mockReturnValue(start + 35_000);
    fly.status.set("bot-garden", "suspended");
    await runDurableObjectAlarm(pool());
    expect(await ledger(env as unknown as Env).meterState(FOUNDER, start + 100_000)).toMatchObject({ usedSeconds: 35, heldSeconds: 0, runningSeconds: 0 });
  });

  it("retries a failed suspend at its own expense, past the time that falling asleep may take", async () => {
    const start = monthOf(Date.now()).end + 24 * 3600_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const handle = fly.handle.bind(fly);
    fly.handle = (url, init) => url.endsWith("/suspend") ? new Response(null, { status: 503 }) : handle(url, init);
    await pool().wake(who("garden"), ref("garden"), "intent", null);
    await pool().report(who("garden"), ref("garden"), report(1, 1, { interactedAt: start }));
    const meter = () => ledger(env as unknown as Env).meterState(FOUNDER, Date.now());
    for (const seconds of [10, 20, 30]) {
      clock.mockReturnValue(start + seconds * 1000);
      await runDurableObjectAlarm(pool());
      expect(fly.status.get("bot-garden")).toBe("running");
    }
    expect(await meter()).toMatchObject({ usedSeconds: 20, runningSeconds: 0 });
    fly.handle = handle;
    clock.mockReturnValue(start + 70_000);
    await runDurableObjectAlarm(pool());
    expect(fly.status.get("bot-garden")).toBe("suspended");
    expect(await meter()).toMatchObject({ usedSeconds: 20, runningSeconds: 0, heldSeconds: 0 });
  });

  it("drops a report from an earlier generation or out of order", async () => {
    await pool().wake(who("garden"), ref("garden"), "message", null);
    await pool().report(who("garden"), ref("garden"), report(1, 5, { busy: ["turn"] }));
    expect(await pool().report(who("garden"), ref("garden"), report(1, 4))).toEqual({ generation: 1, held: true });
    expect(await pool().report(who("garden"), ref("garden"), report(0, 9))).toEqual({ generation: 1, held: true });
  });

  it("suspends an idle bot once its idle timeout passed, after its Desk fenced it, and records its awake stretch", async () => {
    await pool().wake(who("garden"), ref("garden"), "message", null);
    await pool().report(who("garden"), ref("garden"), report(1, 1));
    await withPool((instance) => {
      const sql = (instance as unknown as { sql: SqlStorage }).sql;
      sql.exec("UPDATE residents SET idle_since = idle_since - 60000, awake_from = awake_from - 120000");
    });
    await reload();
    await runDurableObjectAlarm(pool());
    expect(fly.status.get("bot-garden")).toBe("suspended");
    const view = await pool().view();
    expect(view.cells[0]!.residents).toEqual([{ machine: "bot-garden", bot: "garden", phase: "asleep", standing: null, wakeMs: null }]);
    const seconds = await ledger(env as unknown as Env).awakeSeconds(0, Date.now() + 1);
    expect(seconds.map((s) => s.bot)).toEqual(["garden"]);
    expect(seconds[0]!.seconds).toBeGreaterThanOrEqual(120);
  });

  it("answers paused and takes no slot when the account's compute hours are used up (A20)", async () => {
    await danaOn("free", 15 * 3600);
    expect(await pool().wake(dana("notes"), ref("notes"), "message", null)).toEqual({
      kind: "paused", reason: "plan_limit",
      message: "This month’s 15 compute hours on Free are used up.", resetsAt: monthOf(Date.now()).end,
    });
    expect(fly.log).toEqual([]);
    expect(fly.status.get("bot-notes")).not.toBe("running");
  });

  it("goes on in shorter windows to the last second, then pauses the bot there and tells its Desk (A20)", async () => {
    const start = monthOf(Date.now()).end + 8 * 24 * 3600_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    await danaOn("free", 15 * 3600 - 600);
    expect(await pool().wake(dana("notes"), ref("notes"), "message", null)).toMatchObject({ kind: "waking" });
    await pool().report(dana("notes"), ref("notes"), report(1, 1, { busy: ["turn"] }));
    const windows: number[] = [];
    for (let at = 0; at < 600; at += 60) {
      clock.mockReturnValue(start + at * 1000);
      await reload();
      await runDurableObjectAlarm(pool());
      const [permit] = await promised();
      if (permit!.ms / 1000 !== windows.at(-1)) windows.push(permit!.ms / 1000);
    }
    expect(windows).toEqual([300, 420, 480, 540, 600]);
    expect(fly.status.get("bot-notes")).toBe("running");
    expect(told).toEqual([]);
    clock.mockReturnValue(start + 605_000);
    await runDurableObjectAlarm(pool());
    expect(fly.status.get("bot-notes")).toBe("suspended");
    expect(told).toEqual([{ account: DANA, bot: "notes", state: { kind: "paused", reason: "plan_limit", message: "This month’s 15 compute hours on Free are used up.", resetsAt: monthOf(start).end } }]);
    expect(await promised()).toEqual([]);
    expect(await ledger(env as unknown as Env, DANA).meterState(DANA, Date.now())).toMatchObject({
      usedSeconds: 15 * 3600, byBot: [{ bot: "earlier", seconds: 15 * 3600 - 600 }, { bot: "notes", seconds: 600 }],
    });
  });

  it("charges the last minute once however many bots start and go on in it, through lost permits and a restart", async () => {
    const start = monthOf(Date.now()).end + 8 * 24 * 3600_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    fly.limit = 10;
    await danaOn("plus", 80 * 3600 - 120);
    const bots = ["a", "b", "c", "d"];
    expect(await pool().wake(dana("a"), ref("a"), "message", null)).toMatchObject({ kind: "waking" });
    await pool().report(dana("a"), ref("a"), report(1, 1, { busy: ["turn"] }));
    clock.mockReturnValue(start + 60_000);
    await pool().report(dana("a"), ref("a"), report(1, 2));
    await withPool((instance) => (instance as unknown as { sql: SqlStorage }).sql.exec("UPDATE residents SET idle_since = idle_since - 60000"));
    await reload();
    await runDurableObjectAlarm(pool());
    const book = ledger(env as unknown as Env, DANA);
    expect(await book.meterState(DANA, Date.now())).toMatchObject({ usedSeconds: 80 * 3600 - 60, heldSeconds: 0 });

    const answers = await Promise.all(bots.map((bot) => pool().wake(dana(bot), ref(bot), "message", null)));
    const running = bots.filter((_, i) => answers[i]!.kind === "waking");
    expect(answers.map((a) => a.kind).toSorted()).toEqual(["paused", "paused", "paused", "waking"]);
    const generation = running[0] === "a" ? 2 : 1;
    await pool().report(dana(running[0]!), ref(running[0]!), report(generation, 3, { busy: ["turn"] }));
    vi.spyOn(Ledger.prototype, "permit").mockRejectedValue(new Error("Ledger unavailable"));
    clock.mockReturnValue(start + 90_000);
    await runDurableObjectAlarm(pool());
    vi.spyOn(Ledger.prototype, "recordWork").mockRejectedValueOnce(new Error("Ledger unavailable"));
    clock.mockReturnValue(start + 125_000);
    await reload();
    await runDurableObjectAlarm(pool());
    expect(fly.running()).toEqual([]);
    expect(await book.meterState(DANA, Date.now())).toMatchObject({ usedSeconds: 80 * 3600 - 60, runningSeconds: 60 });
    clock.mockReturnValue(start + 140_000);
    await runDurableObjectAlarm(pool());
    expect(await book.meterState(DANA, Date.now())).toMatchObject({ usedSeconds: 80 * 3600, runningSeconds: 0, heldSeconds: 0 });
  });

  it("starts nothing, and stops a running bot at the end of its permit, while the Ledger cannot say there is time", async () => {
    const start = monthOf(Date.now()).end + 8 * 24 * 3600_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    await danaOn("plus", 0);
    await pool().wake(dana("notes"), ref("notes"), "message", null);
    await pool().report(dana("notes"), ref("notes"), report(1, 1, { busy: ["turn"] }));
    const permit = vi.spyOn(Ledger.prototype, "permit").mockRejectedValue(new Error("Ledger unavailable"));
    expect(await pool().wake(dana("garden"), ref("garden"), "message", null)).toEqual({ kind: "failed", message: "This account's compute time could not be checked. Try again in a minute." });
    expect(fly.running()).toEqual(["bot-notes"]);
    clock.mockReturnValue(start + 899_000);
    await runDurableObjectAlarm(pool());
    expect(fly.running()).toEqual(["bot-notes"]);
    clock.mockReturnValue(start + 901_000);
    await runDurableObjectAlarm(pool());
    expect(fly.running()).toEqual([]);
    expect(told).toEqual([{ account: DANA, bot: "notes", state: { kind: "stopped" } }]);
    permit.mockRestore();
    expect(await pool().wake(dana("notes"), ref("notes"), "message", null)).toMatchObject({ kind: "waking" });
    expect(await ledger(env as unknown as Env, DANA).meterState(DANA, Date.now())).toMatchObject({ usedSeconds: 900 });
  });

  it("asks a Ledger that a deploy just reset again before it gives up", async () => {
    await danaOn("plus", 0);
    vi.spyOn(Ledger.prototype, "permit").mockRejectedValueOnce(new Error("Durable Object reset because its code was updated."));
    expect(await pool().wake(dana("notes"), ref("notes"), "message", null)).toMatchObject({ kind: "waking" });
  });

  it("asks for a permit at its next alarm for a bot that was running before the meter", async () => {
    await danaOn("plus", 0);
    await pool().wake(dana("notes"), ref("notes"), "message", null);
    await pool().report(dana("notes"), ref("notes"), report(1, 1, { busy: ["turn"] }));
    const permits = () => runInDurableObject(ledger(env as unknown as Env, DANA), (_, state) => state.storage.sql.exec<{ bot: string }>("SELECT bot FROM permits").toArray());
    await runInDurableObject(ledger(env as unknown as Env, DANA), (_, state) => void state.storage.sql.exec("DELETE FROM permits"));
    await withPool((instance) => (instance as unknown as { sql: SqlStorage }).sql.exec("UPDATE residents SET permit_until = NULL"));
    await reload();
    await runDurableObjectAlarm(pool());
    expect(await permits()).toEqual([{ bot: "notes" }]);
    expect(fly.status.get("bot-notes")).toBe("running");
  });

  it("leaves an idle bot running when its Desk says work arrived since its report", async () => {
    idleAnswer = "busy";
    await pool().wake(who("garden"), ref("garden"), "message", null);
    await pool().report(who("garden"), ref("garden"), report(1, 1));
    await withPool((instance) => (instance as unknown as { sql: SqlStorage }).sql.exec("UPDATE residents SET idle_since = idle_since - 60000"));
    await reload();
    await runDurableObjectAlarm(pool());
    expect(fly.status.get("bot-garden")).toBe("running");
    expect(fly.log).not.toContain("suspend bot-garden");
  });

  it("wakes a bot wanted again while it falls asleep, even once the provider no longer lists it as running", async () => {
    await pool().wake(who("garden"), ref("garden"), "message", null);
    await pool().report(who("garden"), ref("garden"), report(1, 1));
    await withPool((instance) => (instance as unknown as { sql: SqlStorage }).sql.exec("UPDATE residents SET idle_since = idle_since - 60000"));
    await reload();
    fly.slow = true;
    const slept = runDurableObjectAlarm(pool());
    await vi.waitFor(() => expect(fly.stopping.has("bot-garden")).toBe(true));
    await pool().report(who("fern"), ref("fern"), report(0, 1));
    expect(await pool().wake(who("garden"), ref("garden"), "message", "s1")).toEqual({ kind: "queued", ahead: 0, behind: "cell" });
    fly.asleep("bot-garden");
    await slept;
    expect(fly.status.get("bot-garden")).toBe("running");
    expect(told).toEqual([{ account: "owner", bot: "garden", state: { kind: "admitted", generation: 2 } }]);
  });

  it("tells the Desk of a wake let out of the line as it rings, as the box can say hello before the doorbell answers", async () => {
    await pool().wake(who("garden"), ref("garden"), "message", null);
    await pool().report(who("garden"), ref("garden"), report(1, 1));
    await withPool((instance) => (instance as unknown as { sql: SqlStorage }).sql.exec("UPDATE residents SET idle_since = idle_since - 60000"));
    await reload();
    fly.slow = true;
    const slept = runDurableObjectAlarm(pool());
    await vi.waitFor(() => expect(fly.stopping.has("bot-garden")).toBe(true));
    await pool().wake(who("garden"), ref("garden"), "message", "s1");
    let hold = () => {};
    fly.leasing = new Promise((resolve) => (hold = resolve));
    fly.asleep("bot-garden");
    await vi.waitFor(() => expect(told).toEqual([{ account: "owner", bot: "garden", state: { kind: "admitted", generation: 2 } }]));
    hold();
    await slept;
  });

  it("puts no machine to sleep while its doorbell has no answer, nor right after one", async () => {
    fly.stopping.add("bot-garden");
    const woken = pool().wake(who("garden"), ref("garden"), "intent", null);
    await vi.waitFor(() => expect(fly.log).toEqual(["doorbell bot-garden"]));
    await pool().report(who("garden"), ref("garden"), report(1, 1));
    const waitedLong = () => withPool((instance) => {
      const { cells } = instance as unknown as { cells: Map<string, { state: CellState }> };
      for (const cell of cells.values()) cell.state = { ...cell.state, residents: new Map([...cell.state.residents].map(([name, r]) => [name, { ...r, idleSince: r.idleSince! - 60_000 }])) };
    });
    await waitedLong();
    await withPool((instance) => instance.alarm());
    fly.asleep("bot-garden");
    expect(await woken).toEqual({ kind: "waking", generation: 1 });
    await withPool((instance) => instance.alarm());
    expect(fly.log).not.toContain("suspend bot-garden");
    await waitedLong();
    await withPool((instance) => instance.alarm());
    expect(fly.log).toContain("suspend bot-garden");
  });

  it("rings a machine something else is putting to sleep, and holds it once it runs", async () => {
    fly.stopping.add("bot-garden");
    const woken = pool().wake(who("garden"), ref("garden"), "message", "s1");
    await vi.waitFor(() => expect(fly.log).toEqual(["doorbell bot-garden"]));
    fly.asleep("bot-garden");
    expect(await woken).toEqual({ kind: "waking", generation: 1 });
    expect(fly.log).toEqual(["doorbell bot-garden", "hold bot-garden"]);
  });

  it("puts bots to sleep side by side, asking each Desk once however long its machine takes to get ready", async () => {
    let ready = false;
    idleAnswer = () => ready;
    for (const bot of ["garden", "fern"]) {
      await pool().wake(who(bot), ref(bot), "message", null);
      await pool().report(who(bot), ref(bot), report(1, 1));
    }
    await withPool((instance) => (instance as unknown as { sql: SqlStorage }).sql.exec("UPDATE residents SET idle_since = idle_since - 60000"));
    await reload();
    const slept = runDurableObjectAlarm(pool());
    await vi.waitFor(() => expect(confirms.toSorted()).toEqual(["fern", "garden"]));
    await pool().report(who("moss"), ref("moss"), report(0, 1));
    expect(confirms.toSorted()).toEqual(["fern", "garden"]);
    ready = true;
    await slept;
    await vi.waitFor(() => expect([fly.status.get("bot-garden"), fly.status.get("bot-fern")]).toEqual(["suspended", "suspended"]));
  });

  describe("a bot on a slow host", () => {
    const HALF_AN_HOUR = 30 * 60_000;
    const start = monthOf(Date.now()).end + 5 * 24 * 3600_000;
    let clock: { mockReturnValue(at: number): unknown };
    let time: number;
    const passes = (ms: number) => void clock.mockReturnValue((time += ms));
    const machine = async () => (await pool().view()).cells[0]!.residents.find((r) => r.machine === "bot-garden")!;
    const alarm = async () => {
      await runDurableObjectAlarm(pool());
      await vi.waitFor(() => withPool((instance) => expect((instance as unknown as { moving: boolean }).moving).toBe(false)));
    };

    beforeEach(() => {
      time = start;
      clock = vi.spyOn(Date, "now").mockReturnValue(start);
      idleAnswer = "restartable";
    });

    /** Wakes the bot as often as given, each time a minute into its sleep and with the wake taking `ms`. */
    async function sleeper(ms: number, times = 3, by = who("garden")): Promise<void> {
      const handle = fly.handle.bind(fly);
      fly.handle = (url, init) => {
        if (url.endsWith("/doorbell")) passes(ms);
        return handle(url, init);
      };
      for (let generation = 1; generation <= times; generation++) {
        passes(60_000);
        await pool().wake(by, ref("garden"), "message", null);
        fly.startedAt.set("bot-garden", time);
        await pool().report(by, ref("garden"), report(generation, 1));
        passes(11_000);
        await alarm();
        expect(await machine()).toMatchObject({ phase: "asleep" });
      }
      fly.handle = handle;
      fly.log.length = 0;
    }

    it("starts anew on another once asleep for half an hour, sleeps again, and costs its account nothing", async () => {
      await sleeper(4_000);
      const used = async () => (await ledger(env as unknown as Env).meterState(FOUNDER, time)).usedSeconds;
      const before = await used();
      expect(await machine()).toMatchObject({ wakeMs: 4_000 });
      passes(HALF_AN_HOUR - 1_000);
      await alarm();
      expect(fly.log).toEqual([]);
      passes(1_000);
      await alarm();
      expect(fly.log.filter((l) => !l.startsWith("hold"))).toEqual(["stop bot-garden cold", "doorbell bot-garden"]);
      expect(await machine()).toMatchObject({ phase: "waking", wakeMs: null });
      expect(told).toEqual([{ account: "owner", bot: "garden", state: { kind: "admitted", generation: 4 } }]);

      await pool().report(who("garden"), ref("garden"), report(4, 1));
      passes(11_000);
      await alarm();
      expect(fly.status.get("bot-garden")).toBe("suspended");
      passes(HALF_AN_HOUR);
      await alarm();
      expect(fly.log.filter((l) => l.startsWith("stop"))).toHaveLength(1);
      expect(await used()).toBe(before);
    });

    it.each([
      ["wakes quickly", async () => sleeper(2_000)],
      ["left something running", async () => {
        idleAnswer = "fenced";
        await sleeper(4_000);
      }],
      ["was woken since by something else", async () => {
        await sleeper(4_000);
        fly.startedAt.set("bot-garden", time + 60_000);
      }],
      ["runs again by something else", async () => {
        await sleeper(4_000);
        fly.status.set("bot-garden", "running");
        fly.unlisted.add("bot-garden");
      }],
      ["has the switch turned off", async () => {
        await pool().setSettings({ ...DEFAULT_SETTINGS, sleep: { ...DEFAULT_SETTINGS.sleep, slowWakeMs: 0 } }, []);
        await sleeper(4_000);
      }],
    ])("stays where it is when it %s", async (_why, given) => {
      await given();
      for (const _ of [1, 2, 3]) {
        passes(HALF_AN_HOUR);
        await alarm();
      }
      expect(fly.log).toEqual([]);
      expect(told).toEqual([]);
    });

    it("stays where it is, unmentioned, while its account has no time left", async () => {
      await danaOn("free", 0);
      await sleeper(4_000, 3, dana("garden"));
      await ledger(env as unknown as Env, DANA).recordWork({ bot: "earlier", generation: 1, seq: 2, fromMs: start, toMs: start + 15 * 3600_000 });
      passes(HALF_AN_HOUR);
      await alarm();
      expect(fly.log).toEqual([]);
      expect(told).toEqual([]);
    });

    it("answers a message sent while it moves with its new machine", async () => {
      await sleeper(4_000);
      let stopped = () => {};
      fly.stops = new Promise((done) => (stopped = done));
      passes(HALF_AN_HOUR);
      const moves = alarm();
      await vi.waitFor(() => expect(fly.log).toEqual(["stop bot-garden cold"]));
      expect(await pool().wake(who("garden"), ref("garden"), "message", "s1")).toEqual({ kind: "queued", ahead: 0, behind: "cell" });
      stopped();
      await moves;
      expect(fly.log.filter((l) => l.startsWith("doorbell"))).toEqual(["doorbell bot-garden"]);
      expect(told).toEqual([{ account: "owner", bot: "garden", state: { kind: "admitted", generation: 4 } }]);
    });

    it("stays asleep where it is after a stop the provider refused", async () => {
      await sleeper(4_000);
      const handle = fly.handle.bind(fly);
      fly.handle = (url, init) => (url.endsWith("/stop") ? new Response(null, { status: 503 }) : handle(url, init));
      passes(HALF_AN_HOUR);
      await alarm();
      expect(await machine()).toMatchObject({ phase: "asleep", wakeMs: 4_000 });
      expect(fly.log).toEqual([]);
    });
  });

  it("at a limit of 2, keeps a free slot by suspending the idle bot, never a busy or watched one (A26)", async () => {
    await pool().setSettings(DEFAULT_SETTINGS, [{ provider: "sprites", cell: ORG, settings: { reserve: 0, spares: 0, state: "open" } }]);
    await pool().wake(who("busy"), ref("busy"), "message", null);
    await pool().report(who("busy"), ref("busy"), report(1, 1, { busy: ["turn"] }));
    await pool().wake(who("idle"), ref("idle"), "message", null);
    await pool().report(who("idle"), ref("idle"), report(1, 1));
    await vi.waitFor(() => expect(fly.status.get("bot-idle")).toBe("suspended"));
    expect(fly.status.get("bot-busy")).toBe("running");
  });

  it("at a limit of 2 with both bots busy, queues a third and starts it at the first free slot (A26)", async () => {
    await pool().setSettings(DEFAULT_SETTINGS, [{ provider: "sprites", cell: ORG, settings: { reserve: 0, spares: 0, state: "open" } }]);
    for (const bot of ["a", "b"]) {
      await pool().wake(who(bot), ref(bot), "message", null);
      await pool().report(who(bot), ref(bot), report(1, 1, { busy: ["turn"] }));
    }
    expect(await pool().wake(who("c"), ref("c"), "message", "s9")).toEqual({ kind: "queued", ahead: 0, behind: "cell" });
    expect(fly.status.has("bot-c")).toBe(false);
    await pool().report(who("a"), ref("a"), report(1, 2));
    await withPool((instance) => (instance as unknown as { sql: SqlStorage }).sql.exec("UPDATE residents SET idle_since = idle_since - 60000 WHERE machine = 'bot-a'"));
    await reload();
    await runDurableObjectAlarm(pool());
    // The report may have begun this already, and the alarm does not wait for work begun elsewhere.
    await vi.waitFor(() => expect(fly.status.get("bot-c")).toBe("running"));
    expect(fly.status.get("bot-a")).toBe("suspended");
    expect(confirms).toEqual(["a"]);
    expect(told).toEqual([{ account: "owner", bot: "c", state: { kind: "admitted", generation: 1 } }]);
  });

  it("at a limit of 2, wakes a third bot at once on the slot of one that only lingers after its answer", async () => {
    await pool().setSettings({ ...DEFAULT_SETTINGS, pool: { ...DEFAULT_SETTINGS.pool, freeSlotMargin: 0 } }, [{ provider: "sprites", cell: ORG, settings: { reserve: 0, spares: 0, state: "open" } }]);
    for (const [bot, over] of [["busy", { busy: ["turn"] }], ["answered", { answeredAt: Date.now() }]] as const) {
      await pool().wake(who(bot), ref(bot), "message", null);
      await pool().report(who(bot), ref(bot), report(1, 1, over));
    }
    expect(fly.status.get("bot-answered")).toBe("running");
    expect(await pool().wake(who("c"), ref("c"), "message", null)).toEqual({ kind: "waking", generation: 1 });
    expect([fly.status.get("bot-busy"), fly.status.get("bot-answered"), fly.status.get("bot-c")]).toEqual(["running", "suspended", "running"]);
    expect(confirms).toEqual(["answered"]);
  });

  it("counts a Sprite running that the pool thought asleep, so it never overcommits", async () => {
    await pool().setSettings(DEFAULT_SETTINGS, [{ provider: "sprites", cell: ORG, settings: { reserve: 0, spares: 0, state: "open" } }]);
    fly.status.set("bot-stray", "running");
    fly.status.set("bot-other", "running");
    expect(await pool().wake(who("garden"), ref("garden"), "message", null)).toEqual({ kind: "queued", ahead: 0, behind: "cell" });
    expect(fly.status.has("bot-garden")).toBe(false);
  });

  it("follows the provider's own limit when the cell's setting is higher, so a third bot waits at Fly's limit of 2", async () => {
    for (const bot of ["a", "b"]) {
      await pool().wake(who(bot), ref(bot), "message", null);
      await pool().report(who(bot), ref(bot), report(1, 1, { busy: ["turn"] }));
    }
    await reload();
    fly.log.length = 0;
    expect(await pool().wake(who("c"), ref("c"), "message", null)).toEqual({ kind: "queued", ahead: 0, behind: "cell" });
    expect(fly.log).toEqual([]);
  });

  it("tries a wake the provider refused once more after a reconcile, then puts it in line instead of calling it waking", async () => {
    await pool().wake(who("a"), ref("a"), "message", null);
    fly.status.set("bot-late", "running");
    fly.unlisted.add("bot-late");
    expect(await pool().wake(who("b"), ref("b"), "message", "s2")).toEqual({ kind: "queued", ahead: 0, behind: "cell" });
    expect(fly.status.has("bot-b")).toBe(false);
    expect(fly.log.slice(2)).toEqual(["hold bot-b", "doorbell bot-b", "release bot-b", "hold bot-b", "doorbell bot-b", "release bot-b"]);
  });

  it("keeps a bot that woke while the provider's list was on its way, so its idle reports still put its machine to sleep", async () => {
    await pool().report(who("b"), ref("b"), report(0, 1));
    await pool().wake(who("a"), ref("a"), "message", null);
    await withPool((instance) => {
      for (const cell of (instance as unknown as { cells: Map<string, { reconciledAt: number }> }).cells.values()) cell.reconciledAt -= 60_000;
    });
    fly.listing = true;
    const reconciled = runDurableObjectAlarm(pool());
    await new Promise((later) => setTimeout(later, 20));
    await pool().wake(who("b"), ref("b"), "message", null);
    expect(await pool().report(who("b"), ref("b"), report(1, 1, { busy: ["turn"] }))).toEqual({ generation: 1, held: true });
    fly.listing = false;
    await reconciled;
    await pool().report(who("b"), ref("b"), report(1, 2));
    await vi.waitFor(() => expect(fly.status.get("bot-b")).toBe("suspended"));
  });

  it("wakes a sleeping bot at once though the pool, just back in memory, has yet to read what runs at the provider", async () => {
    await pool().report(who("a"), ref("a"), report(0, 1));
    await reload();
    fly.listing = true;
    expect(await pool().wake(who("a"), ref("a"), "message", null)).toEqual({ kind: "waking", generation: 1 });
    expect(fly.status.get("bot-a")).toBe("running");
    fly.listing = false;
    await vi.waitFor(async () => expect((await pool().view()).cells[0]!.residents).toMatchObject([{ machine: "bot-a", phase: "waking" }]));
  });

  it("reads what runs first when no slot looks free, and takes one that turns out to be", async () => {
    await pool().setSettings(DEFAULT_SETTINGS, [{ provider: "sprites", cell: ORG, settings: { reserve: 0, spares: 0, state: "open" } }]);
    for (const bot of ["a", "b"]) {
      await pool().wake(who(bot), ref(bot), "message", null);
      await pool().report(who(bot), ref(bot), report(1, 1, { busy: ["turn"] }));
    }
    fly.asleep("bot-a");
    await withPool((instance) => (instance as unknown as { sql: SqlStorage }).sql.exec("UPDATE residents SET since = since - 60000"));
    await reload();
    fly.listing = true;
    fly.log.length = 0;
    const woken = pool().wake(who("c"), ref("c"), "message", null);
    await new Promise((later) => setTimeout(later, 20));
    expect(fly.log).toEqual([]);
    fly.listing = false;
    expect(await woken).toEqual({ kind: "waking", generation: 1 });
  });

  it("registers a cell its token reads, at Fly's own limit, keeping the token only sealed", async () => {
    await withPool((_, state) => void state.storage.sql.exec("DELETE FROM cells"));
    await reload();
    expect(await pool().registerCell("sprites", ORG, "cell-token-1", null)).toEqual({ ok: true, runningLimit: 2 });
    const row = await withPool((_, state) => state.storage.sql.exec("SELECT settings, sealed_token, provider_limit FROM cells WHERE cell = ?", ORG).toArray()[0]!);
    expect(JSON.parse(String(row.settings))).toEqual({ reserve: 2, spares: 1, state: "open" });
    expect(row.provider_limit).toBe(2);
    expect(String(row.sealed_token)).not.toContain("cell-token-1");
  });

  it("refuses a cell whose token reads another organization", async () => {
    expect(await pool().registerCell("sprites", "bot-other", "cell-token-1", null)).toEqual({ error: "The token does not read bot-other: This token reads bot-979, not bot-other" });
  });

  it("adopts a bot that was running before the pool on its first report, at the pool's next generation", async () => {
    fly.status.set("bot-garden", "running");
    expect(await pool().report(who("garden"), ref("garden"), report(0, 1, { busy: ["box"] }))).toEqual({ generation: 1, held: false });
    expect(await pool().report(who("garden"), ref("garden"), report(1, 2, { busy: ["box"] }))).toEqual({ generation: 1, held: true });
    await vi.waitFor(() => expect(fly.log).toEqual(["hold bot-garden"]));
  });

  it("takes no wake from a Desk for what only the pool itself does", async () => {
    await pool().report(who("garden"), ref("garden"), report(0, 1));
    const { account, bot } = who("garden");
    for (const why of ["create", "move"] as const) {
      expect(await pool().wakeOwned({ account, bot }, "bot-garden", why, null)).toEqual({ kind: "failed", message: "Invalid wake request." });
    }
    expect(await pool().wakeOwned({ account, bot }, "bot-garden", "intent", null)).toMatchObject({ kind: "waking" });
  });

  it("places a new bot by forking its machine under the name its Desk proposed, once", async () => {
    await sellAll();
    expect(await pool().placeMachine(who("fern"), "bot-fern")).toEqual({ machine: ref("fern") });
    expect(await pool().placeMachine(who("fern"), "bot-fern")).toEqual({ machine: ref("fern") });
    expect(fly.log).toEqual(["fork bot-fern"]);
  });

  it("starts a placed machine through admission, with its token only on the machine", async () => {
    await sellAll();
    await pool().placeMachine(who("fern"), "bot-fern");
    const start = { argv: ["python3", "-I", "remote.py", "bot"], env: { BOT_GIT_NAME: "owner" }, timeoutMs: 60_000 };
    expect(await pool().makeMachine(who("fern"), ref("fern"), { name: "Fern", warm: null }, "sg_token", start)).toEqual({ kind: "made", machine: ref("fern"), generation: 1 });
    expect(fly.execs).toEqual([{ name: "bot-fern", argv: ["python3", "-I", "remote.py", "bot"], env: { BOT_GIT_NAME: "owner", BOT_TOKEN: "sg_token" } }]);
    expect(fly.log).toEqual(["fork bot-fern", "hold bot-fern", "exec bot-fern python3"]);
    expect(await pool().makeMachine(who("other"), ref("fern"), { name: "x", warm: null }, "t", start)).toEqual({ error: "provider", message: "bot-fern is not this bot's machine." });
  });

  it("keeps a spare ready in the cell, booted once and asleep, and gives it to the next new bot", async () => {
    await pool().setSettings(DEFAULT_SETTINGS, [{ provider: "sprites", cell: ORG, settings: { reserve: 0, spares: 1, state: "open" } }]);
    await pool().placeMachine(who("fern"), "bot-fern");
    await runDurableObjectAlarm(pool());
    const spare = [...fly.status.keys()].find((n) => n.startsWith("spare-"))!;
    expect(fly.status.get(spare)).toBe("suspended");
    expect(fly.log.filter((l) => l.includes(spare))).toEqual([`fork ${spare}`, `exec ${spare} true`, `suspend ${spare}`]);
    const claimed = await pool().placeMachine(who("moss"), "bot-moss");
    expect(claimed).toEqual({ machine: { provider: "sprites", cell: ORG, name: spare, origin: spriteUrl(ORG, spare) } });
    expect(fly.log.filter((l) => l === "fork bot-moss")).toEqual([]);
    await reload();
    expect(await pool().ownedMachine(who("moss"), spare)).toMatchObject({ name: spare });
  });

  it("answers a create past the account's busy share as waiting, never past the limit", async () => {
    await sellAll(0, 2);
    for (const bot of ["a", "b"]) {
      await pool().wake(who(bot), ref(bot), "message", null);
      await pool().report(who(bot), ref(bot), report(1, 1, { busy: ["turn"] }));
    }
    await pool().placeMachine(who("fern"), "bot-fern");
    const start = { argv: ["true"], env: {}, timeoutMs: 1000 };
    expect(await pool().makeMachine(who("fern"), ref("fern"), { name: "Fern", warm: null }, "t", start)).toEqual({ kind: "waiting", ahead: 0, behind: "account", share: 2 });
    expect(fly.execs).toEqual([]);
  });

  it("hands a queued create back to its Desk once a slot frees, without ringing a box that is not set up yet", async () => {
    await sellAll(0, 2);
    for (const bot of ["a", "b"]) {
      await pool().wake(who(bot), ref(bot), "message", null);
      await pool().report(who(bot), ref(bot), report(1, 1, { busy: ["turn"] }));
    }
    await pool().placeMachine(who("fern"), "bot-fern");
    const start = { argv: ["true"], env: {}, timeoutMs: 1000 };
    await pool().makeMachine(who("fern"), ref("fern"), { name: "Fern", warm: null }, "t", start);
    told.length = 0;
    fly.log.length = 0;
    await pool().report(who("a"), ref("a"), report(1, 2, { busy: [] }));
    await pool().leave(ref("a"));
    await vi.waitFor(() => expect(told).toEqual([{ account: "owner", bot: "fern", state: { kind: "admitted", generation: 1, why: "create" } }]));
    expect(fly.log.filter((l) => l.includes("bot-fern"))).toEqual(["hold bot-fern"]);
    const resume = () => exports.GatewayRpc.makeMachine(FOUNDER, who("fern").bot, ref("fern"), { name: "Fern", warm: null }, null);
    expect(await resume()).toMatchObject({ kind: "made", machine: ref("fern"), generation: 1 });
    expect(await resume()).toHaveProperty("error");
    expect(fly.execs.map((e) => e.name)).toEqual(["bot-fern"]);
    expect(fly.log.filter((l) => l.includes("bot-fern"))).toEqual(["hold bot-fern", "exec bot-fern python3"]);
  });

  it("refuses a share of no bots and a negative reserve", async () => {
    await pool().wake(who("garden"), ref("garden"), "message", null);
    expect(await pool().setSettings({ ...DEFAULT_SETTINGS, providers: { sprites: { perAccount: 0 } } }, [{ provider: "sprites", cell: ORG, settings: { reserve: -1, spares: 0, state: "open" } }])).toEqual({
      problems: ["bot-979.reserve must be a number of 0 or more.", "sprites: bots of one account running at once must be a whole number of 1 or more."],
    });
  });

  it("retires a cell: no spares, its spare destroyed, retired once its last bot leaves, and Reopen undoes it, never the last open cell", async () => {
    await pool().setSettings(DEFAULT_SETTINGS, [{ provider: "sprites", cell: ORG, settings: { reserve: 0, spares: 1, state: "open" } }]);
    await pool().wake(who("garden"), ref("garden"), "message", null);
    await runDurableObjectAlarm(pool());
    const spare = [...fly.status.keys()].find((n) => n.startsWith("spare-"))!;
    expect(await pool().setCellState("sprites", ORG, "draining")).toEqual({ error: "This is the only cell taking new bots. Register another before retiring it." });

    await addCell("bot-standby");
    expect(await pool().setCellState("sprites", ORG, "draining")).toEqual({ ok: true });
    expect(fly.log.at(-1)).toBe(`destroy ${spare}`);
    const cellOf = async (cell: string) => (await pool().view()).cells.find((c) => c.cell === cell)!;
    expect([(await cellOf(ORG)).settings.state, (await cellOf(ORG)).residents.map((r) => r.machine)]).toEqual(["draining", ["bot-garden"]]);
    await runDurableObjectAlarm(pool());
    expect([...fly.status.keys()].filter((n) => n.startsWith("spare-"))).toEqual([]);

    await pool().leave(ref("garden"));
    expect((await cellOf(ORG)).settings.state).toBe("retired");
    expect(await pool().setCellState("sprites", ORG, "open")).toEqual({ ok: true });
    expect((await cellOf(ORG)).settings.state).toBe("open");
  });

  it("forgets a bot that left, ending its stretch", async () => {
    await pool().wake(who("garden"), ref("garden"), "message", null);
    await withPool((instance) => (instance as unknown as { sql: SqlStorage }).sql.exec("UPDATE residents SET awake_from = awake_from - 60000"));
    await reload();
    await pool().leave(ref("garden"));
    expect((await pool().view()).cells[0]!.residents).toEqual([]);
    expect((await ledger(env as unknown as Env).awakeSeconds(0, Date.now() + 1)).map((s) => s.bot)).toEqual(["garden"]);
  });
});

describe("how many of an account's bots run at once", () => {
  const names = (n: number) => Array.from({ length: n }, (_, i) => `n${i + 1}`);
  const wakeAll = async (bots: string[]) => {
    const answers = [];
    for (const bot of bots) {
      answers.push(await pool().wake(dana(bot), ref(bot), "message", null));
      await pool().report(dana(bot), ref(bot), report(1, 1, { busy: ["turn"] }));
    }
    return answers;
  };
  const start = monthOf(Date.now()).end + 8 * 24 * 3600_000;
  let clock: { mockReturnValue(at: number): unknown };
  let time: number;
  /** The bot's work ends, and it sleeps. */
  const rests = async (bot: string) => {
    await pool().report(dana(bot), ref(bot), report(1, 2));
    clock.mockReturnValue((time += 11_000));
    await runDurableObjectAlarm(pool());
    await vi.waitFor(() => expect(fly.status.get(`bot-${bot}`)).toBe("suspended"));
  };

  beforeEach(async () => {
    time = start;
    clock = vi.spyOn(Date, "now").mockReturnValue(start);
    fly.limit = 20;
    await sellAll();
  });

  it.each([["free", 3], ["plus", 10]])("lets %s run %i, the next one waiting at no cost until a slot frees", async (plan, running) => {
    await danaOn(plan, 0);
    const bots = names(running + 1);
    for (const bot of bots) expect(await pool().placeMachine(dana(bot), `bot-${bot}`)).toEqual({ machine: ref(bot) });
    expect(fly.running()).toEqual([]);
    const answers = await wakeAll(bots);
    expect(answers.slice(0, -1).every((a) => a.kind === "waking")).toBe(true);
    expect(answers.at(-1)).toEqual({ kind: "queued", ahead: 0, behind: "account", share: running });
    const last = bots.at(-1)!;
    expect(fly.running()).toHaveLength(running);
    await vi.waitFor(async () => expect((await promised()).map((p) => p.bot)).not.toContain(last));
    expect((await ledger(env as unknown as Env, DANA).meterState(DANA, Date.now())).byBot.map((b) => b.bot)).not.toContain(last);
    await pool().report(dana(bots[0]!), ref(bots[0]!), report(1, 2, { answeredAt: start }));
    await vi.waitFor(() => expect(fly.status.get(`bot-${last}`)).toBe("running"));
    expect(told).toContainEqual({ account: DANA, bot: last, state: { kind: "admitted", generation: 1 } });
    expect((await promised()).map((p) => p.bot)).toContain(last);
  });

  it("counts an account's bots in every cell, and starts the one waiting elsewhere", async () => {
    await danaOn("free", 0);
    fly.orgs.set("Bearer other-token", "other-org");
    expect(await pool().registerCell("sprites", "other-org", "other-token", { reserve: 0, spares: 0, state: "open" })).toMatchObject({ ok: true });
    const there = (bot: string): MachineRef => ({ provider: "sprites", cell: "other-org", name: `bot-${bot}`, origin: spriteUrl("other-org", `bot-${bot}`)! });
    await wakeAll(names(3));
    expect(await pool().wake(dana("n4"), there("n4"), "message", null)).toEqual({ kind: "queued", ahead: 0, behind: "account", share: 3 });
    await rests("n1");
    await vi.waitFor(() => expect(fly.status.get("bot-n4")).toBe("running"));
  });

  it("starts what waits as soon as the account's plan runs more", async () => {
    await danaOn("free", 0);
    await wakeAll(names(4));
    expect(fly.running()).toHaveLength(3);
    await danaOn("plus", 0);
    await pool().setShare(DANA, 10);
    await vi.waitFor(() => expect(fly.running()).toHaveLength(4));
    await reload();
    expect((await wakeAll(["n5"]))[0]).toMatchObject({ kind: "waking" });
  });

  it("passes the slot of a bot whose turn came without compute time on to the next in line, and tells its Desk", async () => {
    await danaOn("free", 0);
    fly.limit = 1;
    await wakeAll(["n1", "n2"]);
    expect(await pool().wake(who("garden"), ref("garden"), "message", null)).toMatchObject({ kind: "queued", behind: "cell" });
    const month = monthOf(Date.now());
    await ledger(env as unknown as Env, DANA).recordWork({ bot: "earlier", generation: 2, seq: 1, fromMs: month.start, toMs: month.start + 15 * 3600_000 });
    await rests("n1");
    await vi.waitFor(() => expect(fly.running()).toEqual(["bot-garden"]));
    expect(told).toEqual([
      { account: DANA, bot: "n2", state: { kind: "paused", reason: "plan_limit", message: "This month’s 15 compute hours on Free are used up.", resetsAt: month.end } },
      { account: FOUNDER, bot: "garden", state: { kind: "admitted", generation: 1 } },
    ]);
  });

  it("keeps a bot's place in line when nobody could say whether it has compute time", async () => {
    await danaOn("free", 0);
    fly.limit = 1;
    await wakeAll(["n1", "n2"]);
    const permit = vi.spyOn(Ledger.prototype, "permit").mockRejectedValue(new Error("Ledger unavailable"));
    await rests("n1");
    await vi.waitFor(() => expect(permit).toHaveBeenCalled());
    expect(fly.running()).toEqual([]);
    expect(told).toEqual([]);
    permit.mockRestore();
    clock.mockReturnValue((time += 31_000));
    await runDurableObjectAlarm(pool());
    await vi.waitFor(() => expect(fly.running()).toEqual(["bot-n2"]));
  });

  it("starts no machine for work that was called off while it waited", async () => {
    await danaOn("free", 0);
    await wakeAll(names(4));
    await pool().cancelWake(dana("n1"), "bot-n4");
    await pool().cancelWake(dana("n4"), "bot-n4");
    await rests("n1");
    expect(fly.running().toSorted()).toEqual(["bot-n2", "bot-n3"]);
  });

  it("makes a bot with no compute time left, and starts it once there is some", async () => {
    await danaOn("free", 15 * 3600);
    Object.assign(env, { SPRITES_TOKEN: "org-token" });
    const rpc = exports.GatewayRpc;
    const session = await ledger(env, DANA).createClientSession("phone", `cs2.${DANA}.`);
    const machine = ref("m5n6p7q2r3s4");
    const spec = { name: "Garden", warm: null };
    expect(await rpc.placeMachine(DANA, dana("garden").bot, machine.name, "sprites", session)).toEqual({ machine });
    expect(await rpc.makeMachine(DANA, dana("garden").bot, machine, spec, session)).toMatchObject({ kind: "paused", reason: "plan_limit" });
    expect(fly.execs).toEqual([]);
    await danaOn("plus", 15 * 3600);
    expect(await rpc.makeMachine(DANA, dana("garden").bot, machine, spec, null)).toMatchObject({ kind: "made" });
    expect(fly.execs.map((e) => e.name)).toEqual([machine.name]);
    await rpc.deleteBot(machine.name, DANA, dana("garden").bot, session);
  });
});

describe("where a new bot goes", () => {
  const settings = (reserve: number) => pool().setSettings(DEFAULT_SETTINGS, [{ provider: "sprites", cell: ORG, settings: { reserve, spares: 0, state: "open" } }]);
  const stale = () => withPool((instance) => {
    for (const cell of (instance as unknown as { cells: Map<string, { reconciledAt: number }> }).cells.values()) cell.reconciledAt -= 60_000;
  });

  it("refuses one no cell could ever run, and reads the limit again at most once a minute, so a raise shows", async () => {
    fly.limit = 1;
    await settings(1);
    expect(await pool().placeMachine(dana("a"), "bot-a")).toEqual({ error: "Fly Sprites is out of stock right now, so this bot cannot be made there.", code: "out_of_stock" });
    expect(fly.status.has("bot-a")).toBe(false);
    expect((await pool().view()).alerts).toEqual(["bot-979 keeps all 1 of its slots in reserve, so no bot can run there."]);
    fly.limit = 2;
    expect(await pool().options(DANA, { running: 3, bots: null })).toEqual([{ provider: "sprites", name: "Fly Sprites", perAccount: 3, available: false }]);
    await stale();
    expect(await pool().options(DANA, { running: 3, bots: null })).toEqual([{ provider: "sprites", name: "Fly Sprites", perAccount: 3, available: true }]);
    expect(await pool().placeMachine(dana("a"), "bot-a")).toEqual({ machine: ref("a") });
  });

  it("makes no more than the account's plan allows, says so before, and has room again once one is deleted", async () => {
    await danaOn("plus", 0);
    const session = await ledger(env as unknown as Env, DANA).createClientSession("phone", `cs2.${DANA}.`);
    const rpc = exports.GatewayRpc;
    const name = (n: number) => `bot-${String.fromCharCode(97 + n).repeat(12)}`;
    const make = (n: number) => rpc.placeMachine(DANA, `n${n}` as BotId, name(n), "sprites", session);
    fly.limit = 40;
    for (let n = 0; n < 14; n++) expect(await make(n)).toMatchObject({ machine: { name: name(n) } });
    expect(await rpc.machineOptions(DANA)).toEqual([{ provider: "sprites", name: "Fly Sprites", perAccount: 10, available: true }]);
    expect((await Promise.all([make(14), make(15)])).map((placed) => "machine" in placed)).toEqual([true, false]);
    expect(await make(15)).toEqual({ error: "Your plan has room for 15 bots. Delete one to make another." });
    expect(await rpc.machineOptions(DANA)).toEqual([{ provider: "sprites", name: "Fly Sprites", perAccount: 10, available: false, botLimit: 15 }]);
    expect(await make(3)).toMatchObject({ machine: { name: name(3) } });
    expect(await rpc.machineOptions(FOUNDER)).toMatchObject([{ available: true }]);
    await pool().destroyOwned(dana("n0"), name(0));
    expect(await make(15)).toMatchObject({ machine: { name: name(15) } });
  });

  it("reads the cell's limit from the provider before it says what is in stock, and keeps it across a restart", async () => {
    fly.limit = 3;
    expect(await pool().options(DANA, { running: null, bots: null })).toEqual([{ provider: "sprites", name: "Fly Sprites", perAccount: 10, available: true }]);
    await reload();
    expect((await pool().view()).cells[0]).toMatchObject({ providerLimit: 3, slots: 1, free: 1 });
  });
});

/** Every slot of the founder's cell for bots, with nothing held back, and at most `perAccount` of one account's there. */
async function sellAll(spares = 0, perAccount = DEFAULT_SETTINGS.providers.sprites!.perAccount): Promise<void> {
  await pool().setSettings({ ...DEFAULT_SETTINGS, providers: { sprites: { perAccount } } }, [{ provider: "sprites", cell: ORG, settings: { reserve: 0, spares, state: "open" } }]);
}

/** A second cell of the pool, registered with the founder cell's sealed token. */
async function addCell(cell: string): Promise<void> {
  await withPool((instance) =>
    (instance as unknown as { sql: SqlStorage }).sql.exec(
      "INSERT INTO cells (provider, cell, settings, sealed_token, registered_at) SELECT provider, ?, settings, sealed_token, registered_at + 1 FROM cells WHERE cell = ?",
      cell,
      ORG,
    ),
  );
  await reload();
}

/** A fresh instance reads the rows the last one wrote, as after an eviction. */
async function reload(): Promise<void> {
  await withPool((instance) => (instance as unknown as { load(): void }).load());
}

describe("what machines cost", () => {
  const M = 60_000;
  const H = 60 * M;
  /** Ahead of the real clock, which runs a due alarm at once. */
  const TEN = monthOf(Date.now()).end + 34 * H;
  /** A cent a minute awake, and a hundredth of that asleep. */
  const awake = { cpu_time_sec: (0.01 / 0.0385) * 3600 };
  const asleep = { storage_write_requests: 0.0001 / (0.005 / 1000) };
  const dollars = (usd: number) => expect.closeTo(usd, 6);
  const costs = async (account = FOUNDER, from = TEN, to = from + H) => (await ledger(env as unknown as Env, account).costs(from, to)).bots;
  const recorded = () => pool().recordedCosts(TEN - 40 * 24 * H, TEN + 40 * 24 * H);
  const alarmAt = () => runInDurableObject(pool(), (_, state) => state.storage.getAlarm());
  let clock: { mockReturnValue(at: number): unknown };
  let logged: Record<string, unknown>[];

  /** The alarm at `now`, and all that it started. */
  async function alarm(now: number): Promise<void> {
    clock.mockReturnValue(now);
    const passes = (["costPass", "lookPass"] as const).map((pass) => vi.spyOn(MachinePool.prototype as unknown as Record<typeof pass, (cell: unknown) => Promise<void>>, pass));
    await runDurableObjectAlarm(pool());
    for (const pass of passes) {
      await Promise.all(pass.mock.results.map((r) => r.value));
      pass.mockRestore();
    }
    await runInDurableObject(pool(), (instance) => (instance as unknown as { schedule(): Promise<void> }).schedule());
  }

  beforeEach(async () => {
    clock = vi.spyOn(Date, "now").mockReturnValue(TEN);
    logged = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void logged.push(JSON.parse(line)));
    await danaOn("plus", 0);
    await sellAll();
  });

  it("is recorded for each account three hours after each hour, one hour at a time, and not before", async () => {
    await pool().placeMachine(who("garden"), "bot-garden");
    await pool().placeMachine(dana("fern"), "bot-fern");
    fly.uses.set("bot-garden", (at) => (at < TEN + 30 * M ? awake : asleep));
    fly.uses.set("bot-fern", (at) => (at >= TEN + H ? awake : asleep));
    await ledger(env as unknown as Env).observed("garden", 1, TEN, TEN + 30 * M);
    await ledger(env as unknown as Env).recordWork({ bot: "garden", generation: 1, seq: 1, fromMs: TEN, toMs: TEN + 20 * M });
    expect(await alarmAt()).toBe(TEN + 4 * H);
    await alarm(TEN + 4 * H - 1);
    expect(fly.usageReads).toEqual([]);
    expect(await recorded()).toBeNull();

    await alarm(TEN + 4 * H);
    expect(fly.usageReads).toEqual([`${ORG} 10:00`]);
    expect(await recorded()).toEqual({ start: TEN, end: TEN + H, unownedUsd: 0 });
    expect(await costs()).toEqual([{ bot: "garden", cpu: dollars(0.3), memory: 0, disk: dollars(0.003), paid: dollars(0.2), clockMs: 20 * M, costMs: expect.closeTo((0.2 / 0.12) * H, 3) }]);
    expect(await costs(DANA)).toEqual([{ bot: "fern", cpu: 0, memory: 0, disk: dollars(0.006), paid: 0, clockMs: 0, costMs: 0 }]);

    expect(await alarmAt()).toBe(TEN + 5 * H);
    await alarm(TEN + 5 * H);
    expect(fly.usageReads).toEqual([`${ORG} 10:00`, `${ORG} 11:00`]);
    expect(await costs(DANA, TEN + H)).toMatchObject([{ bot: "fern", cpu: dollars(0.6) }]);
  });

  it("knows since when a bot runs that is still up", async () => {
    await pool().placeMachine(who("garden"), "bot-garden");
    fly.uses.set("bot-garden", (at) => (at >= TEN + 10 * M ? awake : asleep));
    await runInDurableObject(ledger(env as unknown as Env), (_, state) => {
      state.storage.sql.exec("INSERT INTO work (bot, generation, seq, from_ms, to_ms) VALUES ('garden', 1, 1, ?, NULL)", TEN + 10 * M + 40_000);
      state.storage.sql.exec("INSERT INTO permits (bot, from_ms, until_ms) VALUES ('garden', ?, ?)", TEN + 10 * M, TEN + 9 * H);
    });
    await withPool((instance) => void (instance as unknown as { awakeFrom: Map<string, number> }).awakeFrom.set("bot-garden", TEN + 10 * M + 20_000));
    await alarm(TEN + 4 * H);
    expect(await costs()).toMatchObject([{ cpu: dollars(0.5), paid: dollars(0.49 + 0.01 * 0.5) }]);
  });

  it("goes back a week at first, and after a reset goes on where it was", async () => {
    await pool().placeMachine(who("garden"), "bot-garden");
    await withPool((_, state) => void state.storage.sql.exec("UPDATE cells SET registered_at = ?", TEN - 30 * 24 * H));
    await reload();
    await alarm(TEN + 5 * M);
    await alarm(TEN + 6 * M);
    expect(fly.usageReads).toEqual([`${ORG} 10:00`, `${ORG} 11:00`]);
    expect(await recorded()).toMatchObject({ start: TEN - 7 * 24 * H, end: TEN - 7 * 24 * H + 2 * H });
    await reload();
    await alarm(TEN + 7 * M);
    expect(await recorded()).toMatchObject({ start: TEN - 7 * 24 * H, end: TEN - 7 * 24 * H + 3 * H });
    expect(await alarmAt()).toBe(TEN + 7 * M + 1_000);
  });

  it("is read again whole ten minutes after Fly or a Ledger failed, so no hour is missing or counted twice", async () => {
    await pool().placeMachine(who("garden"), "bot-garden");
    await pool().placeMachine(dana("fern"), "bot-fern");
    for (const machine of ["bot-garden", "bot-fern"]) fly.uses.set(machine, () => asleep);
    fly.refusesUsage = true;
    await alarm(TEN + 4 * H);
    expect(logged).toEqual([expect.objectContaining({ event: "pool.costs_failed", cell: ORG, hour: new Date(TEN).toISOString(), message: expect.stringContaining("503") })]);
    expect(await alarmAt()).toBe(TEN + 4 * H + 10 * M);

    fly.refusesUsage = false;
    const { recordCosts } = Ledger.prototype;
    let calls = 0;
    const part = vi.spyOn(Ledger.prototype, "recordCosts").mockImplementation(async function (this: Ledger, ...given) {
      if (++calls === 2) throw new Error("Ledger unavailable");
      return recordCosts.apply(this, given);
    });
    await alarm(TEN + 4 * H + 10 * M);
    expect(calls).toBe(2);
    expect(await recorded()).toBeNull();
    part.mockRestore();

    await alarm(TEN + 4 * H + 20 * M);
    expect(await recorded()).toEqual({ start: TEN, end: TEN + H, unownedUsd: 0 });
    for (const account of [FOUNDER, DANA]) expect(await costs(account)).toMatchObject([{ disk: dollars(0.006) }]);
    expect(logged.at(-1)).toEqual({ event: "pool.costs_recorded", cell: ORG, hour: new Date(TEN).toISOString(), machines: 2, owned_usd: dollars(0.012), unowned_usd: 0 });
  });

  it("stays with the account whose bot was deleted, and keeps machines with no bot apart", async () => {
    await pool().placeMachine(dana("fern"), "bot-fern");
    fly.uses.set("bot-fern", (at) => (at < TEN + 40 * M ? awake : {}));
    fly.uses.set("bot-template", () => asleep);
    clock.mockReturnValue(TEN + 40 * M);
    await pool().destroyOwned(dana("fern"), "bot-fern");
    await reload();
    await alarm(TEN + 4 * H);
    expect(await costs(DANA)).toMatchObject([{ bot: "fern", cpu: dollars(0.4), paid: 0 }]);
    expect(await recorded()).toEqual({ start: TEN, end: TEN + H, unownedUsd: dollars(0.006) });
    expect(await pool().recordedCosts(TEN + H, TEN + 2 * H)).toMatchObject({ unownedUsd: 0 });
  });

  it("holds up no bot while Fly is slow to say", async () => {
    let answer = () => {};
    fly.billing = new Promise((done) => (answer = done));
    await pool().placeMachine(who("garden"), "bot-garden");
    clock.mockReturnValue(TEN + 4 * H);
    await runDurableObjectAlarm(pool());
    await vi.waitFor(() => expect(fly.usageReads).toHaveLength(1));
    expect(await pool().wake(who("garden"), ref("garden"), "message", null)).toMatchObject({ kind: "waking" });
    expect(fly.log.at(-1)).toBe("doorbell bot-garden");
    clock.mockReturnValue(TEN + 4 * H + M);
    await runDurableObjectAlarm(pool());
    expect(fly.usageReads).toEqual([`${ORG} 10:00`, `${ORG} 12:00`]);
    answer();
    await vi.waitFor(async () => expect(await recorded()).toMatchObject({ end: TEN + H }));
  });

  it("is read of a retired cell until the last bot's hours there are recorded, and never holds back the other cells", async () => {
    fly.orgs.set("Bearer other-token", "other-org");
    await pool().placeMachine(who("garden"), "bot-garden");
    await pool().registerCell("sprites", "other-org", "other-token", { reserve: 0, spares: 0, state: "open" });
    await withPool((_, state) => void state.storage.sql.exec("INSERT INTO residents (machine, provider, cell, origin, account, bot, phase, generation, since) VALUES ('bot-fern', 'sprites', 'other-org', 'https://fern.example', ?, 'fern', 'asleep', 0, ?)", DANA, TEN));
    await reload();
    fly.uses.set("other-org/bot-fern", () => asleep);
    clock.mockReturnValue(TEN + H + 5 * M);
    expect(await pool().setCellState("sprites", "other-org", "draining")).toEqual({ ok: true });
    await pool().destroyOwned(dana("fern"), "bot-fern");
    expect((await pool().view()).cells.find((c) => c.cell === "other-org")!.settings.state).toBe("retired");
    for (const hour of [4, 5, 6]) await alarm(TEN + hour * H);
    expect(fly.usageReads.toSorted()).toEqual([`${ORG} 10:00`, `${ORG} 11:00`, `${ORG} 12:00`, "other-org 10:00", "other-org 11:00"]);
    expect(await costs(DANA, TEN, TEN + 3 * H)).toMatchObject([{ bot: "fern", disk: dollars(0.012) }]);
    expect(await recorded()).toMatchObject({ start: TEN, end: TEN + 3 * H });
  });

  describe("while they run", () => {
    /** What Fly bills in a minute of a machine that costs `times` $0.12 an hour. */
    const running = (times: number) => ({ reserved_memory_byte_sec: (0.001 / 0.021875) * 3600 * 2 ** 30, cpu_time_sec: ((times * 0.002 - 0.001) / 0.0385) * 3600 });
    const start = async (who: Identity, times: number, until = Infinity) => {
      fly.uses.set(`bot-${who.bot}`, (at) => (at >= TEN && at < until ? running(times) : asleep));
      expect(await pool().wake(who, ref(who.bot), "message", null)).toMatchObject({ kind: "waking" });
      await pool().report(who, ref(who.bot), report(1, 1, { busy: ["turn"] }));
    };
    const used = async (account = DANA) => {
      const state = await ledger(env as unknown as Env, account).meterState(account, Date.now());
      return (state.usedSeconds + state.runningSeconds) / 60;
    };

    beforeEach(() => void (fly.limit = 10));

    it("reaches their account every three minutes, and once more after the last fell asleep", async () => {
      await start(dana("fern"), 3, TEN + 20 * M);
      await alarm(TEN + 10 * M);
      expect(fly.usageReads).toEqual([`${ORG} 09:00`]);
      expect(await used()).toBeCloseTo(6 * 3 + 4, 5);
      await alarm(TEN + 12 * M);
      expect(fly.usageReads).toHaveLength(1);
      await alarm(TEN + 14 * M);
      expect(await used()).toBeCloseTo(14 * 3, 5);

      clock.mockReturnValue(TEN + 20 * M);
      await pool().report(dana("fern"), ref("fern"), report(1, 2, { interactedAt: TEN }));
      await alarm(TEN + 21 * M);
      expect(fly.running()).toEqual([]);
      expect(await alarmAt()).toBe(TEN + 26 * M);
      await alarm(TEN + 26 * M);
      expect(await used()).toBeCloseTo(20 * 3, 1);
      const reads = fly.usageReads.length;
      await alarm(TEN + 40 * M);
      expect(fly.usageReads).toHaveLength(reads);
      expect(await alarmAt()).toBe(TEN + 4 * H);
    });

    it("stops all of an account's bots once it used up its hours, and nobody else's", async () => {
      await ledger(env as unknown as Env, DANA).recordWork({ bot: "earlier", generation: 1, seq: 2, fromMs: monthOf(TEN).start, toMs: monthOf(TEN).start + 79.5 * H });
      for (const bot of [dana("fern"), dana("moss"), who("garden")]) await start(bot, 5.5);
      await alarm(TEN + 5 * M);
      expect(fly.running().toSorted()).toEqual(["bot-fern", "bot-garden", "bot-moss"]);
      await alarm(TEN + 8 * M);
      expect(fly.running()).toEqual(["bot-garden"]);
      const message = "This month’s 80 compute hours on Plus are used up. Turn on extra hours in Billing to go on now.";
      const paused = { kind: "paused", reason: "plan_limit", message, resetsAt: monthOf(TEN).end };
      expect(told.toSorted((a, b) => a.bot.localeCompare(b.bot))).toEqual(["fern", "moss"].map((bot) => ({ account: DANA, bot, state: paused })));
      expect(await pool().wake(dana("fern"), ref("fern"), "message", null)).toEqual(paused);
    });

    it("stops a bot that used five compute hours with nobody there, but none that someone just came back to", async () => {
      for (const bot of [dana("fern"), dana("moss"), dana("reed")]) await start(bot, 5.5);
      await pool().report(dana("reed"), ref("reed"), report(1, 2, { busy: ["turn"], aloneMs: null }));
      const spoke = TEN + 20 * M;
      clock.mockReturnValue(spoke);
      await pool().report(dana("moss"), ref("moss"), report(1, 2, { busy: ["turn"], interactedAt: spoke }));
      for (let at = TEN + 9 * M; at < TEN + 57 * M; at += 3 * M) await alarm(at);
      expect(fly.running().toSorted()).toEqual(["bot-fern", "bot-moss", "bot-reed"]);
      await alarm(TEN + 57 * M);
      expect(fly.running().toSorted()).toEqual(["bot-moss", "bot-reed"]);
      const message = "It used 5 compute hours in one go with nobody here. Its work waits right where it is.";
      expect(told).toEqual([{ account: DANA, bot: "fern", state: { kind: "paused", reason: "alone", message } }]);
      expect(await pool().wake(dana("fern"), ref("fern"), "message", null)).toMatchObject({ kind: "waking" });
    });

    it("tells of a bot that uses hours fast, as long as it does", async () => {
      await start(dana("fern"), 4, TEN + 11 * M);
      await start(dana("moss"), 2);
      await start(who("garden"), 5);
      await alarm(TEN + 6 * M);
      expect(paces).toEqual([]);
      for (const minute of [9, 12, 15, 18]) await alarm(TEN + minute * M);
      expect(paces).toEqual([["fern", 4], ["fern", 4], ["fern", 4]]);
    });

    it("is looked for again three minutes after Fly or a Ledger failed, and the bots run on", async () => {
      await start(dana("fern"), 3);
      fly.refusesUsage = true;
      await alarm(TEN + 10 * M);
      expect(logged.at(-1)).toMatchObject({ event: "pool.look_failed", cell: ORG, message: expect.stringContaining("503") });
      fly.refusesUsage = false;
      vi.spyOn(Ledger.prototype, "watch").mockRejectedValueOnce(new Error("Ledger unavailable"));
      await alarm(TEN + 13 * M);
      expect(logged.at(-1)).toMatchObject({ event: "pool.look_failed", message: "Error: Ledger unavailable" });
      expect(await used()).toBeCloseTo(13, 5);
      await alarm(TEN + 16 * M);
      expect(await used()).toBeCloseTo(16 * 3, 5);
      expect(fly.running()).toEqual(["bot-fern"]);
    });
  });
});
