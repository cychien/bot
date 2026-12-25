// The worktrees of a bot as its owner sees and deletes them (spec/worktrees.md): what its box tells of, which previews
// are still open, and a delete that reaches the machine once.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotView } from "../src/clientwire";
import { type Desk, desk } from "../src/desk";
import type { WorktreeReport } from "../src/wire";
import { Box, type Device, T0, device, fakeWorld, now, reset, rows, setNow, settle, tick, wakes } from "./harness";

const CAPS = ["config", "worktrees"];
const HOUR = 3_600_000;
const TAB = "tab-red";

beforeEach(async () => {
  await reset();
  fakeWorld();
});
afterEach(() => vi.restoreAllMocks());

const report = (id: string, more: Partial<WorktreeReport> = {}): WorktreeReport => ({ id, repo: "shop", name: id, branch: id, session: "gone", usedAt: T0, changes: 0, preview: null, ...more });
const seen = (d: Device): BotView => d.events().filter((e) => e.kind === "bot").at(-1)?.bot ?? d.frames[0]!.bots[0];
const names = (d: Device) => (seen(d).worktrees ?? []).map(({ name }) => name);
const removals = (box: Box) => box.received.filter((f) => f.t === "worktree-remove");

/** A bot whose box is linked, and a session of it. */
async function bot() {
  const box = await Box.connect("bot-brew", { caps: CAPS });
  await tick(0);
  const phone = await device();
  await phone.send({ t: "tab", op: "open", bot: "brew-site", tab: TAB });
  await phone.send({ t: "send", bot: "brew-site", tab: TAB, clientId: "m1", text: "make it red", attachments: [] });
  const [{ id }] = (await rows("SELECT id FROM sessions WHERE tab = ?", TAB)) as [{ id: string }];
  return { box, phone, session: id };
}

describe("the owner sees", () => {
  it("each worktree with the session that has it, the last used first, and a device that comes later sees the same", async () => {
    const { box, phone, session } = await bot();
    expect(seen(phone)).not.toHaveProperty("worktrees");
    const preview = { url: "https://draft-1.sprites.app/pricing", at: T0, until: T0 + 24 * HOUR };
    await box.send({ t: "worktrees", list: [report("a", { usedAt: T0 - HOUR, branch: null, name: "old" }), report("b", { branch: "fix/red", name: "fix-red", session, changes: 2, preview })] });
    const expected = [
      { id: "b", repo: "shop", name: "fix/red", tab: TAB, usedAt: T0, changes: 2, preview: { url: preview.url, until: preview.until } },
      { id: "a", repo: "shop", name: "old", tab: null, usedAt: T0 - HOUR, changes: 0, preview: null },
    ];
    expect(seen(phone).worktrees).toEqual(expected);
    const later = await device();
    expect(later.frames[0]!.bots[0].worktrees).toEqual(expected);

    const events = phone.events().length;
    await box.send({ t: "worktrees", list: [report("a", { usedAt: T0 - HOUR, branch: null, name: "old" }), report("b", { branch: "fix/red", name: "fix-red", session, changes: 2, preview })] });
    expect(phone.events()).toHaveLength(events);
    await box.send({ t: "worktrees", list: [] });
    expect(seen(phone)).not.toHaveProperty("worktrees");
  });

  it("no preview that was closed because of its visits, until the bot shares it again", async () => {
    const { box, phone } = await bot();
    const shared = (at: number) => ({ url: "https://draft-1.sprites.app/", at, until: at + 24 * HOUR });
    await box.send({ t: "worktrees", list: [report("a", { preview: shared(T0) })] });
    setNow(T0 + HOUR);
    await runInDurableObject(desk(env), (instance: Desk) => instance.pagesClosed("brew-site", "visits"));
    await settle();
    expect(seen(phone).worktrees![0]!.preview).toBeNull();
    await box.send({ t: "worktrees", list: [report("a", { preview: shared(T0), changes: 1 })] });
    expect(seen(phone).worktrees![0]!.preview).toBeNull();
    await box.send({ t: "worktrees", list: [report("a", { preview: shared(now() + 1) })] });
    expect(seen(phone).worktrees![0]!.preview).toEqual({ url: "https://draft-1.sprites.app/", until: now() + 1 + 24 * HOUR });
  });

  it("none of a box that has no worktrees, such as one rolled back", async () => {
    const { box, phone } = await bot();
    await box.send({ t: "worktrees", list: [report("a")] });
    expect(names(phone)).toEqual(["a"]);
    await box.leave(1000, "upgrading");
    await Box.connect("bot-brew", { caps: ["config"] });
    expect(names(phone)).toEqual([]);
    expect(await rows("SELECT * FROM worktrees")).toEqual([]);
  });
});

