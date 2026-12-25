import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import type { Read } from "../src/github";
import { type Mark, RETRY_MS, agentWork, departed, reviewDelta, touches } from "../src/hub";

const H = (c: string) => c.repeat(40);
const read: Read = {
  landing: {
    stacked: true,
    reviewers: ["cychien"],
    layers: [
      { number: 86, head: H("a"), block: null, pending: false, behind: false, armed: false, asked: [] },
      { number: 87, head: H("b"), block: "red", pending: false, behind: false, armed: false, asked: [] },
      { number: 88, head: H("c"), block: "conflict", pending: false, behind: false, armed: false, asked: [] },
    ],
  },
  base: "main",
  heads: [H("a"), H("b"), H("c")],
  branches: ["land/86", "main", "land/87", "land/88"],
  reviews: [],
};
const mark = (touch: Mark["touch"], reasons: Mark["reasons"] = []): Mark => ({ touch, reasons, firstAt: 1, lastAt: 2, version: 1 });

describe("which landing a mark names", () => {
  it("matches its base, any of its branches, its pull requests, and its heads", () => {
    expect(touches(read, mark({ kind: "base", branch: "main" }))).toBe(true);
    expect(touches(read, mark({ kind: "base", branch: "land/87" }))).toBe(true);
    expect(touches(read, mark({ kind: "base", branch: "elsewhere" }))).toBe(false);
    expect(touches(read, mark({ kind: "pull", number: 88, reason: null }))).toBe(true);
    expect(touches(read, mark({ kind: "pull", number: 5, reason: null }))).toBe(false);
    expect(touches(read, mark({ kind: "commit", sha: H("b"), reason: null }))).toBe(true);
    expect(touches(read, mark({ kind: "commit", sha: H("d"), reason: null }))).toBe(false);
  });
});

describe("the work the hub offers the inbox", () => {
  it("names what deliveries said and what GitHub shows, once per head and block", () => {
    const work = agentWork(read, [mark({ kind: "pull", number: 86, reason: "review" }, ["review"]), mark({ kind: "commit", sha: H("b"), reason: "ci" }, ["ci"])], new Map());
    expect(Object.fromEntries(work)).toEqual({
      86: { reasons: ["review"], digest: null },
      87: { reasons: ["ci"], digest: `${H("b")}:red` },
      88: { reasons: ["conflict"], digest: `${H("c")}:conflict` },
    });
    const later = agentWork(read, [], new Map([[87, `${H("b")}:red`], [88, `${H("c")}:conflict`]]));
    expect(Object.fromEntries(later)).toEqual({});
  });
});

