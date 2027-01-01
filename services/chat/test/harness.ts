// The Desk's world, faked at its edges: the Sprites' doorbells and the push services behind a spy on fetch, a box and
// the owner's devices as WebSockets the spec holds, and the clock under the spec's hand.
import type { AnnouncementView, Surface } from "../../gateway/src/announcementView";
import type { Credential } from "../../gateway/src/connectors/credentials";
import type { Recipe } from "../../gateway/src/connectors/recipes";
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { vi } from "vitest";
import { type Desk, desk } from "../src/desk";
import type { InboxPage } from "../src/clientwire";
import { type BoxFrame, type BuckyAnswer, type BuckyTool, type DeskFrame, parseDeskFrame } from "../src/wire";

// 09:00 in Asia/Taipei, years ahead: workerd fires an alarm that is already due by the real clock on its own.
export const T0 = Date.UTC(2093, 11, 7, 1, 0);

export interface World {
  rings: { url: string; auth: string | null; body: unknown; at: number }[];
  /** Web Push requests, their bodies still encrypted. */
  pushes: { endpoint: string; headers: Headers; body: Uint8Array }[];
  /** What went to Bucky's apps on Apple devices. */
  apple: { url: string; headers: Headers; payload: { aps: Record<string, unknown> } & Record<string, unknown> }[];
}

export function fakeWorld(): World {
  const pushes: World["pushes"] = [];
  const rings: World["rings"] = [];
  const apple: World["apple"] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://push.example/")) {
      pushes.push({ endpoint: url, headers: new Headers(init?.headers), body: new Uint8Array(init!.body as ArrayBuffer) });
      return new Response(null, { status: url.includes("/gone/") ? 410 : 201 });
    }
    if (/^https:\/\/api\.(sandbox\.)?push\.apple\.com\/3\/device\//.test(url)) {
      apple.push({ url, headers: new Headers(init?.headers), payload: JSON.parse(String(init!.body)) });
      return url.endsWith("dead") ? Response.json({ reason: "Unregistered" }, { status: 410 }) : new Response(null, { status: 200 });
    }
    if (url.endsWith("/doorbell")) {
      rings.push({ url, auth: new Headers(init?.headers).get("authorization"), body: init?.body ? JSON.parse(String(init.body)) : null, at: Date.now() });
      return new Response(null, { status: 202 });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  return { rings, pushes, apple };
}

let clock = T0;

export function now(): number {
  return clock;
}

/** Freeze the clock at `at`: Date in this isolate is the Desk's too. */
export function setNow(at: number): void {
  clock = at;
  vi.setSystemTime(at);
}

// The keepalive the Desk's runtime answers itself, after every frame the Desk sent on that socket before it.
const PING = "ping";
const PONG = "pong";

/** The spec's own sockets, and what the Desk has yet to do for them: frames they sent it that it has not finished, and
 * the work it left running past a frame. Made afresh by each reset, so a frame of the spec before cannot count here. */
const ours = new Set<WebSocket>();
let ledger = { sent: 0, handled: 0, busy: new Set<Promise<unknown>>() };

/** Count every frame the spec's sockets send, and hold every frame the Desk takes and every waitUntil it starts. */
function watch(instance: Desk, state: DurableObjectState): void {
  const book = (ledger = { sent: 0, handled: 0, busy: new Set<Promise<unknown>>() });
  watchDesk(instance, state);
  const send = WebSocket.prototype.send;
  vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, data) {
    send.call(this, data);
    if (ours.has(this) && data !== PING) book.sent++;
  });
}

/** Another account's Desk, whose frames settle() waits for too. */
export async function watchAlso(stub: DurableObjectStub<Desk>): Promise<void> {
  await runInDurableObject(stub, (instance: Desk, state) => watchDesk(instance, state));
}

function watchDesk(instance: Desk, state: DurableObjectState): void {
  const book = ledger;
  const hold = (work: Promise<unknown>) => {
    book.busy.add(work);
    void work.catch(() => {}).finally(() => book.busy.delete(work));
  };
  const onMessage = instance.webSocketMessage.bind(instance);
  vi.spyOn(instance, "webSocketMessage").mockImplementation(async (ws, data) => {
    const work = onMessage(ws, data);
    hold(work);
    try {
      await work;
    } finally {
      book.handled++;
    }
  });
  const waitUntil = state.waitUntil.bind(state);
  vi.spyOn(state, "waitUntil").mockImplementation((work) => {
    hold(work);
    waitUntil(work);
  });
}

