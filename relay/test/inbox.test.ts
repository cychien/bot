import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { LEASE_MS, acked, available, leased, offered, parseWireId, released, renewed, wireId } from "../src/inbox";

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
    expect((await api("/v1/inbox?wait=0", {}, "nope")).status).toBe(401);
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
