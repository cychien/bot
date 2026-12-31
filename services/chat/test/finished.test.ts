import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationSettings } from "../src/clientwire";
import { desk, TOKEN_RECHECK_MS } from "../src/desk";
import { Box, type Device, type World, bucky, call, device, fakeWorld, gateway, inbox, now, reset, rows, settle, socket, tick, watched } from "./harness";
import { timeline } from "../web/src/timeline";
import { subscriber } from "./push";

const MINUTE = 60_000;
const MAIN = "main:brew-site";
const PHONE = "https://push.example/phone";
const LAPTOP = "https://push.example/laptop";
const STEERED = { caps: ["config", "steer", "steer-now"] };

let world: World;
let box: Box;
let read: Record<string, (body: Uint8Array) => Promise<string>>;

/** The owner has a laptop and a phone, and both may be notified. */
beforeEach(async () => {
  await reset();
  world = fakeWorld();
  await gateway().addSession("cs_laptop", "Mac Chrome");
  read = {};
  for (const [endpoint, session] of [[LAPTOP, "cs_laptop"], [PHONE, "cs_phone"]] as const) {
    const { sub, read: open } = await subscriber(endpoint);
    read[endpoint] = open;
    await call("/v1/client/push", { method: "POST", session, body: JSON.stringify({ subscription: { endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } } }) });
  }
  box = await Box.connect();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const at = (d: Device, tab: string | null, here = true) => d.send({ t: "focus", bot: tab && "brew-site", tab, here });
const told = () => world.pushes.map((p) => p.endpoint).sort();
const items = async () => (await inbox()).items.map(({ kind, summary, read: seen }) => [kind, summary, seen]);

let sent = 0;
async function ask(d: Device, text = "Build the report", tab: string | null = null): Promise<string> {
  await d.send({ t: "send", bot: "brew-site", tab, clientId: `m${++sent}`, text });
  const { turn, session } = box.turns().at(-1)!;
  await box.durable({ t: "accepted", turn });
  await box.durable({ t: "started", turn, session: session.id, at: now() });
  return turn;
}

async function end(turn: string, reply = "**Done**: the report is ready.", outcome: Record<string, unknown> = { kind: "done" }): Promise<void> {
  await box.durable({ t: "finished", turn, outcome, reply, usage: null, at: now() });
  await settle();
}

/** Work Claude Code left running ended, and started a turn of its own. */
async function backgroundTurn(): Promise<string> {
  const turn = `own:${crypto.randomUUID()}`;
  await box.durable({ t: "started", turn, session: box.turns().at(-1)!.session.id, at: now(), own: true });
  return turn;
}

describe("work that is done", () => {
  it("is pushed to every device once the owner is at none of them", async () => {
    const laptop = await device("cs_laptop");
    await at(laptop, MAIN);
    const turn = await ask(laptop);
    await at(laptop, null, false);
    await end(turn);
    expect(told()).toEqual([LAPTOP, PHONE]);
    const { items: [item] } = await inbox();
    expect(item).toMatchObject({ kind: "finished", title: "Build the report", summary: "Done: the report is ready.", read: false });
    const place = `/bots/brew-site/tabs/${encodeURIComponent(MAIN)}`;
    const push = world.pushes.find((p) => p.endpoint === PHONE)!;
    expect(JSON.parse(await read[PHONE]!(push.body))).toEqual({
      bot: "brew-site", title: "brew-site · Build the report", body: "Finished: Done: the report is ready.", url: `${place}?message=${item!.id}`, tag: place,
    });
    expect((await inbox("?filter=actions")).items).toEqual([]);
  });

  it("shows a short answer once in chat and carries it into notifications and conversation history", async () => {
    const phone = await device("cs_phone");
    const turn = await ask(phone, "四個人可以連坐嗎？");
    const finding = "D06 和 D07 中間有走道，四個人無法連坐。";
    const update = "Checking the seat maps. ".repeat(30);
    const closing = "座位圖已附上。";
    const reply = [finding, closing].join("\n\n");
    await box.send({ t: "progress", turn, steps: [
      { kind: "text", text: update, answer: false },
      { kind: "text", text: finding, answer: true },
      { kind: "tool", name: "Write", summary: "seats.png" },
      { kind: "text", text: closing, answer: true },
    ] });
    await end(turn, reply);
    const message = phone.events().findLast((e) => e.kind === "message")!.message;
    expect(message.text).toBe(reply);
    const steps = message.process!.steps;
    expect(steps[0]).toMatchObject({ kind: "text", answer: false });
    const items = timeline(steps, { reply });
    expect(items.flatMap(item => item.kind === "words" && !item.passing ? [item.text] : [])).toEqual([finding, closing]);
    const push = world.pushes.find((p) => p.endpoint === PHONE)!;
    const history = await bucky(await ask(phone, "再提醒我一下"), "read_conversation");
    for (const text of [(await inbox()).items[0]!.summary, JSON.parse(await read[PHONE]!(push.body)).body, history.text]) {
      expect(text).toContain(finding);
      expect(text).not.toContain("Checking");
    }
  });

  it("delivers the first fare in Inbox and push even when the answer starts with a table", async () => {
    const phone = await device("cs_phone");
    const turn = await ask(phone, "自由座多少錢？");
    const reply = "左營到台北\n\n### 高鐵票價\n\n| 車廂 | 成人全票 |\n|---|---:|\n| 自由座 | **$1,445** |\n| 標準對號座 | $1,490 |";
    await end(turn, reply);
    const summary = (await inbox()).items[0]!.summary;
    const push = world.pushes.find((p) => p.endpoint === PHONE)!;
    for (const text of [summary, JSON.parse(await read[PHONE]!(push.body)).body]) {
      expect(text).toContain("自由座");
      expect(text.split("\n").slice(0, 3).join("\n")).toContain("$1,445");
      expect(text).not.toContain("|---");
    }
    expect(phone.events().findLast((e) => e.kind === "message")).toMatchObject({ message: { text: reply } });
  });

  it("stays quiet when it was stopped or said nothing", async () => {
    const laptop = await device("cs_laptop");
    for (const [reply, outcome] of [["", { kind: "stopped" }], [" ", { kind: "done" }]] as const) {
      await end(await ask(laptop), reply, outcome);
    }
    await tick(MINUTE);
    expect([told(), await items()]).toEqual([[], []]);
  });

  it("stays quiet when a device that shows the chat says the owner saw it", async () => {
    const laptop = await device("cs_laptop");
    await at(laptop, MAIN);
    const turn = await ask(laptop);
    await tick(MINUTE);
    await end(turn);
    await at(laptop, MAIN);
    await tick(MINUTE);
    expect([told(), await items()]).toEqual([[], []]);
  });

  it("is pushed to every device when the one that shows the chat fell asleep without a word", async () => {
    const laptop = await device("cs_laptop");
    await at(laptop, MAIN);
    const turn = await ask(laptop);
    await tick(MINUTE);
    await end(turn);
    expect([told(), await items()]).toEqual([[], []]);
    await tick(5_000);
    expect(told()).toEqual([LAPTOP, PHONE]);
    expect(await items()).toEqual([["finished", "Done: the report is ready.", false]]);
  });

  it("is pushed when the chat is on a screen that nobody touched for a while, and read once they are back", async () => {
    const laptop = await device("cs_laptop");
    await at(laptop, MAIN);
    const turn = await ask(laptop);
    await tick(MINUTE);
    await at(laptop, MAIN, false);
    await end(turn);
    expect(told()).toEqual([LAPTOP, PHONE]);
    expect(await items()).toEqual([["finished", "Done: the report is ready.", false]]);
    await at(laptop, MAIN, false);
    expect(await items()).toEqual([["finished", "Done: the report is ready.", false]]);
    await at(laptop, MAIN);
    expect(await items()).toEqual([]);
  });

  it("goes only to the device the owner uses for something else in Bucky", async () => {
    const [laptop, phone] = [await device("cs_laptop"), await device("cs_phone")];
    await laptop.send({ t: "tab", op: "open", bot: "brew-site", tab: "other" });
    const turn = await ask(laptop);
    await at(laptop, "other");
    await at(phone, MAIN, false);
    await tick(MINUTE);
    await end(turn);
    await at(laptop, "other");
    await tick(5_000);
    expect(told()).toEqual([LAPTOP]);
    expect(await items()).toEqual([["finished", "Done: the report is ready.", false]]);
  });

  it("goes to every device when the one in use cannot be notified", async () => {
    await gateway().addSession("cs_tablet", "iPad Safari");
    const tablet = await device("cs_tablet");
    const turn = await ask(tablet);
    await at(tablet, null);
    await tick(MINUTE);
    await end(turn);
    await at(tablet, null);
    await tick(5_000);
    expect(told()).toEqual([LAPTOP, PHONE]);
  });

  it("goes to the Mac app the owner uses, as its window and its notices share a sign-in", async () => {
    await gateway().addSession("cs_app", "Mac Chrome");
    const [app, other] = [await socket("cs_app", "", "/v1/client/computer"), await socket("cs_laptop", "", "/v1/client/computer")];
    const frames = (s: typeof app) => (s.frames as { t: string }[]).filter((f) => f.t === "notice");
    const window = await device("cs_app");
    const turn = await ask(window);
    await at(window, null);
    await tick(MINUTE);
    await end(turn);
    await at(window, null);
    await tick(5_000);
    expect(frames(app)).toMatchObject([{ body: "Finished: Done: the report is ready." }]);
    expect([frames(other), told()]).toEqual([[], []]);
  });

  it("is pushed although the owner said something more just before it ended", async () => {
    const laptop = await device("cs_laptop");
    box = await Box.connect("bot-brew", STEERED);
    const turn = await ask(laptop);
    await tick(5 * MINUTE);
    await laptop.send({ t: "send", bot: "brew-site", tab: null, clientId: `m${++sent}`, text: "In English" });
    await box.durable({ t: "steered", turn: `c:m${sent}`, session: box.turns().at(-1)!.session.id, target: turn, at: now() });
    await end(turn);
    expect(told()).toEqual([LAPTOP, PHONE]);
    expect(box.turns()).toHaveLength(1);
  });

  it("is not work that ended to make room for a message sent now", async () => {
    const laptop = await device("cs_laptop");
    const turn = await ask(laptop);
    await tick(5 * MINUTE);
    await laptop.send({ t: "send", bot: "brew-site", tab: null, clientId: `m${++sent}`, text: "In English" });
    await laptop.send({ t: "send-now", bot: "brew-site", tab: null });
    await end(turn, "Half of it", { kind: "stopped" });
    expect([told(), await items()]).toEqual([[], []]);
  });

  it("is told after a note that asked the owner to act meanwhile", async () => {
    const laptop = await device("cs_laptop");
    await at(laptop, MAIN);
    const turn = await ask(laptop);
    await box.durable({ t: "notify", turn, text: "Review the pull request." });
    await settle();
    expect(told()).toEqual([LAPTOP, PHONE]);
    await at(laptop, null, false);
    await end(turn);
    expect(world.pushes).toHaveLength(4);
    expect(await items()).toEqual([["finished", "Done: the report is ready.", false]]);
  });

  it("says nothing more when the bot already asked the owner for something", async () => {
    const laptop = await device("cs_laptop");
    const turn = await ask(laptop);
    await tick(MINUTE);
    await box.durable({ t: "ask", turn, question: "Which quarter?", options: [], multi: false });
    await end(turn, "I need the quarter.");
    await tick(MINUTE);
    expect(await items()).toEqual([["question", "Which quarter?", false]]);
    expect(world.pushes).toHaveLength(2);
  });
});

describe("work that went on in the background", () => {
  it("is told when it ends, and when it fails", async () => {
    const laptop = await device("cs_laptop");
    const asked = await ask(laptop);
    await watched(laptop, () => end(asked, "Started. I will report back."));
    await tick(10 * MINUTE);
    await end(await backgroundTurn(), "The import is through.");
    expect(told()).toEqual([LAPTOP, PHONE]);
    await end(await backgroundTurn(), "", { kind: "error", message: "The import broke." });
    expect(world.pushes).toHaveLength(4);
    expect(await items()).toEqual([["error", "The import broke.", false], ["finished", "The import is through.", false]]);
  });

  it("stays quiet when the bot says that this end was not the last", async () => {
    const laptop = await device("cs_laptop");
    const asked = await ask(laptop);
    expect((await bucky(asked, "finish_silently")).ok).toBe(false);
    await watched(laptop, () => end(asked, "Started three."));
    await tick(10 * MINUTE);
    const turn = await backgroundTurn();
    expect((await bucky(turn, "finish_silently")).ok).toBe(true);
    await end(turn, "One of three is through.");
    await tick(MINUTE);
    expect([told(), await items()]).toEqual([[], []]);
    expect(laptop.lines("brew-site").at(-1)).toEqual(["bot", "One of three is through."]);
  });
});

describe("the owner asked to be told when it is done", () => {
  it("tells every device, however short the work was and although they watch it", async () => {
    const laptop = await device("cs_laptop");
    await at(laptop, MAIN);
    const turn = await ask(laptop, "Tell me when it is up");
    expect((await bucky(turn, "notify_finished")).ok).toBe(true);
    await end(turn, "It is up.");
    await at(laptop, MAIN);
    expect(told()).toEqual([LAPTOP, PHONE]);
    expect(await items()).toEqual([]);
  });

  it("is not for a run that reports a condition", async () => {
    const laptop = await device("cs_laptop");
    const turn = await ask(laptop);
    await runInDurableObject(desk(env), (_, state) => void state.storage.sql.exec("UPDATE turns SET alert = '{}' WHERE id = ?", turn));
    expect(await bucky(turn, "notify_finished")).toEqual({ ok: false, text: "Use report_condition for this monitored run." });
  });

  it("tells them of a failure as of any other", async () => {
    const laptop = await device("cs_laptop");
    const turn = await ask(laptop, "Tell me when it is up");
    await bucky(turn, "notify_finished");
    await end(turn, "", { kind: "error", message: "It broke." });
    expect(world.pushes).toHaveLength(2);
    expect(await items()).toEqual([["error", "It broke.", false]]);
  });
});

describe("what the owner turned off", () => {
  const settings = async (change?: object): Promise<NotificationSettings> =>
    (await call("/v1/client/notifications", { session: "cs_phone", ...(change && { method: "PUT", body: JSON.stringify(change) }) })).json();

  it("reaches the Inbox alone", async () => {
    const devices = [{ name: "Mac Chrome", current: false }, { name: "iPhone Safari", current: true }];
    expect(await settings()).toEqual({ needs: true, finished: true, devices });
    expect(await settings({ finished: false, needs: "no", other: true })).toEqual({ needs: true, finished: false, devices });
    const laptop = await device("cs_laptop");
    const turn = await ask(laptop);
    await tick(MINUTE);
    await end(turn);
    expect([told(), await items()]).toEqual([[], [["finished", "Done: the report is ready.", false]]]);

    expect(await settings({ needs: false })).toMatchObject({ needs: false, finished: false });
    await box.durable({ t: "ask", turn: await ask(laptop), question: "Which quarter?", options: [], multi: false });
    await settle();
    expect(told()).toEqual([]);
    expect(await settings({ needs: true, finished: true })).toMatchObject({ needs: true, finished: true });
    expect((await call("/v1/client/notifications")).status).toBe(401);
  });
});

describe("what the owner saw", () => {
  it("is seen on their other devices too, but not while they are away", async () => {
    const [laptop, phone] = [await device("cs_laptop"), await device("cs_phone")];
    const seen = () => phone.events().filter((e) => e.kind === "tab").at(-1)?.tab.seen;
    await end(await ask(laptop), "Here you are.");
    await at(laptop, MAIN, false);
    expect(seen()).toBeUndefined();
    await at(laptop, MAIN);
    const [{ id }] = await rows("SELECT MAX(id) AS id FROM chat_messages") as [{ id: number }];
    expect(seen()).toBe(id);
    const events = phone.events().length;
    await at(laptop, MAIN);
    expect(phone.events()).toHaveLength(events);
    expect((await device("cs_phone")).frames[0]!.tabs).toMatchObject([{ id: MAIN, seen: id }]);
  });

  it("is not forgotten when they say so while their sign-in is checked again", async () => {
    const laptop = await device("cs_laptop");
    await at(laptop, null, false);
    const kept = await runInDurableObject(desk(env), async (d, state) => {
      const [ws] = state.getWebSockets("client");
      const checked = d["clientServed"](ws!, now() + TOKEN_RECHECK_MS);
      ws!.serializeAttachment({ ...ws!.deserializeAttachment(), here: true });
      return [await checked, ws!.deserializeAttachment().here];
    });
    expect(kept).toEqual([true, true]);
  });
});

describe("the number on the icon of an app", () => {
  const TOKENS = { cs_laptop: "ab".repeat(32), cs_phone: "cd".repeat(32) };
  const icons = () => world.apple.splice(0).map(({ url, payload: { aps } }) => [url.endsWith(TOKENS.cs_phone) ? "phone" : "laptop", aps.badge, "alert" in aps]).sort();

  beforeEach(async () => {
    for (const [session, token] of Object.entries(TOKENS)) {
      await call("/v1/client/push", { method: "POST", session, body: JSON.stringify({ apple: { token, topic: "com.hirebucky.app" } }) });
    }
  });

  it("is all that the Inbox lists, on every device, told of it or not", async () => {
    const laptop = await device("cs_laptop");
    await laptop.send({ t: "tab", op: "open", bot: "brew-site", tab: "other" });
    const turn = await ask(laptop);
    await at(laptop, "other");
    await tick(MINUTE);
    await end(turn);
    await at(laptop, "other");
    await tick(5_000);
    await vi.waitFor(() => expect(world.apple).toHaveLength(2));
    expect(icons()).toEqual([["laptop", 1, true], ["phone", 1, false]]);

    await call("/v1/client/notifications", { method: "PUT", session: "cs_phone", body: JSON.stringify({ finished: false, needs: false }) });
    await box.durable({ t: "ask", turn: await ask(laptop, "Plan it", "other"), question: "Which quarter?", options: [], multi: false });
    await vi.waitFor(() => expect(world.apple).toHaveLength(2));
    expect(icons()).toEqual([["laptop", 2, false], ["phone", 2, false]]);

    await laptop.send({ t: "inbox-read", id: Number.MAX_SAFE_INTEGER, through: true });
    await vi.waitFor(() => expect(world.apple).toHaveLength(2));
    expect(icons()).toEqual([["laptop", 1, false], ["phone", 1, false]]);
    expect(await items()).toEqual([["question", "Which quarter?", true]]);
  });
});