function drained(ws: WebSocket): Promise<void> {
  if (ws.readyState !== WebSocket.OPEN) return Promise.resolve();
  return new Promise((done) => {
    const finish = () => {
      ws.removeEventListener("message", onPong);
      ws.removeEventListener("close", finish);
      done();
    };
    const onPong = (e: MessageEvent) => {
      if (e.data === PONG) finish();
    };
    ws.addEventListener("message", onPong);
    ws.addEventListener("close", finish);
    ws.send(PING);
  });
}

/** Wait until the Desk has handled every frame the spec sent, finished the work those left running, and every frame it
 * sent back has reached the spec's sockets. */
export async function settle(): Promise<void> {
  const book = ledger;
  await vi.waitFor(
    () => {
      if (book.handled < book.sent) throw new Error(`the Desk has handled ${book.handled} of ${book.sent} frames`);
    },
    { timeout: 10_000, interval: 1 },
  );
  while (book.busy.size) await Promise.allSettled([...book.busy]);
  await Promise.all([...ours].map(drained));
}

/** Move the clock and run the Desk's alarm if one is due by then, as often as it keeps coming due. */
export async function tick(ms: number): Promise<void> {
  await settle();
  setNow(clock + ms);
  for (let i = 0; i < 50; i++) {
    const due = await runInDurableObject(desk(env), (_, state) => state.storage.getAlarm());
    if (due === null || due > clock) break;
    await runDurableObjectAlarm(desk(env));
    await settle();
  }
}

/** The fake gateway's spec controls. */
export function gateway(): {
  usePool(answers: unknown): Promise<void>;
  revoke(token: string): Promise<void>;
  addSession(token: string, device: string): Promise<void>;
  restore(): Promise<void>;
  poolSeen(): Promise<{ op: string; machine: { origin: string }; warm: string | null }[]>;
  refuseBots(keys: string[]): Promise<void>;
  bots(): Promise<(string | number | null)[][]>;
  /** The keys that bots made themselves, as the Desk had them kept. */
  kept(): Promise<{ account: string; bot: string; id: string; recipe: Recipe; secret: Credential }[]>;
  /** The account owner signed in to GitHub as `login`, or not at all. */
  signOwnerIn(login: string | null): Promise<void>;
  permits(): Promise<[string, string][]>;
  /** One more thing that everyone is told, or null to take all of them back. */
  announce(next: (AnnouncementView & { shownOn?: Surface | "all" }) | null): Promise<void>;
  /** The replies the Desk posted; `fail` makes that many of the next ones fail. */
  replies(fail?: number): Promise<{ account: string; bot: string; target: { connection: string; ref: string }; text: string; handle: string | null }[]>;
} {
  return env.GATEWAY as unknown as ReturnType<typeof gateway>;
}

/** Sprites whose box stopped pinging, and since when: a suspended Sprite whose socket stays open. */
const quietSince = new Map<string, number>();

/** The Sprite suspends with its link still open: its pings stop, and nothing closes the socket. */
export function fallSilent(sprite = "brew-site"): void {
  quietSince.set(sprite, clock);
}

export async function reset(): Promise<void> {
  // Date alone, frozen: with fake timers on, every vi.waitFor would move it by each interval it waits.
  setNow(T0);
  await gateway().restore();
  const files = await env.FILES!.list();
  if (files.objects.length) await env.FILES!.delete(files.objects.map((o) => o.key));
  quietSince.clear();
  const stub = desk(env);
  ours.clear();
  await runInDurableObject(stub, async (instance: Desk, state) => {
    watch(instance, state);
    // The runtime stamps a keepalive with the real clock; here a box pings on the spec's clock until it falls silent.
    vi.spyOn(state, "getWebSocketAutoResponseTimestamp").mockImplementation((ws) => new Date(quietSince.get(state.getTags(ws)[0] ?? "") ?? clock));
    for (const ws of state.getWebSockets()) ws.close(1000, "reset");
    await state.storage.deleteAlarm();
    for (const t of ["projects", "retired_bot_ids", "sessions", "turns", "settings", "land_events", "deleted_event_runs", "push_subs", "chat_messages", "events", "tabs", "config_versions", "harness_sessions", "native_messages", "automations", "connections", "bot_storage", "context_documents", "context_catalog", "outbox", "ability_activity", "ability_setup", "setup_asks", "asks", "avatars", "computers", "checks", "untold", "worktrees", "file_copies", "large_files", "owner_uploads", "upload_requests", "file_grants"]) {
      state.storage.sql.exec(`DELETE FROM ${t}`);
    }
    state.storage.sql.exec("DELETE FROM message_terms");
    state.storage.sql.exec("UPDATE message_terms_at SET through = 0");
  });
}

