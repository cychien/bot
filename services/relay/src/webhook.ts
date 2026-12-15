// GitHub's deliveries, checked and reduced to "what to look at again". The payload decides nothing: RepoHub reads every
// pull request it names from GitHub before it acts, so a forged or stale field could at most cause a read.
import type { RepoName } from "./env";

/** What happened on a pull request that an agent may have to answer. The inbox item carries it for the runner's log;
 * `land.py next` decides what, if anything, it means. */
export type Reason = "ci" | "conflict" | "review" | "comment" | "restack" | "sweep" | "merged";

/** What a delivery says to read again. */
export type Touch =
  /** A branch moved: every landing whose base it is may be behind. `rewrittenAt` (ms, GitHub's push time to the second)
   * when the push rewrote it: the pull requests on it changed under heads that did not move. `gateAt`, the same time,
   * when the push changed the default branch's land-policy.yml: verdicts from before it ran the old gate. */
  | { kind: "base"; branch: string; rewrittenAt?: number; gateAt?: number }
  /** Something happened on this pull request. */
  | { kind: "pull"; number: number; reason: Reason | null }
  /** A check finished on this commit: the open pull requests whose head it is. */
  | { kind: "commit"; sha: string; reason: Reason | null };

export interface Delivery {
  /** `X-GitHub-Delivery`, GitHub's id for the delivery: seen once, handled once. */
  id: string;
  repo: RepoName;
  touch: Touch;
}

/** Whether `signature` (the `X-Hub-Signature-256` header, `sha256=<hex>`) is the HMAC-SHA256 of the raw body under
 * `secret`. The comparison takes the same time whatever the header holds (`crypto.subtle.verify` over the decoded
 * bytes), and a header that is missing or not that shape is false. */
export async function verify(secret: string, body: ArrayBuffer, signature: string | null): Promise<boolean> {
  const match = /^sha256=([0-9a-f]{64})$/.exec(signature ?? "");
  if (!match || !secret) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const given = Uint8Array.from(match[1].match(/../g)!.map((pair) => parseInt(pair, 16)));
  return crypto.subtle.verify("HMAC", key, given, body);
}

type Json = Record<string, any>;

const isBot = (user: Json | undefined): boolean => user?.type === "Bot" || String(user?.login ?? "").endsWith("[bot]");
const FAILED = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);

export const GATE_PATH = ".github/workflows/land-policy.yml";

function changesGate(commits: unknown): boolean {
  return Array.isArray(commits) && commits.some((c) =>
    ["added", "modified", "removed"].some((k) => Array.isArray(c?.[k]) && c[k].includes(GATE_PATH)));
}

function repoOf(payload: Json): RepoName | null {
  const full = payload.repository?.full_name;
  if (typeof full !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(full)) return null;
  const [owner, name] = full.split("/");
  return { owner, name };
}

/** The Delivery of a verified body, or null for an event the relay has no use for (a delivery with no repository, a
 * push to a tag, an event of a pull request from a fork).
 *
 *   push                         ref refs/heads/<b>                       -> base <b>; forced, not a deletion -> with
 *                                                                            rewrittenAt = repository.pushed_at; on the
 *                                                                            default branch, changing GATE_PATH -> with
 *                                                                            gateAt = repository.pushed_at
 *   pull_request                 any action                         -> pull <n>
 *   pull_request_review          submitted, changes_requested or a body   -> pull <n>, "review"
 *                                submitted approved, dismissed            -> pull <n>
 *   pull_request_review_comment  created, sender is not a bot             -> pull <n>, "review"
 *   pull_request_review_thread   unresolved                               -> pull <n>, "review"; resolved -> pull <n>
 *   issue_comment                created on a pull request, not a bot     -> pull <n>, "comment"
 *   check_run, check_suite,      completed, with a failing conclusion     -> commit <head sha>, "ci"
 *   workflow_run                 completed otherwise                      -> commit <head sha>
 *
 * "sender is not a bot" keeps the relay's own journal comments from queueing work; whether a comment is the land bot's
 * or needs an answer is still `next`'s to say. */
export function parse(event: string, id: string, body: string): Delivery | null {
  let payload: Json;
  try {
    payload = JSON.parse(body);
  } catch {
    return null;
  }
  const repo = repoOf(payload);
  if (!repo || !id) return null;
  const pull = (pr: Json | undefined, reason: Reason | null): Delivery | null => {
    if (!pr || typeof pr.number !== "number") return null;
    if (pr.head?.repo && pr.head.repo.full_name !== payload.repository.full_name) return null;
    return { id, repo, touch: { kind: "pull", number: pr.number, reason } };
  };
  switch (event) {
    case "push": {
      const ref = String(payload.ref ?? "");
      if (!ref.startsWith("refs/heads/")) return null;
      const branch = ref.slice("refs/heads/".length);
      const pushedAt = Number(payload.repository?.pushed_at);
      const at = Number.isFinite(pushedAt) && pushedAt > 0 ? pushedAt * 1000 : null;
      const gate = at !== null && !payload.deleted && branch === payload.repository?.default_branch && changesGate(payload.commits);
      return {
        id, repo, touch: {
          kind: "base", branch,
          ...(payload.forced && !payload.deleted && at !== null ? { rewrittenAt: at } : {}),
          ...(gate ? { gateAt: at } : {}),
        },
      };
    }
    case "pull_request":
      return pull(payload.pull_request, null);
    case "pull_request_review": {
      const review = payload.review ?? {};
      const asks = payload.action === "submitted" && (review.state === "changes_requested" || (typeof review.body === "string" && review.body.trim() !== ""));
      return pull(payload.pull_request, asks && !isBot(review.user) ? "review" : null);
    }
    case "pull_request_review_comment":
      return pull(payload.pull_request, payload.action === "created" && !isBot(payload.comment?.user ?? payload.sender) ? "review" : null);
    case "pull_request_review_thread":
      return pull(payload.pull_request, payload.action === "unresolved" ? "review" : null);
    case "issue_comment": {
      const issue = payload.issue ?? {};
      if (!issue.pull_request || typeof issue.number !== "number") return null;
      const reason: Reason | null = payload.action === "created" && !isBot(payload.comment?.user ?? payload.sender) ? "comment" : null;
      return { id, repo, touch: { kind: "pull", number: issue.number, reason } };
    }
    case "check_run":
    case "check_suite":
    case "workflow_run": {
      const item = payload[event] ?? {};
      if (payload.action !== "completed" || typeof item.head_sha !== "string") return null;
      return { id, repo, touch: { kind: "commit", sha: item.head_sha, reason: FAILED.has(String(item.conclusion)) ? "ci" : null } };
    }
    default:
      return null;
  }
}
