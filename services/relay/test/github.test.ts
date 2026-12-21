import { describe, expect, it, vi } from "vitest";
import { GitHub, REVIEW_WANTED, Unavailable, checks, config, landingsOf, reviewOf } from "../src/github";

const BOT = "cychien-land[bot]";
const H = (c: string) => c.repeat(40);
const run = (name: string, status: string, conclusion: string | null, event = "pull_request") => ({
  __typename: "CheckRun", name, status, conclusion, checkSuite: { app: { slug: "github-actions" }, workflowRun: { event } },
});
const policy = (conclusion: string | null, status = "COMPLETED") => run("land/policy", status, conclusion, "pull_request_target");
const suite = (status = "COMPLETED") => ({ status, app: { slug: "github-actions" }, workflowRun: { event: "pull_request" } });

function pr(number: number, over: Record<string, unknown> = {}) {
  return {
    id: `PR_${number}`, number, body: "## Scope\n\nx", headRefOid: H(String(number % 10)), headRefName: `land/${number}`, baseRefName: "main",
    isCrossRepository: false, author: { login: "cychien-land", __typename: "Bot" }, mergeable: "MERGEABLE", autoMergeRequest: null,
    labels: { nodes: [] }, stack: null, stackEntry: null,
    head: { nodes: [{ commit: { checkSuites: { nodes: [suite()] }, statusCheckRollup: { contexts: { nodes: [run("test", "COMPLETED", "SUCCESS"), policy("SUCCESS")] } } } }] },
    reviewThreads: { nodes: [] }, latestOpinionatedReviews: { nodes: [] }, reviewRequests: { nodes: [] },
    ...over,
  };
}

const repo = (prs: unknown[], conf: unknown = { version: 1, mode: "gated", checks: ["test"], reviewers: [] }) => ({
  owner: { login: "cychien" }, defaultBranchRef: { name: "main" }, config: conf === null ? null : { text: JSON.stringify(conf) }, pullRequests: { nodes: prs },
});

describe("the default branch's config", () => {
  it("is gated only as a version 1 config whose mode is gated", () => {
    expect(config(JSON.stringify({ version: 1, mode: "gated", checks: ["test"], reviewers: ["cychien"] })))
      .toEqual({ gated: true, checks: ["test"], reviewers: ["cychien"] });
    expect(config(JSON.stringify({ version: 1, mode: "local-merge" })).gated).toBe(false);
    expect(config("{broken").gated).toBe(false);
    expect(config(null).gated).toBe(false);
  });
});

describe("required checks, read as land_lib's parse_checks reads them", () => {
  const commit = (contexts: unknown[], suites: unknown[] = [suite()]) => ({ checkSuites: { nodes: suites }, statusCheckRollup: { contexts: { nodes: contexts } } });
  it("counts land/policy only from Actions on pull_request_target, and a red report over a green one", () => {
    expect(Object.fromEntries(checks(commit([run("test", "COMPLETED", "SUCCESS"), run("land/policy", "COMPLETED", "SUCCESS", "pull_request")]), ["test"])))
      .toEqual({ test: "passed", "land/policy": "pending" });
    expect(Object.fromEntries(checks(commit([run("test", "COMPLETED", "FAILURE"), run("test", "COMPLETED", "SUCCESS"), policy("SUCCESS")]), ["test"])))
      .toEqual({ test: "failed", "land/policy": "passed" });
  });
  it("calls a required check nobody reported pending until every run finished, then failed", () => {
    expect(checks(commit([policy("SUCCESS")], [suite("IN_PROGRESS")]), ["e2e"]).get("e2e")).toBe("pending");
    expect(checks(commit([policy("SUCCESS")]), ["e2e"]).get("e2e")).toBe("failed");
    expect(checks(commit([], []), ["e2e"]).get("e2e")).toBe("pending");
  });
});

