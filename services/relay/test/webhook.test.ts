import { describe, expect, it } from "vitest";
import { parse, verify } from "../src/webhook";

async function sign(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return `sha256=${Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
const REPO = { full_name: "cychien/land-sandbox" };

describe("a delivery's signature", () => {
  it("is the HMAC-SHA256 of the exact bytes under the secret, and nothing else passes", async () => {
    const body = '{"zen":"Keep it logically awesome."}';
    const good = await sign("s3cret", body);
    expect(await verify("s3cret", bytes(body), good)).toBe(true);
    expect(await verify("s3cret", bytes(`${body} `), good)).toBe(false);
    expect(await verify("other", bytes(body), good)).toBe(false);
    expect(await verify("s3cret", bytes(body), good.replace("sha256=", "sha1="))).toBe(false);
    expect(await verify("s3cret", bytes(body), good.toUpperCase())).toBe(false);
    expect(await verify("s3cret", bytes(body), null)).toBe(false);
    expect(await verify("", bytes(body), good)).toBe(false);
  });
});

describe("what a delivery says to read again", () => {
  const cases: [string, unknown, unknown][] = [
    ["push", { ref: "refs/heads/main", repository: REPO }, { kind: "base", branch: "main" }],
    ["push", { ref: "refs/tags/v1", repository: REPO }, null],
    ["push", { ref: "refs/heads/land/86", forced: true, repository: { ...REPO, pushed_at: 1764900000 } }, { kind: "base", branch: "land/86", rewrittenAt: 1764900000000 }],
    ["push", { ref: "refs/heads/land/86", forced: true, deleted: true, repository: { ...REPO, pushed_at: 1764900000 } }, { kind: "base", branch: "land/86" }],
    ["push", { ref: "refs/heads/land/86", forced: false, repository: { ...REPO, pushed_at: 1764900000 } }, { kind: "base", branch: "land/86" }],
    ["push", { ref: "refs/heads/main", commits: [{ added: [], modified: [".github/workflows/land-policy.yml"], removed: [] }],
      repository: { ...REPO, default_branch: "main", pushed_at: 1764900000 } }, { kind: "base", branch: "main", gateAt: 1764900000000 }],
    ["push", { ref: "refs/heads/main", commits: [{ added: [], modified: ["README.md", ".github/workflows/land-refresh.yml"], removed: [] }],
      repository: { ...REPO, default_branch: "main", pushed_at: 1764900000 } }, { kind: "base", branch: "main" }],
    ["push", { ref: "refs/heads/land/86", commits: [{ added: [], modified: [".github/workflows/land-policy.yml"], removed: [] }],
      repository: { ...REPO, default_branch: "main", pushed_at: 1764900000 } }, { kind: "base", branch: "land/86" }],
    ["pull_request", { action: "synchronize", pull_request: { number: 7, head: { repo: REPO } }, repository: REPO }, { kind: "pull", number: 7, reason: null }],
    ["pull_request", { action: "closed", pull_request: { number: 7, head: { repo: REPO } }, repository: REPO }, { kind: "pull", number: 7, reason: null }],
    ["pull_request", { action: "edited", pull_request: { number: 7, state: "closed", head: { repo: REPO } }, repository: REPO }, { kind: "pull", number: 7, reason: null }],
    ["pull_request", { action: "edited", pull_request: { number: 7, state: "open", head: { repo: REPO } }, repository: REPO }, { kind: "pull", number: 7, reason: null }],
    ["pull_request", { action: "opened", pull_request: { number: 7, head: { repo: { full_name: "fork/land-sandbox" } } }, repository: REPO }, null],
    ["pull_request_review", { action: "submitted", review: { state: "approved", body: "", user: { login: "cychien" } }, pull_request: { number: 7 }, repository: REPO }, { kind: "pull", number: 7, reason: null }],
    ["pull_request_review", { action: "submitted", review: { state: "changes_requested", body: "", user: { login: "cychien" } }, pull_request: { number: 7 }, repository: REPO }, { kind: "pull", number: 7, reason: "review" }],
    ["pull_request_review", { action: "submitted", review: { state: "commented", body: "rename this", user: { login: "cychien" } }, pull_request: { number: 7 }, repository: REPO }, { kind: "pull", number: 7, reason: "review" }],
    ["pull_request_review_comment", { action: "created", comment: { user: { login: "cychien", type: "User" } }, pull_request: { number: 7 }, repository: REPO }, { kind: "pull", number: 7, reason: "review" }],
    ["pull_request_review_comment", { action: "created", comment: { user: { login: "cychien-land[bot]", type: "Bot" } }, pull_request: { number: 7 }, repository: REPO }, { kind: "pull", number: 7, reason: null }],
    ["pull_request_review_thread", { action: "unresolved", pull_request: { number: 7 }, repository: REPO }, { kind: "pull", number: 7, reason: "review" }],
    ["issue_comment", { action: "created", issue: { number: 7, pull_request: {} }, comment: { user: { login: "cychien", type: "User" } }, repository: REPO }, { kind: "pull", number: 7, reason: "comment" }],
    ["issue_comment", { action: "created", issue: { number: 8 }, comment: { user: { login: "cychien" } }, repository: REPO }, null],
    ["check_run", { action: "completed", check_run: { head_sha: "a".repeat(40), conclusion: "failure" }, repository: REPO }, { kind: "commit", sha: "a".repeat(40), reason: "ci" }],
    ["check_suite", { action: "completed", check_suite: { head_sha: "a".repeat(40), conclusion: "success" }, repository: REPO }, { kind: "commit", sha: "a".repeat(40), reason: null }],
    ["check_run", { action: "created", check_run: { head_sha: "a".repeat(40) }, repository: REPO }, null],
    ["ping", { zen: "x", repository: REPO }, null],
    ["push", { ref: "refs/heads/main" }, null],
  ];
  it.each(cases)("%s %j", (event, payload, touch) => {
    const delivery = parse(event, "d-1", JSON.stringify(payload));
    expect(delivery === null ? null : delivery.touch).toEqual(touch);
    if (delivery) expect(delivery.repo).toEqual({ owner: "cychien", name: "land-sandbox" });
  });

  it("drops a body that is not JSON, and a delivery with no id", () => {
    expect(parse("push", "d-1", "{not json")).toBeNull();
    expect(parse("push", "", JSON.stringify({ ref: "refs/heads/main", repository: REPO }))).toBeNull();
  });
});
