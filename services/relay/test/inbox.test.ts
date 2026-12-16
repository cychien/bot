import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { LEASE_MS, RETELL_MS, acked, among, available, leased, nextTell, offered, parseWireId, readyRepos, released, renewed, wireId } from "../src/inbox";

const REPO = { owner: "cychien", name: "land-sandbox" };
const L1 = "1".repeat(32);
const L2 = "2".repeat(32);

describe("an item's lease", () => {
  it("merges reasons into one item per pull request and marks it dirty while leased", () => {
    const first = offered(null, REPO, 7, "ci", 1000);
    expect(first).toMatchObject({ pr: "cychien/land-sandbox#7", reasons: ["ci"], firstAt: 1000, lastAt: 1000, lease: null, dirty: false });
    const again = offered(first, REPO, 7, "ci", 2000);
    expect(again).toMatchObject({ reasons: ["ci"], firstAt: 1000, lastAt: 2000, dirty: false });
    const held = leased(again, 3000, L1);
    expect(available(held, 3000 + LEASE_MS - 1)).toBe(false);
    expect(available(held, 3000 + LEASE_MS)).toBe(true);
    expect(offered(held, REPO, 7, "review", 4000)).toMatchObject({ reasons: ["ci", "review"], dirty: true });
  });

  it("closes on the holder's ack, hands a dirty item out again, and ignores any other lease", () => {
    const held = leased(offered(null, REPO, 7, "ci", 0), 10, L1);
    expect(acked(held, L1)).toBeNull();
    expect(acked(held, L2)).toBe(held);
    const dirty = offered(held, REPO, 7, "review", 20);
    expect(acked(dirty, L1)).toMatchObject({ lease: null, leasedUntil: null, dirty: false, reasons: ["ci", "review"] });
    expect(released(held, L1, 5000)).toMatchObject({ lease: null, notBefore: 5000 });
    expect(released(held, L2, 5000)).toBe(held);
    expect(available(released(held, L1, 5000), 4999)).toBe(false);
    expect(renewed(held, L1, 100)).toMatchObject({ leasedUntil: 100 + LEASE_MS });
    expect(renewed(held, L1, 10 + LEASE_MS)).toBe(held);
    expect(renewed(held, L2, 100)).toBe(held);
  });

  it("drops a lease that ran out when new work arrives, so the late holder's ack cannot close it", () => {
    const held = leased(offered(null, REPO, 7, "ci", 0), 10, L1);
    const late = offered(held, REPO, 7, "review", 10 + LEASE_MS + 1);
    expect(late).toMatchObject({ lease: null, leasedUntil: null, reasons: ["ci", "review"] });
    expect(acked(late, L1)).toBe(late);
  });

  it("names the item and its lease in one opaque id", () => {
    const held = leased(offered(null, REPO, 7, "ci", 0), 10, L1);
    expect(parseWireId(wireId(held))).toEqual({ pr: "cychien/land-sandbox#7", lease: L1 });
    expect(parseWireId("cychien%2Fland-sandbox%237@3")).toBeNull();
    expect(parseWireId("nothing")).toBeNull();
  });
});

describe("which repositories have work", () => {
  const OTHER = { owner: "Cychien", name: "Blog" };

  it("names each repository with an available item once, lowercase, and none that is leased or not yet due", () => {
    const free = offered(null, REPO, 1, "ci", 0);
    const twice = offered(null, REPO, 2, "ci", 0);
    const held = leased(offered(null, OTHER, 3, "ci", 0), 0, L1);
    const later = released(leased(offered(null, OTHER, 4, "ci", 0), 0, L2), L2, 5000);
    expect(readyRepos([free, twice, held, later], 100)).toEqual(["cychien/land-sandbox"]);
    expect(readyRepos([held, later], 5000)).toEqual(["cychien/blog"]);
    expect(readyRepos([], 0)).toEqual([]);
  });

  it("tells again at the next lease end or not-before, and while work waits for a taker", () => {
    const held = leased(offered(null, REPO, 1, "ci", 0), 0, L1);
    const later = released(leased(offered(null, REPO, 2, "ci", 0), 0, L2), L2, 5000);
    const waiting = offered(null, REPO, 3, "ci", 0);
    expect(nextTell([held, later], 100, 0)).toBe(5000);
    expect(nextTell([held], 100, 0)).toBe(LEASE_MS);
    expect(nextTell([waiting], 100, 100)).toBe(100 + RETELL_MS);
    expect(nextTell([waiting], 100 + RETELL_MS - 1, 100)).toBe(100 + RETELL_MS);
    expect(nextTell([waiting], 100 + 2 * RETELL_MS, 100)).toBe(100 + 2 * RETELL_MS);
    expect(nextTell([held, waiting], 100, 100)).toBe(Math.min(LEASE_MS, 100 + RETELL_MS));
    expect(nextTell([], 100, 100)).toBeNull();
  });

  it("filters by repository without regard to case", () => {
    const item = offered(null, OTHER, 1, "ci", 0);
    expect(among(item, new Set(["cychien/blog"]))).toBe(true);
    expect(among(item, new Set(["cychien/land-sandbox"]))).toBe(false);
    expect(among(item, null)).toBe(true);
  });
});