describe("open bot pull requests as landings", () => {
  it("leaves all Coding PRs to the owner and GitHub, even if their checks already passed", () => {
    const coding = ["review", "visual", "auto"].map((mode, i) => pr(i + 1, { body: `Change\n\n<!-- bucky:coding ${mode} -->` }));
    const state = landingsOf(repo([...coding, pr(4)]), BOT, new Map());
    expect(state.landings.flatMap(r => r.landing.layers.map(l => l.number))).toEqual([4]);
  });

  it("groups a stack bottom to top, reads each layer's block, and leaves other authors and forks out", () => {
    const state = landingsOf(
      repo([
        pr(88, { stack: { number: 89, baseRefName: "main", entries: { nodes: [] } }, stackEntry: { position: 3 }, baseRefName: "land/87", autoMergeRequest: { enabledAt: "x" } }),
        pr(86, { stack: { number: 89, baseRefName: "main", entries: { nodes: [] } }, stackEntry: { position: 1 } }),
        pr(87, { stack: { number: 89, baseRefName: "main", entries: { nodes: [] } }, stackEntry: { position: 2 }, baseRefName: "land/86",
          head: { nodes: [{ commit: { checkSuites: { nodes: [suite()] }, statusCheckRollup: { contexts: { nodes: [run("test", "COMPLETED", "SUCCESS"), policy("FAILURE")] } } } }] },
          reviewRequests: { nodes: [{ requestedReviewer: { login: "cychien" } }] } }),
        pr(90, { author: { login: "someone", __typename: "User" } }),
        pr(91, { isCrossRepository: true }),
        pr(92),
      ]),
      BOT,
      new Map([[86, true]]),
    );
    expect(state.gated).toBe(true);
    expect(state.landings.map((r) => [r.landing.stacked, r.base, r.landing.layers.map((l) => l.number)])).toEqual([
      [true, "main", [86, 87, 88]],
      [false, "main", [92]],
    ]);
    const [stack] = state.landings;
    expect(stack.landing.reviewers).toEqual(["cychien"]);
    expect(stack.landing.layers.map((l) => [l.block, l.behind, l.armed, l.asked])).toEqual([
      [null, true, false, []],
      ["held", false, false, ["cychien"]],
      [null, false, true, []],
    ]);
    expect(stack.branches).toEqual(["land/86", "main", "land/87", "land/88"]);
  });

  it("leaves out a user who took the bot's name, and a stack holding an open layer the bot did not open", () => {
    const impostor = pr(73, { author: { login: "cychien-land", __typename: "User" } });
    const entry = (state: string, login = "cychien-land", typename = "Bot") => ({ pullRequest: { state, author: { login, __typename: typename } } });
    const mixed = { number: 77, baseRefName: "main", entries: { nodes: [entry("OPEN"), entry("OPEN", "someone", "User"), entry("OPEN")] } };
    const partly = { number: 78, baseRefName: "main", entries: { nodes: [entry("MERGED"), entry("MERGED", "someone", "User"), entry("OPEN"), entry("OPEN")] } };
    const state = landingsOf(repo([impostor, pr(74, { stack: mixed, stackEntry: { position: 1 } }), pr(75, { stack: mixed, stackEntry: { position: 3 } }),
      pr(79, { stack: partly, stackEntry: { position: 3 } }), pr(80, { stack: partly, stackEntry: { position: 4 } }), pr(76)]), BOT, new Map());
    expect(state.landings.map((r) => r.landing.layers.map((l) => l.number))).toEqual([[79, 80], [76]]);
  });

  it("orders a layer's blocks: parked, conflict, red, an answer owed, then held", () => {
    const red = { nodes: [{ commit: { checkSuites: { nodes: [suite()] }, statusCheckRollup: { contexts: { nodes: [run("test", "COMPLETED", "FAILURE"), policy("FAILURE")] } } } }] };
    const thread = (login: string) => ({ nodes: [{ isResolved: false, comments: { nodes: [{ author: { login } }] } }] });
    const cases: [Record<string, unknown>, string | null][] = [
      [{ labels: { nodes: [{ name: "land:parked" }] }, mergeable: "CONFLICTING" }, "parked"],
      [{ mergeable: "CONFLICTING", head: red }, "conflict"],
      [{ head: red, reviewThreads: thread("cychien") }, "red"],
      [{ reviewThreads: thread("cychien") }, "answer"],
      [{ reviewThreads: thread(BOT) }, "held"],
      [{ body: "## Scope\n\nx\n\n## Not ready to merge\n\nthe e2e run failed" }, "held"],
      [{ labels: { nodes: [{ name: "do not merge" }] } }, "held"],
      [{}, null],
    ];
    for (const [over, block] of cases) {
      expect(landingsOf(repo([pr(70, over)]), BOT, new Map()).landings[0].landing.layers[0].block, JSON.stringify(over)).toBe(block);
    }
  });

  it("asks the config's reviewers, else the owner, and counts an approval only on the head", () => {
    const state = landingsOf(repo([pr(71, { latestOpinionatedReviews: { nodes: [{ author: { login: "cychien" }, state: "APPROVED", commit: { oid: H("0") } }] } })],
      { version: 1, mode: "gated", checks: [] }), BOT, new Map());
    expect(state.landings[0].landing.reviewers).toEqual(["cychien"]);
    expect(state.landings[0].landing.layers[0].asked).toEqual([]);
    const onHead = landingsOf(repo([pr(71, { latestOpinionatedReviews: { nodes: [{ author: { login: "cychien" }, state: "APPROVED", commit: { oid: H("1") } }] } })]), BOT, new Map());
    expect(onHead.landings[0].landing.layers[0].asked).toEqual(["cychien"]);
  });

  it("holds a layer whose base was force-pushed until a verdict run that started after the push's second", () => {
    const at = Date.parse("2026-12-03T10:00:00Z");
    const startedAt = (iso: string) => ({ head: { nodes: [{ commit: { checkSuites: { nodes: [suite()] }, statusCheckRollup: { contexts: { nodes: [
      run("test", "COMPLETED", "SUCCESS"), { ...policy("SUCCESS"), startedAt: iso }] } } } }] } });
    const block = (over: Record<string, unknown>, rewritten: Map<string, number>) =>
      landingsOf(repo([pr(70, { baseRefName: "land/69", ...over })]), BOT, new Map(), rewritten).landings[0].landing.layers[0].block;
    expect(block(startedAt("2026-12-03T09:59:00Z"), new Map([["land/69", at]]))).toBe("stale");
    expect(block(startedAt("2026-12-03T10:00:00Z"), new Map([["land/69", at]]))).toBe("stale");
    expect(block(startedAt("2026-12-03T10:00:01Z"), new Map([["land/69", at]]))).toBe(null);
    expect(block({}, new Map([["land/69", at]]))).toBe("stale");
    expect(block(startedAt("2026-12-03T09:59:00Z"), new Map([["main", at]]))).toBe(null);
    expect(block({ ...startedAt("2026-12-03T09:59:00Z"), head: { nodes: [{ commit: { checkSuites: { nodes: [suite()] }, statusCheckRollup: { contexts: { nodes: [
      run("test", "COMPLETED", "FAILURE"), policy("SUCCESS")] } } } }] } }, new Map([["land/69", at]]))).toBe("red");
  });

  it("asks again when the verdict waits for a review, whatever approval GitHub moved onto the head", () => {
    const head = H("0");
    const moved = { latestOpinionatedReviews: { nodes: [{ author: { login: "cychien" }, state: "APPROVED", commit: { oid: head } }] } };
    const red = (annotations: unknown[], conclusion = "FAILURE") => ({ head: { nodes: [{ commit: { checkSuites: { nodes: [suite()] }, statusCheckRollup: { contexts: { nodes: [
      run("test", "COMPLETED", "SUCCESS"), { ...policy(conclusion), annotations: { nodes: annotations } }] } } } }] } });
    const asked = (over: Record<string, unknown>) => landingsOf(repo([pr(70, { ...moved, ...over })]), BOT, new Map()).landings[0].landing.layers[0].asked;
    expect(asked(red([{ title: REVIEW_WANTED, message: head }]))).toEqual([]);
    expect(asked(red([{ title: REVIEW_WANTED, message: H("9") }]))).toEqual(["cychien"]);
    expect(asked(red([]))).toEqual(["cychien"]);
    expect(asked(red([{ title: REVIEW_WANTED, message: head }], "SUCCESS"))).toEqual(["cychien"]);
  });

  it("reads a held layer whose verdict started before its base's gate changed as regate", () => {
    const head = H("0");
    const verdict = (startedAt: string) => ({ head: { nodes: [{ commit: { checkSuites: { nodes: [suite()] }, statusCheckRollup: { contexts: { nodes: [
      run("test", "COMPLETED", "SUCCESS"), { ...policy("FAILURE"), startedAt }] } } } }] } });
    const block = (startedAt: string, gates: Map<string, number>) =>
      landingsOf(repo([pr(70, { headRefOid: head, ...verdict(startedAt) })]), BOT, new Map(), new Map(), gates).landings[0].landing.layers[0].block;
    const changed = new Map([["main", Date.parse("2026-12-14T08:21:59Z")]]);
    expect(block("2026-12-14T07:49:19Z", changed)).toBe("regate");
    expect(block("2026-12-14T08:22:30Z", changed)).toBe("held");
    expect(block("2026-12-14T07:49:19Z", new Map())).toBe("held");
  });

  it("counts an approval given after the verdict that waits for one started, which that run never saw", () => {
    const head = H("0");
    const approval = (submittedAt: string) => ({ latestOpinionatedReviews: { nodes: [{ author: { login: "cychien" }, state: "APPROVED", submittedAt, commit: { oid: head } }] } });
    const waiting = { head: { nodes: [{ commit: { checkSuites: { nodes: [suite()] }, statusCheckRollup: { contexts: { nodes: [
      run("test", "COMPLETED", "SUCCESS"), { ...policy("FAILURE"), startedAt: "2026-12-14T07:43:00Z", annotations: { nodes: [{ title: REVIEW_WANTED, message: head }] } }] } } } }] } };
    const asked = (submittedAt: string) => landingsOf(repo([pr(70, { ...approval(submittedAt), ...waiting })]), BOT, new Map()).landings[0].landing.layers[0].asked;
    expect(asked("2026-12-14T07:48:21Z")).toEqual(["cychien"]);
    expect(asked("2026-12-14T07:42:00Z")).toEqual([]);
  });

  it("reads a pull request whose verdict waits for the owner's review as a review, with the preview link once it booted", () => {
    const waiting = (...extra: unknown[]) => pr(73, {
      title: "Make the hero blue",
      headRefOid: H("3"),
      head: { nodes: [{ commit: { checkSuites: { nodes: [suite()] }, statusCheckRollup: { contexts: { nodes: [
        run("test", "COMPLETED", "SUCCESS"), { ...policy("FAILURE"), annotations: { nodes: [{ title: REVIEW_WANTED, message: H("3") }] } }, ...extra] } } } }] },
    });
    expect(reviewOf(waiting())).toEqual({ number: 73, title: "Make the hero blue", preview: null });
    const boot = (conclusion: string, detailsUrl: string) => ({ ...run("preview/boot", "COMPLETED", conclusion), detailsUrl });
    expect(reviewOf(waiting(boot("SUCCESS", "https://pr-73.preview.example/")))).toMatchObject({ preview: "https://pr-73.preview.example/" });
    expect(reviewOf(waiting(boot("FAILURE", "https://pr-73.preview.example/")))).toMatchObject({ preview: null });
    expect(reviewOf(waiting(boot("SUCCESS", "javascript:alert(1)")))).toMatchObject({ preview: null });
    expect(reviewOf(pr(74))).toBeNull();
    expect(landingsOf(repo([waiting(), pr(74)]), BOT, new Map()).landings.map((r) => r.reviews.map((v) => v.number))).toEqual([[73], []]);
  });

  it("is not gated without a gated config on the default branch", () => {
    expect(landingsOf(repo([pr(72)], null), BOT, new Map()).gated).toBe(false);
  });
});

