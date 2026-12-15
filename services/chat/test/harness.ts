// The Desk's world, faked at its edges: the Sprites' doorbells and the push services behind a spy on fetch, a box and
// the owner's devices as WebSockets the spec holds, and the clock under the spec's hand.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { vi } from "vitest";
import { desk } from "../src/desk";
import { type BoxFrame, type DeskFrame, parseDeskFrame } from "../src/wire";

// 09:00 in Asia/Taipei, years ahead: workerd fires an alarm that is already due by the real clock on its own.
export const T0 = Date.UTC(2093, 11, 7, 1, 0);

export interface World {
  rings: { url: string; auth: string | null; body: unknown; at: number }[];
  /** Web Push requests, their bodies still encrypted. */
  pushes: { endpoint: string; headers: Headers; body: Uint8Array }[];
}

export function fakeWorld(): World {
  const pushes: World["pushes"] = [];
  const rings: World["rings"] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://push.example/")) {
      pushes.push({ endpoint: url, headers: new Headers(init?.headers), body: new Uint8Array(init!.body as ArrayBuffer) });
      return new Response(null, { status: url.includes("/gone/") ? 410 : 201 });
    }
    if (url.endsWith("/doorbell")) {
      rings.push({ url, auth: new Headers(init?.headers).get("authorization"), body: init?.body ? JSON.parse(String(init.body)) : null, at: Date.now() });
      return new Response(null, { status: 202 });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  return { rings, pushes };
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

export async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 5));
}

/** Move the clock and run the Desk's alarm if one is due by then, as often as it keeps coming due. */
export async function tick(ms: number): Promise<void> {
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
  revoke(token: string): Promise<void>;
  restore(): Promise<void>;
  refuseBots(keys: string[]): Promise<void>;
  bots(): Promise<(string | null)[][]>;
  permits(): Promise<[string, string][]>;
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
  vi.useFakeTimers({ toFake: ["Date"] });
  setNow(T0);
  await gateway().restore();
  const files = await env.FILES!.list();
  if (files.objects.length) await env.FILES!.delete(files.objects.map((o) => o.key));
  quietSince.clear();
  const stub = desk(env);
  await runInDurableObject(stub, async (_, state) => {
    // The runtime stamps a keepalive with the real clock; here a box pings on the spec's clock until it falls silent.
    vi.spyOn(state, "getWebSocketAutoResponseTimestamp").mockImplementation((ws) => new Date(quietSince.get(state.getTags(ws)[0] ?? "") ?? clock));
    for (const ws of state.getWebSockets()) ws.close(1000, "reset");
    await state.storage.deleteAlarm();
    for (const t of ["projects", "sessions", "turns", "settings", "land_events", "push_subs", "chat_messages", "events", "tabs"]) {
      state.storage.sql.exec(`DELETE FROM ${t}`);
    }
  });
}

export const APP = "https://app.example.com";

/** A request to the Worker as the client's page makes it: from its own origin, with the session cookie when given. */
export function call(path: string, init: RequestInit & { session?: string; origin?: string | null } = {}) {
  const headers = new Headers(init.headers);
  if (init.session) headers.set("cookie", `__Host-session=${init.session}`);
  if (init.origin !== null) headers.set("origin", init.origin ?? APP);
  if (init.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  return exports.default.fetch(new Request(`${APP}${path}`, { ...init, headers }));
}

export async function socket(session: string) {
  const res = await call("/v1/client/connect", { session, headers: { upgrade: "websocket" } });
  if (res.status !== 101 || !res.webSocket) return { status: res.status, frames: [] as unknown[], ws: null };
  res.webSocket.accept();
  const frames: unknown[] = [];
  res.webSocket.addEventListener("message", (e) => frames.push(JSON.parse(String(e.data))));
  return { status: 101, frames, ws: res.webSocket };
}

export type Device = Awaited<ReturnType<typeof device>>;

/** A signed-in device's socket that keeps every frame and says hello. */
export async function device(session = "cs_phone", since: number | null = null) {
  const d = await socket(session);
  if (!d.ws) throw new Error(`socket answered ${d.status}`);
  d.ws.send(JSON.stringify({ t: "hello", since }));
  await vi.waitFor(() => {
    if (d.frames.length === 0) throw new Error("no snapshot yet");
  });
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
    const box = new Box(res.webSocket);
    if (hello) await box.send({ t: "hello", v: 1, project: "brew-site", sprite: "brew-site", url: "https://http--brew-site--default--bot-979.sprites.app", hot: [], repos: [], ...hello });
    return box;
  }

  async send(frame: BoxFrame): Promise<void> {
    this.ws.send(JSON.stringify(frame));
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