type Told = { told(): Promise<string[][]> };
const chat = () => env.CHAT as unknown as Told;

const api = (path: string, init: RequestInit = {}, bearer = "machine-token") =>
  exports.default.fetch(new Request(`https://relay.test${path}`, { ...init, headers: { authorization: `Bearer ${bearer}`, ...(init.headers ?? {}) } }));

describe("the runner API", () => {
  it("leases at most the limit asked for, one when it asks for none, and ten by default", async () => {
    const box = env.INBOX.get(env.INBOX.idFromName("inbox"));
    for (const n of [51, 52, 53]) await box.offer(REPO, n, "ci", Date.now());
    const zero = (await (await api("/v1/inbox?wait=0&limit=0")).json()) as { items: { number: number }[] };
    expect(zero.items.map((i) => i.number)).toEqual([51]);
    const rest = (await (await api("/v1/inbox?wait=0")).json()) as { items: { number: number }[] };
    expect(rest.items.map((i) => i.number)).toEqual([52, 53]);
  });

  it("needs a machine token the gateway names", async () => {
    for (const token of ["nope", "bk1.test.owner.bot.1.bad", "cs2.owner.bad"]) {
      expect((await api("/v1/inbox?wait=0", {}, token)).status).toBe(401);
    }
    expect((await exports.default.fetch(new Request("https://relay.test/v1/inbox"))).status).toBe(401);
  });

  it("leases an offered item, keeps it from a second taker, and closes it on ack", async () => {
    const box = env.INBOX.get(env.INBOX.idFromName("inbox"));
    await box.offer(REPO, 41, "ci", Date.now());
    const first = (await (await api("/v1/inbox?wait=0")).json()) as { items: { id: string; number: number; reasons: string[] }[] };
    expect(first.items.map((i) => [i.number, i.reasons])).toEqual([[41, ["ci"]]]);
    expect(((await (await api("/v1/inbox?wait=0")).json()) as { items: unknown[] }).items).toEqual([]);
    const id = encodeURIComponent(first.items[0].id);
    expect((await api(`/v1/inbox/${id}/renew`, { method: "POST" })).status).toBe(204);
    expect((await api(`/v1/inbox/${id}/ack`, { method: "POST" })).status).toBe(204);
    expect((await api(`/v1/inbox/${id}/ack`, { method: "POST" })).status).toBe(404);
  });

  it("wakes a waiting long poll when an item is offered", async () => {
    const box = env.INBOX.get(env.INBOX.idFromName("inbox"));
    const started = Date.now();
    const waiting = api("/v1/inbox?wait=5");
    setTimeout(() => void box.offer(REPO, 42, "review", Date.now()), 300);
    const got = (await (await waiting).json()) as { items: { number: number; id: string }[] };
    expect(got.items.map((i) => i.number)).toEqual([42]);
    expect(Date.now() - started).toBeLessThan(4000);
    const released = await api(`/v1/inbox/${encodeURIComponent(got.items[0].id)}/release`, { method: "POST", body: JSON.stringify({ not_before: Date.now() / 1000 + 600 }) });
    expect(released.status).toBe(204);
    expect(((await (await api("/v1/inbox?wait=0")).json()) as { items: unknown[] }).items).toEqual([]);
    expect((await api(`/v1/inbox/${encodeURIComponent(got.items[0].id)}/release`, { method: "POST", body: "{}" })).status).toBe(400);
  });
});