describe("a delete", () => {
  it("takes the worktree out of sight at once, and only the box's answer settles it", async () => {
    const { box, phone } = await bot();
    await box.send({ t: "worktrees", list: [report("a"), report("b")] });
    await phone.send({ t: "worktree-remove", bot: "brew-site", id: "a" });
    expect(removals(box)).toEqual([{ t: "worktree-remove", id: "a" }]);
    expect(names(phone)).toEqual(["b"]);
    await box.send({ t: "worktrees", list: [report("a"), report("b", { changes: 1 })] });
    expect(names(phone)).toEqual(["b"]);
    await box.send({ t: "worktrees", list: [report("b", { changes: 1 })], removal: "a" });
    expect(names(phone)).toEqual(["b"]);
    expect(await rows("SELECT id, removing FROM worktrees")).toEqual([{ id: "b", removing: 0 }]);
  });

  it("shows it again where the box answers that it stays", async () => {
    const { box, phone } = await bot();
    await box.send({ t: "worktrees", list: [report("a")] });
    await phone.send({ t: "worktree-remove", bot: "brew-site", id: "a" });
    await box.send({ t: "worktrees", list: [report("a")], removal: "a" });
    expect(names(phone)).toEqual(["a"]);
  });

  it("waits for a machine that is away and wakes it only to close a preview that is open", async () => {
    const { box, phone } = await bot();
    const open = { url: "https://draft-1.sprites.app/", at: T0, until: T0 + 24 * HOUR };
    await box.send({ t: "worktrees", list: [report("a"), report("b", { preview: open }), report("c", { preview: { ...open, until: T0 } })] });
    await box.durable({ t: "accepted", turn: "c:m1" });
    await box.durable({ t: "started", turn: "c:m1" });
    await box.durable({ t: "finished", turn: "c:m1", outcome: { kind: "done" }, reply: "ok", usage: null });
    await box.leave(1000, "sleeping");
    const before = (await wakes()).length;
    for (const id of ["a", "c"]) await phone.send({ t: "worktree-remove", bot: "brew-site", id });
    await settle();
    expect(await wakes()).toHaveLength(before);
    await phone.send({ t: "worktree-remove", bot: "brew-site", id: "b" });
    await settle();
    expect(await wakes()).toHaveLength(before + 1);
    expect(names(phone)).toEqual([]);

    const back = await Box.connect("bot-brew", { caps: CAPS });
    expect(removals(back).map(({ id }) => id).toSorted()).toEqual(["a", "b", "c"]);
  });

  it("is ignored for a worktree the bot does not have", async () => {
    const { box, phone } = await bot();
    await box.send({ t: "worktrees", list: [report("a")] });
    const events = phone.events().length;
    await phone.send({ t: "worktree-remove", bot: "brew-site", id: "x" });
    await phone.send({ t: "worktree-remove", bot: "other", id: "a" });
    expect([removals(box), phone.events().length]).toEqual([[], events]);
  });
});

it("nothing is left of them once the bot is deleted", async () => {
  const { box, phone } = await bot();
  await box.send({ t: "worktrees", list: [report("a")] });
  await phone.send({ t: "delete", bot: "brew-site" });
  await settle();
  expect(await rows("SELECT * FROM worktrees")).toEqual([]);
});