export const APP = "https://app.example.com";

/** The owner gives `bot` GitHub, then the Coding ability, whose `land` feature lets it take land work and review cards. */
export async function withCoding(bot = "brew-site"): Promise<void> {
  await runInDurableObject(desk(env), (_, state) => {
    state.storage.sql.exec("INSERT OR IGNORE INTO connections (bot, id, provider, label, at) VALUES (?, 'github', 'github', 'cychien', 0)", bot);
  });
  const path = `/v1/client/bots/${bot}/info`;
  const base = ((await (await call(path, { session: "cs_phone" })).json()) as { rev: number }).rev;
  const change = { op: "put", item: { kind: "ability", key: "coding", body: {} } };
  const res = await call(path, { session: "cs_phone", method: "POST", body: JSON.stringify({ request: crypto.randomUUID(), base, change }) });
  if (!res.ok) throw new Error(`Coding did not install: ${await res.text()}`);
}

/** A request to the Worker as the client's page makes it: from its own origin, with the session cookie when given. */
export function call(path: string, init: RequestInit & { session?: string; origin?: string | null } = {}) {
  const headers = new Headers(init.headers);
  if (init.session) headers.set("cookie", `__Host-session=${init.session}`);
  if (init.origin !== null) headers.set("origin", init.origin ?? APP);
  if (init.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  return exports.default.fetch(new Request(`${APP}${path}`, { ...init, headers }));
}

export async function inbox(query = ""): Promise<InboxPage> {
  const response = await call(`/v1/client/inbox${query}`, { session: "cs_phone" });
  if (!response.ok) throw new Error(await response.text());
  return response.json();
}

/** Makes a recurring routine one from before `linked`: it keeps one conversation across its runs. */
export async function keepsOneConversation(bot: string, id: string): Promise<void> {
  await runInDurableObject(desk(env), (_, state) => {
    state.storage.sql.exec("UPDATE automations SET body = json_set(body, '$.conversation', 'continue') WHERE bot = ? AND id = ?", bot, id);
    state.storage.sql.exec("UPDATE config_versions SET body = json_set(body, '$.conversation', 'continue') WHERE scope = ? AND kind = 'automation' AND key = ?", bot, id);
  });
}

/** One call of the bot's own tools, as its box relays it. */
export async function bucky(turn: string, tool: BuckyTool, args: unknown = {}) {
  const res = await call("/v1/box/change", {
    method: "POST", origin: null, headers: { authorization: "Bearer bot-brew" },
    body: JSON.stringify({ id: crypto.randomUUID(), turn, tool, args }),
  });
  return res.json<BuckyAnswer>();
}

export const finishSilently = (turn: string) => bucky(turn, "finish_silently");

export async function socket(session: string, query = "", path = "/v1/client/connect") {
  const res = await call(path + query, { session, headers: { upgrade: "websocket" } });
  if (res.status !== 101 || !res.webSocket) return { status: res.status, frames: [] as unknown[], ws: null };
  res.webSocket.accept();
  ours.add(res.webSocket);
  const frames: unknown[] = [];
  res.webSocket.addEventListener("message", (e) => {
    if (e.data !== PONG) frames.push(JSON.parse(String(e.data)));
  });
  return { status: 101, frames, ws: res.webSocket };
}

export type Device = Awaited<ReturnType<typeof device>>;

/** A signed-in device's socket that keeps every frame and says hello. */
export async function device(session = "cs_phone", since: number | null = null, caps?: string[]) {
  const d = await socket(session);
  if (!d.ws) throw new Error(`socket answered ${d.status}`);
  d.ws.send(JSON.stringify({ t: "hello", since, ...(caps ? { caps } : {}) }));
  await vi.waitFor(
    () => {
      if (d.frames.length === 0) throw new Error("no snapshot yet");
    },
    { timeout: 10_000, interval: 1 },
  );
  return {
    frames: d.frames as Record<string, any>[],
    send: async (frame: unknown) => {
      d.ws!.send(JSON.stringify(frame));
      await tick(0);
    },
    close: () => d.ws!.close(1000, "bye"),
    events: () => (d.frames as Record<string, any>[]).filter((f) => f.t === "event"),
    /** The bot's chat lines this device was told of, in order. */
    lines: (bot: string) =>
      (d.frames as Record<string, any>[]).filter((f) => f.t === "event" && f.kind === "message" && f.message.bot === bot).map((f) => [f.message.role, f.message.text]),
  };
}

/** The owner sees `work` end in the bot's main chat, then turns to something else. */
export async function watched(d: Device, work: () => Promise<unknown>, bot = "brew-site"): Promise<void> {
  const look = () => d.send({ t: "focus", bot, tab: null, here: true });
  await look();
  await work();
  await look();
  await d.send({ t: "focus", bot: null, tab: null, here: false });
}

export class Box {
  readonly received: DeskFrame[] = [];
  closed: { code: number; reason: string } | null = null;
  private seq = 0;

  private constructor(readonly ws: WebSocket) {
    ws.addEventListener("message", (e) => {
      const frame = parseDeskFrame(String(e.data));
      if (frame) this.received.push(frame);
    });
    ws.addEventListener("close", (e) => {
      this.closed = { code: e.code, reason: e.reason };
    });
  }

  static async connect(token = "bot-brew", hello: Partial<Extract<BoxFrame, { t: "hello" }>> | null = {}): Promise<Box> {
    const res = await exports.default.fetch(new Request("https://chat.example/v1/box/connect", { headers: { upgrade: "websocket", authorization: `Bearer ${token}` } }));
    if (res.status !== 101 || !res.webSocket) throw new Error(`connect answered ${res.status}`);
    res.webSocket.accept();
    ours.add(res.webSocket);
    const box = new Box(res.webSocket);
    if (hello) await box.send({ t: "hello", v: 1, project: "brew-site", sprite: "brew-site", url: "https://http--brew-site--default--bot-979.sprites.app", hot: [], repos: [], ...hello });
    return box;
  }

  async send(frame: BoxFrame): Promise<void> {
    this.ws.send(JSON.stringify(frame));
    await settle();
  }

  /** Hang up, and return once the Desk has handled it: its close echo arrived, so its close handler ran. */
  async leave(code: number, reason: string): Promise<void> {
    this.ws.close(code, reason);
    await vi.waitFor(
      () => {
        if (!this.closed) throw new Error("the Desk has not closed its end yet");
      },
      { timeout: 10_000, interval: 1 },
    );
    await settle();
  }

  /** A durable frame with the next seq. */
  async durable(frame: Record<string, unknown>): Promise<number> {
    const seq = ++this.seq;
    await this.send({ ...frame, seq } as BoxFrame);
    return seq;
  }

  turns(): Extract<DeskFrame, { t: "turn" }>[] {
    return this.received.filter((f): f is Extract<DeskFrame, { t: "turn" }> => f.t === "turn");
  }

  acks(): number[] {
    return this.received.flatMap((f) => (f.t === "ack" ? [f.seq] : []));
  }
}

/** The SQL rows of one table, for checks on what the Desk stored. */
export function rows(sql: string, ...bindings: unknown[]): Promise<Record<string, unknown>[]> {
  return runInDurableObject(desk(env), (_, state) => state.storage.sql.exec(sql, ...bindings).toArray());
}


export async function wakes() {
  return (await gateway().poolSeen()).filter((c) => c.op === "wake").map((c) => ({
    origin: c.machine.origin,
    warm: c.warm && JSON.parse(c.warm),
  }));
}

export type TurnFrame = Extract<DeskFrame, { t: "turn" }>;

/** The bot's machine took its last turn and works on it. */
export async function startTurn(box: Box, turn = box.turns().at(-1)!): Promise<TurnFrame> {
  await box.durable({ t: "accepted", turn: turn.turn });
  await box.durable({ t: "started", turn: turn.turn, session: turn.session.id, at: now() });
  return turn;
}

export const finishTurn = (box: Box, turn: TurnFrame, reply: string, outcome: Record<string, unknown> = { kind: "done" }) =>
  box.durable({ t: "finished", turn: turn.turn, outcome, reply, usage: null, at: now() });