/** Close every item available now, so a test starts from an inbox with no work left over from the tests before it. */
async function drain(): Promise<void> {
  for (;;) {
    const { items } = (await (await api("/v1/inbox?wait=0")).json()) as { items: { id: string }[] };
    if (!items.length) return;
    for (const item of items) await api(`/v1/inbox/${encodeURIComponent(item.id)}/ack`, { method: "POST" });
  }
}

describe("telling chat about land work", () => {
  beforeEach(drain);

  it("tells chat the repository when an item is offered", async () => {
    await chat().told();
    const box = env.INBOX.get(env.INBOX.idFromName("inbox"));
    await box.offer(REPO, 61, "ci", Date.now());
    await box.offer(REPO, 61, "review", Date.now());
    expect(await chat().told()).toEqual([["cychien/land-sandbox"], ["cychien/land-sandbox"]]);
  });

  it("tells chat again when a released item comes due, from the inbox's alarm", async () => {
    const box = env.INBOX.get(env.INBOX.idFromName("inbox"));
    await box.offer(REPO, 62, "ci", Date.now());
    const [item] = (await (await api("/v1/inbox?wait=0")).json() as { items: { id: string }[] }).items;
    await chat().told();
    await api(`/v1/inbox/${encodeURIComponent(item.id)}/release`, { method: "POST", body: JSON.stringify({ not_before: Date.now() / 1000 + 0.2 }) });
    expect(await chat().told()).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(await chat().told()).toEqual([["cychien/land-sandbox"]]);
  });

  it("keeps an alarm to tell chat again while an item waits for a taker, and none once it is taken", async () => {
    const box = env.INBOX.get(env.INBOX.idFromName("inbox"));
    const before = Date.now();
    await box.offer(REPO, 64, "ci", before);
    const alarm = await runInDurableObject(box, (_, state) => state.storage.getAlarm());
    expect(alarm).toBeGreaterThanOrEqual(before + RETELL_MS);
    expect(alarm).toBeLessThanOrEqual(Date.now() + RETELL_MS);
    await api("/v1/inbox?wait=0");
    expect(await runInDurableObject(box, (_, state) => state.storage.getAlarm())).toBeGreaterThan(Date.now() + RETELL_MS);
  });

  it("does not put off telling chat again when another repository's item is taken", async () => {
    const box = env.INBOX.get(env.INBOX.idFromName("inbox"));
    await box.offer(REPO, 65, "ci", Date.now());
    await box.offer({ owner: "cychien", name: "blog" }, 66, "ci", Date.now());
    const before = await runInDurableObject(box, (_, state) => state.storage.getAlarm());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(((await (await api("/v1/inbox?wait=0&repo=cychien/blog")).json()) as { items: unknown[] }).items).toHaveLength(1);
    expect(await runInDurableObject(box, (_, state) => state.storage.getAlarm())).toBe(before);
  });

  it("does not tell chat when a taker leases the item", async () => {
    const box = env.INBOX.get(env.INBOX.idFromName("inbox"));
    await box.offer(REPO, 63, "ci", Date.now());
    await chat().told();
    expect(((await (await api("/v1/inbox?wait=0")).json()) as { items: unknown[] }).items).toHaveLength(1);
    expect(await chat().told()).toEqual([]);
  });
});

describe("taking only one's own repositories", () => {
  beforeEach(drain);

  it("leases items of the named repositories only, matching case-insensitively", async () => {
    const box = env.INBOX.get(env.INBOX.idFromName("inbox"));
    await box.offer({ owner: "cychien", name: "blog" }, 71, "ci", Date.now());
    await box.offer(REPO, 72, "ci", Date.now());
    const mine = (await (await api("/v1/inbox?wait=0&repo=Cychien/Land-Sandbox")).json()) as { items: { number: number }[] };
    expect(mine.items.map((i) => i.number)).toEqual([72]);
    const none = (await (await api("/v1/inbox?wait=0&repo=cychien/land-sandbox")).json()) as { items: unknown[] };
    expect(none.items).toEqual([]);
    const rest = (await (await api("/v1/inbox?wait=0&repo=cychien/blog&repo=cychien/land-sandbox")).json()) as { items: { number: number }[] };
    expect(rest.items.map((i) => i.number)).toEqual([71]);
  });

  it("refuses a repository that is not owner/name", async () => {
    expect((await api("/v1/inbox?wait=0&repo=nope")).status).toBe(400);
    expect((await api("/v1/inbox?wait=0&repo=a/b/c")).status).toBe(400);
  });
});
