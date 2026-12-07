import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import type { Read } from "../src/github";
import { type Mark, PREVIEW_SWEEP_MS, RETRY_MS, agentWork, closing, touches } from "../src/hub";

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

describe("closed pull requests and their previews", () => {
  it("reads only the pull requests a closed delivery named, and never offers their close as a landing's work", () => {
    const marks = [mark({ kind: "pull", number: 90, reason: "closed" }, ["closed"]), mark({ kind: "pull", number: 86, reason: "closed" }, ["review", "closed"]),
      mark({ kind: "pull", number: 91, reason: null }), mark({ kind: "base", branch: "main" })];
    expect(closing(marks)).toEqual([90, 86]);
    expect(Object.fromEntries(agentWork(read, marks, new Map([[87, `${H("b")}:red`], [88, `${H("c")}:conflict`]])))).toEqual({ 86: { reasons: ["review"], digest: null } });
  });

  it("offers the inbox each closed bot pull request whose preview is up, then looks again a day later", async () => {
    const live = (number: number, over: Record<string, unknown> = {}) => ({
      number, state: "MERGED", isCrossRepository: false, author: { login: "cychien-land", __typename: "Bot" },
      body: `## Preview\n\n<!-- land:preview v1 {"head": "${H("1")}", "paths": [], "url": "https://p.example/x"} -->`, ...over,
    });
    const queries: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const query = String(JSON.parse(String(init?.body)).query);
      queries.push(query);
      const repository = query.includes("recent:")
        ? { p90: live(90), recent: { nodes: [live(90), live(92), live(93, { body: "## Scope" }), live(94, { author: { login: "someone", __typename: "User" } })] } }
        : { owner: { login: "cychien" }, defaultBranchRef: { name: "main" }, pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
            config: { text: JSON.stringify({ version: 1, mode: "gated", checks: [], preview: "echo https://p.example/x", preview_cleanup: "echo down" }) } };
      return new Response(JSON.stringify({ data: { repository } }));
    });
    const hub = env.REPO_HUB.get(env.REPO_HUB.idFromName("cychien/preview-sweep"));
    try {
      const at = Date.now();
      await hub.deliver({ id: "closed-90", repo: { owner: "cychien", name: "preview-sweep" }, touch: { kind: "pull", number: 90, reason: "closed" } }, at);
      const inbox = env.INBOX.get(env.INBOX.idFromName("inbox"));
      const items = () => runInDurableObject(inbox, (_, state) =>
        state.storage.sql.exec("SELECT number, reasons FROM item WHERE repo = 'cychien/preview-sweep' ORDER BY number").toArray());
      await vi.waitFor(async () => expect(await items()).toHaveLength(2));
      expect(await items()).toEqual([{ number: 90, reasons: '["closed"]' }, { number: 92, reasons: '["closed"]' }]);
      expect(queries.filter((q) => q.includes("recent:"))).toHaveLength(1);
      const [sweepAt, alarm] = await runInDurableObject(hub, async (_, state) => [
        Number(state.storage.sql.exec("SELECT value FROM meta WHERE key = 'preview_sweep_at'").one().value), await state.storage.getAlarm()]);
      expect(sweepAt).toBeGreaterThanOrEqual(at + PREVIEW_SWEEP_MS);
      expect(alarm).toBe(sweepAt);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("reads no closed pull request in a repository whose config names no preview_cleanup", async () => {
    const queries: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      queries.push(String(JSON.parse(String(init?.body)).query));
      return new Response(JSON.stringify({ data: { repository: { owner: { login: "cychien" }, defaultBranchRef: { name: "main" },
        config: { text: JSON.stringify({ version: 1, mode: "gated", checks: [], preview: "npx vercel deploy --yes" }) },
        pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }));
    });
    const hub = env.REPO_HUB.get(env.REPO_HUB.idFromName("cychien/vercel-previews"));
    try {
      await hub.deliver({ id: "closed-5", repo: { owner: "cychien", name: "vercel-previews" }, touch: { kind: "pull", number: 5, reason: "closed" } }, Date.now());
      await vi.waitFor(async () => expect(await runInDurableObject(hub, (_, state) => state.storage.sql.exec("SELECT key FROM mark").toArray())).toEqual([]));
      expect(queries.some((q) => q.includes("pullRequest(number:"))).toBe(false);
      expect(await runInDurableObject(hub, async (_, state) => state.storage.getAlarm())).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("keeps a closed delivery and retries later when its preview cannot be read, and lets every other mark go", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const query = String(JSON.parse(String(init?.body)).query);
      if (query.includes("pullRequest(number:")) return new Response(JSON.stringify({ errors: [{ message: "secondary rate limit" }] }));
      return new Response(JSON.stringify({ data: { repository: { owner: { login: "cychien" }, defaultBranchRef: { name: "main" },
        config: { text: JSON.stringify({ version: 1, mode: "gated", checks: [], preview: "x", preview_cleanup: "y" }) },
        pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }));
    });
    const hub = env.REPO_HUB.get(env.REPO_HUB.idFromName("cychien/preview-unread"));
    try {
      const repo = { owner: "cychien", name: "preview-unread" };
      await runInDurableObject(hub, async (instance, state) => {
        await instance.deliver({ id: "c-1", repo, touch: { kind: "pull", number: 6, reason: "closed" } }, Date.now());
        await instance.deliver({ id: "c-2", repo, touch: { kind: "pull", number: 6, reason: "comment" } }, Date.now());
        await instance.deliver({ id: "b-1", repo, touch: { kind: "base", branch: "main" } }, Date.now());
        await state.storage.deleteAlarm();
      });
      const before = Date.now();
      await runInDurableObject(hub, (instance) => instance.alarm());
      const [keys, alarm] = await runInDurableObject(hub, async (_, state) => [
        state.storage.sql.exec("SELECT key, reasons FROM mark").toArray().map((r) => `${r.key} ${r.reasons}`), await state.storage.getAlarm()]);
      expect(keys).toEqual(['pull:6 ["closed"]']);
      expect(Number(alarm)).toBeGreaterThanOrEqual(before + RETRY_MS);
    } finally {
      fetchSpy.mockRestore();
    }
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
    expect(await (await signed("push", "d-a", body)).json()).toEqual({ accepted: "refused/hub-test" });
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

  it("accepts a signed delivery at once, and a replay of its id changes nothing", async () => {
    expect((await signed("push", "d-1", push)).status).toBe(202);
    expect(await (await signed("ping", "d-2", { zen: "x", repository: { full_name: "refused/hub-test" } })).json()).toEqual({ ignored: true });
    const hub = env.REPO_HUB.get(env.REPO_HUB.idFromName("refused/hub-test"));
    const again = { id: "d-replay", repo: { owner: "refused", name: "hub-test" }, touch: { kind: "base" as const, branch: "main" } };
    expect(await hub.deliver(again, Date.now())).toBe("marked");
    expect(await hub.deliver(again, Date.now())).toBe("duplicate");
  });
});
