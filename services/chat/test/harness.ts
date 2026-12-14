// The Desk's world in phase 2, faked at its edges: Telegram's Bot API and the Sprites' doorbells behind a spy on fetch,
// a box as a WebSocket the spec holds, and the clock under the spec's hand.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { vi } from "vitest";
import { desk } from "../src/desk";
import { type BoxFrame, type DeskFrame, parseDeskFrame } from "../src/wire";

export const OWNER = 1001;
// 09:00 in Asia/Taipei, years ahead: workerd fires an alarm that is already due by the real clock on its own.
export const T0 = Date.UTC(2093, 11, 7, 1, 0);

export interface TgCall {
  method: string;
  params: Record<string, unknown>;
  at: number;
}

export interface Fake {
  calls: TgCall[];
  rings: { url: string; auth: string | null; body: unknown; at: number }[];
  /** Web Push requests, their bodies still encrypted. */
  pushes: { endpoint: string; headers: Headers; body: Uint8Array }[];
  /** Answer the next calls of `method` with these failures first. */
  fail(method: string, ...answers: { status: number; description: string; retry_after?: number }[]): void;
  /** Hold the next call of `method` unanswered until the returned release is called. */
  hang(method: string): () => void;
}

let nextMessage = 500;
let nextTopic = 70;

export function fakeWorld(): Fake {
  const calls: TgCall[] = [];
  const pushes: Fake["pushes"] = [];
  const rings: Fake["rings"] = [];
  const failures = new Map<string, { status: number; description: string; retry_after?: number }[]>();
  const hangs = new Map<string, Promise<void>>();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://push.example/")) {
      pushes.push({ endpoint: url, headers: new Headers(init?.headers), body: new Uint8Array(init!.body as ArrayBuffer) });
      return new Response(null, { status: url.includes("/gone/") ? 410 : 201 });
    }
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const tg = /^https:\/\/api\.telegram\.org\/bottg-token\/(\w+)$/.exec(url);
    if (tg) {
      const method = tg[1]!;
      const hung = hangs.get(method);
      if (hung) {
        hangs.delete(method);
        await hung;
      }
      const failure = failures.get(method)?.shift();
      if (failure) {
        return Response.json(
          { ok: false, error_code: failure.status, description: failure.description, ...(failure.retry_after ? { parameters: { retry_after: failure.retry_after } } : {}) },
          { status: failure.status },
        );
      }
      calls.push({ method, params: body, at: Date.now() });
      if (method === "sendMessage") return Response.json({ ok: true, result: { message_id: nextMessage++ } });
      if (method === "createForumTopic") return Response.json({ ok: true, result: { message_thread_id: nextTopic++, name: body.name } });
      return Response.json({ ok: true, result: true });
    }
    if (url.endsWith("/doorbell")) {
      rings.push({ url, auth: new Headers(init?.headers).get("authorization"), body, at: Date.now() });
      return new Response(null, { status: 202 });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  return {
    calls,
    rings,
    pushes,
    fail(method, ...answers) {
      failures.set(method, [...(failures.get(method) ?? []), ...answers]);
    },
    hang(method) {
      let release = () => {};
      hangs.set(method, new Promise((resolve) => (release = resolve)));
      return () => release();
    },
  };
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
} {
  return env.GATEWAY as unknown as ReturnType<typeof gateway>;
}

export async function reset(): Promise<void> {
  vi.useFakeTimers({ toFake: ["Date"] });
  setNow(T0);
  await gateway().restore();
  const files = await env.FILES!.list();
  if (files.objects.length) await env.FILES!.delete(files.objects.map((o) => o.key));
  const stub = desk(env);
  await runInDurableObject(stub, async (_, state) => {
    for (const ws of state.getWebSockets()) ws.close(1000, "reset");
    await state.storage.deleteAlarm();
    for (const t of ["updates", "projects", "sessions", "turns", "messages", "cards", "notes", "schedules", "budget", "settings", "land_events", "chat_messages", "events"]) {
      state.storage.sql.exec(`DELETE FROM ${t}`);
    }
  });
}

let updateId = 9000;

export function message(text: string, topic: number, extra: Record<string, unknown> = {}) {
  const update = updateId++;
  return {
    update_id: update,
    message: { message_id: update + 1, date: Math.floor(clock / 1000), chat: { id: OWNER, type: "private" }, from: { id: OWNER, is_bot: false }, text, message_thread_id: topic, ...extra },
  };
}

export async function webhook(body: unknown, secret = "hook-secret"): Promise<Response> {
  const res = await exports.default.fetch(
    new Request("https://chat.example/telegram/webhook", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": secret, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  await settle();
  return res;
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
