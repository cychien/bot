import { describe, expect, it } from "vitest";
import { checks, config, landingsOf } from "../src/github";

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
    expect(config(JSON.stringify({ version: 1, mode: "gated", checks: ["test"], reviewers: ["cychien"] }))).toEqual({ gated: true, checks: ["test"], reviewers: ["cychien"] });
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
  it("groups a stack bottom to top, reads each layer's block, and leaves other authors and forks out", () => {
    const state = landingsOf(
      repo([
        pr(88, { stack: { number: 89, baseRefName: "main" }, stackEntry: { position: 3 }, baseRefName: "land/87", autoMergeRequest: { enabledAt: "x" } }),
        pr(86, { stack: { number: 89, baseRefName: "main" }, stackEntry: { position: 1 } }),
        pr(87, { stack: { number: 89, baseRefName: "main" }, stackEntry: { position: 2 }, baseRefName: "land/86",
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

  it("is not gated without a gated config on the default branch", () => {
    expect(landingsOf(repo([pr(72)], null), BOT, new Map()).gated).toBe(false);
  });
});