describe("the relay's GitHub calls", () => {
  type Call = { method: string; path: string; body: any };
  function fake(answer: (call: Call) => { status?: number; body: unknown }) {
    const calls: Call[] = [];
    const minted: string[] = [];
    const env = {
      GATEWAY: {
        async installationToken(repo: string, access: "read" | "write") {
          minted.push(access);
          return { token: `ghs_${access}_${minted.length}`, expires_at: "2099-01-01T00:00:00Z", bot: BOT, repo, access, permissions: {} };
        },
        async machineToken() {
          return null;
        },
      },
    } as unknown as import("../src/env").Env;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const call = { method: init?.method ?? "GET", path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      const { status = 200, body } = answer(call);
      return new Response(JSON.stringify(body), { status });
    });
    return { github: new GitHub(env, { owner: "cychien", name: "land-sandbox" }, async () => {}), calls, minted, restore: () => fetchSpy.mockRestore() };
  }

  it("reads every page of open pull requests, and any GraphQL error is a retry, never 'not gated'", async () => {
    const page = (prs: unknown[], next: string | null) => ({ data: { repository: { ...repo(prs), pullRequests: { nodes: prs, pageInfo: { hasNextPage: !!next, endCursor: next } } } } });
    const f = fake((call) => {
      if (call.body?.query?.includes("behindBy")) return { body: { data: { repository: {} } } };
      return { body: call.body.variables.after ? page([pr(81)], null) : page([pr(80)], "c1") };
    });
    try {
      const state = await f.github.read();
      expect(state.landings.map((r) => r.landing.layers[0].number)).toEqual([80, 81]);
    } finally {
      f.restore();
    }
    const behindBroken = fake((call) => call.body?.query?.includes("behindBy")
      ? { body: { data: { repository: null }, errors: [{ message: "timeout" }] } }
      : { body: page([pr(82)], null) });
    try {
      await expect(behindBroken.github.read()).rejects.toBeInstanceOf(Unavailable);
    } finally {
      behindBroken.restore();
    }
    const broken = fake(() => ({ body: { data: { repository: { ...repo([]), config: null, pullRequests: { nodes: [], pageInfo: { hasNextPage: false } } } }, errors: [{ message: "Something went wrong" }] } }));
    try {
      await expect(broken.github.read()).rejects.toBeInstanceOf(Unavailable);
    } finally {
      broken.restore();
    }
  });

  it("asks the gateway for a write token for every write, so a ruleset turned off stops the next one", async () => {
    const f = fake(() => ({ status: 202, body: {} }));
    try {
      await f.github.apply({ action: "update-branch", number: 5, head: H("a") });
      await f.github.apply({ action: "update-branch", number: 6, head: H("b") });
      expect(f.minted).toEqual(["write", "write"]);
    } finally {
      f.restore();
    }
  });

  it("tries merge-async again while GitHub says the stack is locked", async () => {
    let tries = 0;
    const f = fake((call) => {
      if (call.method === "PUT") {
        tries += 1;
        return tries < 3 ? { status: 409, body: { message: "Another stack operation is in progress" } } : { status: 202, body: { status: "pending", details: { uuid: "u-1" } } };
      }
      return { body: { status: "merged", details: { message: "Pull request was merged." } } };
    });
    try {
      expect(await f.github.apply({ action: "merge-frontier", layer: { number: 9, head: H("c") }, disarm: null })).toEqual({ result: "done", moved: true, note: "merged up to #9" });
      expect(tries).toBe(3);
      expect(f.minted).toEqual(["write"]);
    } finally {
      f.restore();
    }
  });
});