async function signed(event: string, id: string, payload: unknown, secret = "webhook-secret") {
  const body = JSON.stringify(payload);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  const signature = `sha256=${Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  return exports.default.fetch(new Request("https://relay.test/github/webhook", {
    method: "POST", body, headers: { "x-github-event": event, "x-github-delivery": id, "x-hub-signature-256": signature, "content-type": "application/json" },
  }));
}

describe("the webhook route", () => {
  // The test gateway refuses every token for owner "refused", so an alarm these deliveries set never reaches GitHub.
  const push = { ref: "refs/heads/main", repository: { full_name: "refused/hub-test" } };
  it("refuses a delivery whose signature is not the secret's, and marks nothing", async () => {
    const response = await signed("push", "d-bad", push, "not-the-secret");
    expect(response.status).toBe(401);
    const hub = env.REPO_HUB.get(env.REPO_HUB.idFromName("refused/hub-test"));
    expect(await hub.deliver({ id: "d-bad", repo: { owner: "refused", name: "hub-test" }, touch: { kind: "base", branch: "main" } }, Date.now())).toBe("marked");
  });

  it("knows a delivery by its signed body, so a replay under a new id header is still a duplicate", async () => {
    const body = { ref: "refs/heads/main", repository: { full_name: "refused/hub-test" }, after: "x".repeat(40) };
    expect(await (await signed("push", "d-a", body, "land-secret")).json()).toEqual({ accepted: "refused/hub-test" });
    const hub = env.REPO_HUB.get(env.REPO_HUB.idFromName("refused/hub-test"));
    const raw = new TextEncoder().encode(JSON.stringify(body));
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", raw)), (b) => b.toString(16).padStart(2, "0")).join("");
    expect(await hub.deliver({ id: digest, repo: { owner: "refused", name: "hub-test" }, touch: { kind: "base", branch: "main" } }, Date.now())).toBe("duplicate");
  });

  it("keeps the latest force push of each branch, which a plain push does not move", async () => {
    const hub = env.REPO_HUB.get(env.REPO_HUB.idFromName("refused/rewritten-test"));
    const repo = { owner: "refused", name: "rewritten-test" };
    await hub.deliver({ id: "r-1", repo, touch: { kind: "base", branch: "land/86", rewrittenAt: 2000 } }, Date.now());
    await hub.deliver({ id: "r-2", repo, touch: { kind: "base", branch: "land/86", rewrittenAt: 1000 } }, Date.now());
    await hub.deliver({ id: "r-3", repo, touch: { kind: "base", branch: "land/86" } }, Date.now());
    await hub.deliver({ id: "r-4", repo, touch: { kind: "base", branch: "land/87", rewrittenAt: 3000 } }, Date.now());
    const rows = await runInDurableObject(hub, (_, state) => state.storage.sql.exec("SELECT branch, at FROM rewritten ORDER BY branch").toArray());
    expect(rows).toEqual([{ branch: "land/86", at: 2000 }, { branch: "land/87", at: 3000 }]);
  });

  it("keeps when each branch's gate last changed", async () => {
    const hub = env.REPO_HUB.get(env.REPO_HUB.idFromName("refused/gate-test"));
    const repo = { owner: "refused", name: "gate-test" };
    await hub.deliver({ id: "g-1", repo, touch: { kind: "base", branch: "main", gateAt: 2000 } }, Date.now());
    await hub.deliver({ id: "g-2", repo, touch: { kind: "base", branch: "main", gateAt: 1000 } }, Date.now());
    await hub.deliver({ id: "g-3", repo, touch: { kind: "base", branch: "main" } }, Date.now());
    const rows = await runInDurableObject(hub, (_, state) => state.storage.sql.exec("SELECT branch, at FROM gate").toArray());
    expect(rows).toEqual([{ branch: "main", at: 2000 }]);
  });

  it("accepts a signed delivery at once, and a replay of its id changes nothing", async () => {
    expect((await signed("push", "d-1", push, "land-secret")).status).toBe(202);
    expect(await (await signed("ping", "d-2", { zen: "x", repository: { full_name: "refused/hub-test" } })).json()).toEqual({ ignored: true });
    const hub = env.REPO_HUB.get(env.REPO_HUB.idFromName("refused/hub-test"));
    const again = { id: "d-replay", repo: { owner: "refused", name: "hub-test" }, touch: { kind: "base" as const, branch: "main" } };
    expect(await hub.deliver(again, Date.now())).toBe("marked");
    expect(await hub.deliver(again, Date.now())).toBe("duplicate");
  });

  it("keeps public app webhooks out of the legacy hub and legacy webhooks out of the connector", async () => {
    const gateway = env.GATEWAY as unknown as { heard(): Promise<{ event: string }[]> };
    await gateway.heard();
    const body = { ref: "refs/heads/main", repository: { full_name: "refused/isolation" } };
    expect(await (await signed("push", "new", body)).json()).toEqual({ accepted: true });
    expect(await (await signed("push", "old", body, "land-secret")).json()).toEqual({ accepted: "refused/isolation" });
    await vi.waitFor(async () => expect((await gateway.heard()).map(r => r.event)).toEqual(["push"]));
  });

  it("hands only signed rule and Coding events to the gateway by body digest", async () => {
    const gateway = env.GATEWAY as unknown as { heard(): Promise<{ event: string; delivery: string; action: string }[]> };
    await gateway.heard();
    const issue = { action: "opened", issue: { number: 7 }, repository: { full_name: "refused/hub-test" } };
    expect((await signed("issues", "i-1", issue)).status).toBe(202);
    expect((await signed("pull_request_review", "r-1", { action: "submitted", pull_request: { number: 8 }, repository: { full_name: "refused/hub-test" } })).status).toBe(202);
    expect((await signed("push", "p-1", push)).status).toBe(202);
    const more = ["issue_comment", "pull_request_review_comment", "workflow_run", "check_suite", "check_run", "status"];
    for (const name of more) expect((await signed(name, name, { ...issue, action: name })).status).toBe(202);
    expect((await signed("ping", "ping", issue)).status).toBe(202);
    expect((await signed("issues", "i-bad", issue, "not-the-secret")).status).toBe(401);
    let heard: Awaited<ReturnType<typeof gateway.heard>> = [];
    for (let i = 0; i < 50 && heard.length < 3 + more.length; i++) {
      heard.push(...(await gateway.heard()));
      await new Promise((r) => setTimeout(r, 10));
    }
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(issue)))), (b) => b.toString(16).padStart(2, "0")).join("");
    expect(heard).toHaveLength(3 + more.length);
    expect(heard).toEqual(expect.arrayContaining([
      { event: "issues", delivery: digest, action: "opened" },
      { event: "pull_request_review", delivery: expect.stringMatching(/^[0-9a-f]{64}$/), action: "submitted" },
      expect.objectContaining({ event: "push" }),
      ...more.map(event => ({ event, delivery: expect.stringMatching(/^[0-9a-f]{64}$/), action: event })),
    ]));
  });
});

describe("what chat hears about reviews", () => {
  const REPO = { owner: "Cychien", name: "Brew-Site" };
  const read = (layers: { number: number; block: Read["landing"]["layers"][number]["block"] }[], reviews: Read["reviews"]): Read => ({
    landing: { stacked: false, reviewers: ["cychien"], layers: layers.map((l) => ({ ...l, head: "h", pending: false, behind: false, armed: false, asked: [] })) },
    base: "main",
    heads: [],
    branches: [],
    reviews,
  });
  const URL = (n: number) => `https://github.com/Cychien/Brew-Site/pull/${n}`;

  it("says a new review once, again only when its preview appears, and parks or asks GitHub about the ones that left", () => {
    const landings = [read([{ number: 1, block: "held" }, { number: 2, block: "held" }, { number: 3, block: "parked" }, { number: 4, block: null }, { number: 5, block: "parked" }, { number: 6, block: "held" }], [
      { number: 1, title: "One", preview: null },
      { number: 2, title: "Two", preview: "https://p2.example" },
      { number: 3, title: "Three", preview: null },
      { number: 6, title: "Six", preview: null },
    ])];
    const waits = { preview: null, parked: false };
    const parked = { preview: null, parked: true };
    const told = new Map([[1, waits], [2, waits], [3, waits], [4, waits], [5, parked], [6, parked], [8, parked], [9, waits]]);
    const delta = reviewDelta(REPO, told, landings);
    expect(delta.reviews).toEqual([
      { repo: "cychien/brew-site", number: 2, title: "Two", url: URL(2), preview: "https://p2.example", state: "held" },
      { repo: "cychien/brew-site", number: 6, title: "Six", url: URL(6), preview: null, state: "held" },
      { repo: "cychien/brew-site", number: 3, title: "", url: URL(3), preview: null, state: "parked" },
    ]);
    expect(delta.left).toEqual([8, 9]);
    expect(reviewDelta(REPO, new Map(), landings).reviews.map((r) => [r.number, r.state])).toEqual([[1, "held"], [2, "held"], [6, "held"]]);
  });
});

describe("which pull requests the hub asks GitHub about after a read", () => {
  it("names each one open at the last read that no landing holds now", () => {
    expect(departed([85, 86, 87, 90], [read])).toEqual([85, 90]);
    expect(departed([86], [])).toEqual([86]);
    expect(departed([], [read])).toEqual([]);
  });
});
