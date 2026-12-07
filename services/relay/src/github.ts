// The relay's hands on one repository, as the land App bot: one read that shows every open land pull request, and the
// writes `drive` can ask for. Nothing else: the relay never approves, labels, edits a description, pushes a commit, or
// merges by any method but squash, and it touches only pull requests the bot opened, because `read` returns no other.
//
// Tokens come from the gateway by service binding, per call: the gateway caches them and checks the gate on every
// write, so a repository whose ruleset was turned off gets no write from here either.
//
// GraphQL nodes and REST bodies stop in this file. `read` returns the `Landing`s `drive` takes.
import type { Action, Block, Landing, Layer, LayerHead } from "./drive";
import { type Env, type RepoName, slug } from "./env";
import { previewLive } from "./preview";

export const API = "https://api.github.com";
export const CHECK_NAME = "land/policy";
/** policy.py's REVIEW_WANTED: the annotation a verdict that waits for a review leaves, with the head as its message. */
export const REVIEW_WANTED = "land/policy waits for a review";
export const STACK_LOCK = "another stack operation is in progress";
/** The prototype's lock cleared in 3 s. */
export const STACK_LOCK_TRIES = 5;
export const STACK_LOCK_WAIT_MS = 3000;
const HEAD_WAIT_TRIES = 10;
const HEAD_WAIT_MS = 1000;
const MERGE_POLL_TRIES = 15;
const MERGE_POLL_MS = 2000;
const ACTIONS_APP = "github-actions";
const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const PENDING_STATES = new Set(["PENDING", "EXPECTED"]);
const NOT_READY = /^##\s+Not ready to merge\s*$/im;
const PARKED = "land:parked";
const DO_NOT_MERGE = "do not merge";

/** The gateway refused or did not answer, or GitHub failed in a way a later try may fix. The alarm tries again. */
export class Unavailable extends Error {}

/** One landing as read, with what `drive` does not need but the hub does. */
export interface Read {
  landing: Landing;
  /** The ref the landing merges into. */
  base: string;
  /** Every head of the landing, for matching a `commit` touch. */
  heads: readonly string[];
  /** Every branch of the landing, heads and bases, for matching a `base` touch. */
  branches: readonly string[];
}

export interface RepoState {
  /** False when the default branch holds no `.github/land.json` with mode gated: the relay then does nothing here. */
  gated: boolean;
  /** Whether that config names a `preview_cleanup`: only then does a closed pull request's live preview need a runner. */
  previewCleanup: boolean;
  defaultBranch: string;
  /** Every open pull request the bot opened, grouped into landings. */
  landings: readonly Read[];
}

export type Applied =
  /** GitHub took it. `moved` says heads changed, so the rest of this landing waits for the next read. */
  | { result: "done"; moved: boolean; note: string }
  /** GitHub's rebase of this layer answered RebaseConflictError: it needs a checkout, so the inbox gets "restack". */
  | { result: "restack"; number: number }
  /** Nothing to do now and nothing wrong: the stack lock outlasted its retries, an arm answered "not needed" before
   * the checks reported, or a merge-async was refused because a head moved. The next event or the sweep decides again. */
  | { result: "later"; note: string };

type Json = Record<string, any>;

const nodes = (connection: Json | null | undefined): Json[] => ((connection?.nodes ?? []) as (Json | null)[]).filter((n): n is Json => !!n);

export const QUERY = `
query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    owner { login }
    defaultBranchRef { name }
    config: object(expression: "HEAD:.github/land.json") { ... on Blob { text } }
    pullRequests(states: OPEN, first: 20, after: $after) { pageInfo { hasNextPage endCursor } nodes {
      id number body headRefOid headRefName baseRefName isCrossRepository
      author { login __typename }
      mergeable
      autoMergeRequest { enabledAt }
      labels(first: 50) { nodes { name } }
      stack { number baseRefName entries(first: 50) { nodes { pullRequest { state author { login __typename } } } } }
      stackEntry { position }
      head: commits(last: 1) { nodes { commit { oid
        checkSuites(first: 50) { nodes { status app { slug } workflowRun { event } } }
        statusCheckRollup { contexts(first: 100) { nodes {
          __typename
          ... on CheckRun { name status conclusion startedAt checkSuite { app { slug } workflowRun { event } }
            annotations(first: 5) { nodes { title message } } }
          ... on StatusContext { context state }
        } } }
      } } }
      reviewThreads(first: 100) { nodes { isResolved comments(last: 1) { nodes { author { login } } } } }
      latestOpinionatedReviews(first: 50) { nodes { author { login } state commit { oid } } }
      reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } } } }
    } }
  }
}`;

export interface Config {
  gated: boolean;
  previewCleanup: boolean;
  checks: readonly string[];
  reviewers: readonly string[];
}

/** The default branch's `.github/land.json`, as far as the relay reads it. Anything but a version 1 gated config is not
 * gated: the relay leaves such a repository alone. */
export function config(text: string | null | undefined): Config {
  try {
    const data = JSON.parse(text ?? "") as Json;
    const strings = (v: unknown) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : []);
    return { gated: data.version === 1 && data.mode === "gated", previewCleanup: typeof data.preview_cleanup === "string" && data.preview_cleanup.trim() !== "",
      checks: strings(data.checks), reviewers: strings(data.reviewers) };
  } catch {
    return { gated: false, previewCleanup: false, checks: [], reviewers: [] };
  }
}

type CheckState = "passed" | "pending" | "failed";

function stateOf(node: Json): CheckState {
  if (node.__typename === "StatusContext") return node.state === "SUCCESS" ? "passed" : PENDING_STATES.has(node.state) ? "pending" : "failed";
  if (node.status !== "COMPLETED") return "pending";
  return PASSED.has(node.conclusion) ? "passed" : "failed";
}

/** Each required check's state on the head commit, as land_lib's `github.parse_checks` reads it: land/policy only from
 * an Actions run on pull_request_target; a name reported more than once is failed when any report failed, else pending
 * when any runs; a name nobody reported is pending until every Actions run on the head finished and land/policy
 * reported, then failed. */
export function checks(commit: Json, required: readonly string[]): Map<string, CheckState> {
  const rollup = nodes(commit.statusCheckRollup?.contexts);
  const suites = nodes(commit.checkSuites).filter((s) => s.app?.slug === ACTIONS_APP && s.workflowRun);
  const names = [...new Set([...required, CHECK_NAME])];
  const reports = new Map<string, Json[]>(names.map((n) => [n, []]));
  for (const node of rollup) {
    const name = node.__typename === "CheckRun" ? node.name : node.context;
    if (!reports.has(name)) continue;
    if (name === CHECK_NAME && (node.checkSuite?.app?.slug !== ACTIONS_APP || node.checkSuite?.workflowRun?.event !== "pull_request_target")) continue;
    reports.get(name)!.push(node);
  }
  const policy = reports.get(CHECK_NAME)!;
  const policyDone = policy.length > 0 && policy.every((n) => stateOf(n) !== "pending");
  const runsDone = suites.length > 0 && suites.every((s) => s.status === "COMPLETED");
  const out = new Map<string, CheckState>();
  for (const name of names) {
    const found = reports.get(name)!;
    if (!found.length) {
      out.set(name, name !== CHECK_NAME && policyDone && runsDone ? "failed" : "pending");
      continue;
    }
    const states = found.map(stateOf);
    out.set(name, states.includes("failed") ? "failed" : states.includes("pending") ? "pending" : "passed");
  }
  return out;
}

/** Whether a failed land/policy run on `head` says its verdict waits for a review. GitHub moves an approval to the new
 * head when it rebases a stacked layer, so an approval listed on the head is not proof the verdict counts it. */
export function wantsReview(commit: Json, head: string): boolean {
  return nodes(commit.statusCheckRollup?.contexts).some((n) => n.__typename === "CheckRun" && n.name === CHECK_NAME &&
    n.checkSuite?.workflowRun?.event === "pull_request_target" && stateOf(n) === "failed" &&
    nodes(n.annotations).some((a) => a.title === REVIEW_WANTED && String(a.message ?? "").trim() === head));
}

/** When the newest land/policy run on the commit started, in ms; 0 when none did. */
export function verdictStartedAt(commit: Json): number {
  const runs = nodes(commit.statusCheckRollup?.contexts).filter((n) => n.__typename === "CheckRun" && n.name === CHECK_NAME &&
    n.checkSuite?.app?.slug === ACTIONS_APP && n.checkSuite?.workflowRun?.event === "pull_request_target");
  return Math.max(0, ...runs.map((n) => Date.parse(String(n.startedAt ?? "")) || 0));
}

/** One open bot pull request as a Layer. `behind` comes from the second read; `rewrittenAt` is when its base branch was
 * last force-pushed, if the relay saw that. A verdict run that started in the push's second may have read the base
 * before the push, so only one from the next second on counts. */
export function layerOf(pr: Json, required: readonly string[], bot: string, behind: boolean, rewrittenAt?: number): Layer {
  const head = String(pr.headRefOid);
  const commit = nodes(pr.head)[0]?.commit ?? {};
  const states = checks(commit, required);
  const labels = new Set(nodes(pr.labels).map((l) => String(l.name)));
  const threads = nodes(pr.reviewThreads).filter((t) => !t.isResolved).map((t) => nodes(t.comments)[0]?.author?.login ?? null);
  const red = [...states].some(([name, state]) => name !== CHECK_NAME && state === "failed");
  const notReady = NOT_READY.test(String(pr.body ?? "")) || labels.has(DO_NOT_MERGE);
  const held = states.get(CHECK_NAME) === "failed" || threads.some((author) => author === bot) || notReady;
  const stale = rewrittenAt !== undefined && verdictStartedAt(commit) < rewrittenAt + 1000;
  const block: Block | null = labels.has(PARKED)
    ? "parked"
    : pr.mergeable === "CONFLICTING"
      ? "conflict"
      : red
        ? "red"
        : threads.some((author) => author !== bot)
          ? "answer"
          : stale
            ? "stale"
            : held
              ? "held"
              : null;
  const requested = nodes(pr.reviewRequests).map((r) => r.requestedReviewer?.login).filter((l): l is string => !!l);
  const approved = wantsReview(commit, head) ? [] :
    nodes(pr.latestOpinionatedReviews).filter((r) => r.state === "APPROVED" && r.commit?.oid === head).map((r) => String(r.author?.login));
  return {
    number: Number(pr.number),
    head,
    block,
    pending: [...states.values()].includes("pending"),
    behind,
    armed: !!pr.autoMergeRequest,
    asked: [...new Set([...requested, ...approved])],
  };
}

/** How many recently closed pull requests the daily preview sweep reads. */
export const CLOSED_READ = 50;

const CLOSED_FIELDS = "number state body isCrossRepository author { login __typename }";

/** The pull requests among `nodes` the bot opened, closed, whose `## Preview` mark is still live. Pure. */
export function closedWithLivePreview(prs: readonly Json[], bot: string): number[] {
  return prs.filter((pr) => (pr.state === "MERGED" || pr.state === "CLOSED") && isMine(pr, bot) && previewLive(pr.body)).map((pr) => Number(pr.number));
}

/** A pull request the land bot opened in this repository: authored by the App's bot (not a user who took its name). */
function isMine(pr: Json, bot: string): boolean {
  return pr.author?.__typename === "Bot" && (pr.author?.login === bot.replace(/\[bot\]$/, "") || pr.author?.login === bot) && !pr.isCrossRepository;
}

/** The repository's open bot pull requests grouped into landings, stacks bottom to top. A stack with any layer the bot
 * did not open is left out whole: GitHub's stack writes would act on that layer too. Pure. */
export function landingsOf(repo: Json, bot: string, behind: ReadonlyMap<number, boolean>, rewritten: ReadonlyMap<string, number> = new Map()): RepoState {
  const conf = config(repo.config?.text);
  const defaultBranch = String(repo.defaultBranchRef?.name ?? "");
  const reviewers = conf.reviewers.length ? conf.reviewers : [String(repo.owner?.login ?? "")].filter(Boolean);
  const mine = nodes(repo.pullRequests).filter((pr) => isMine(pr, bot));
  const groups = new Map<string, Json[]>();
  for (const pr of mine) {
    const key = pr.stack ? `stack:${pr.stack.number}` : `pr:${pr.number}`;
    groups.set(key, [...(groups.get(key) ?? []), pr]);
  }
  const whole = [...groups.values()].filter((prs) => !prs[0].stack ||
    nodes(prs[0].stack.entries).every((e) => e.pullRequest?.state !== "OPEN" || isMine({ ...e.pullRequest, isCrossRepository: false }, bot)));
  const landings: Read[] = whole.map((prs) => {
    const stacked = !!prs[0].stack;
    const ordered = stacked ? [...prs].sort((a, b) => Number(a.stackEntry?.position ?? 0) - Number(b.stackEntry?.position ?? 0)) : prs;
    const layers = ordered.map((pr) => layerOf(pr, conf.checks, bot, behind.get(Number(pr.number)) ?? false, rewritten.get(String(pr.baseRefName))));
    return {
      landing: { stacked, layers, reviewers },
      base: stacked ? String(prs[0].stack.baseRefName) : String(prs[0].baseRefName),
      heads: layers.map((l) => l.head),
      branches: [...new Set(ordered.flatMap((pr) => [String(pr.headRefName), String(pr.baseRefName)]))],
    };
  });
  return { gated: conf.gated, previewCleanup: conf.previewCleanup, defaultBranch, landings };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class GitHub {
  private tokens = new Map<"read" | "write", { token: string; bot: string }>();
  private ids = new Map<number, string>();

  constructor(
    private readonly env: Env,
    private readonly repo: RepoName,
    private readonly wait: (ms: number) => Promise<unknown> = sleep,
  ) {}

  private async token(access: "read" | "write"): Promise<{ token: string; bot: string }> {
    const cached = access === "read" ? this.tokens.get(access) : undefined;
    if (cached) return cached;
    let minted;
    try {
      minted = await this.env.GATEWAY.installationToken(slug(this.repo), access, "relay");
    } catch (e) {
      throw new Unavailable(`the gateway did not answer for ${slug(this.repo)}: ${String(e)}`);
    }
    if ("error" in minted) throw new Unavailable(`the gateway gave no ${access} token for ${slug(this.repo)}: ${minted.error}`);
    const entry = { token: minted.token, bot: minted.bot };
    if (access === "read") this.tokens.set(access, entry);
    return entry;
  }

  private async request(access: "read" | "write" | { token: string }, method: string, path: string, body?: unknown): Promise<{ status: number; data: Json }> {
    const { token } = typeof access === "object" ? access : await this.token(access);
    let response: Response;
    try {
      response = await fetch(`${API}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "land-relay", "x-github-api-version": "2026-03-10", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      throw new Unavailable(`GitHub did not answer ${method} ${path}: ${String(e)}`);
    }
    const text = await response.text();
    if (response.status >= 500) throw new Unavailable(`GitHub answered ${response.status} to ${method} ${path}`);
    let data: Json = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { message: text };
    }
    return { status: response.status, data };
  }

  private async graphql(access: "read" | "write", query: string, variables: Json): Promise<{ data: Json; errors: string[] }> {
    const { status, data } = await this.request(access, "POST", "/graphql", { query, variables });
    if (status !== 200) throw new Unavailable(`GitHub answered ${status} to GraphQL: ${data.message ?? ""}`);
    return { data: data.data ?? {}, errors: ((data.errors ?? []) as Json[]).map((e) => String(e.message ?? e.type ?? "error")) };
  }

  /** The repository with every open pull request, page by page. Any GraphQL error is Unavailable: a partial answer
   * (a config GitHub could not read) must not read as "not gated". */
  private async readRepository(): Promise<Json> {
    let repo: Json | null = null;
    let after: string | null = null;
    const all: Json[] = [];
    for (let page = 0; page < 100; page++) {
      const { data, errors } = await this.graphql("read", QUERY, { owner: this.repo.owner, name: this.repo.name, after });
      if (errors.length || !data.repository) throw new Unavailable(`GitHub could not read ${slug(this.repo)}: ${errors.join("; ")}`);
      repo = data.repository;
      all.push(...nodes(repo!.pullRequests));
      const info = repo!.pullRequests?.pageInfo;
      if (!info?.hasNextPage) return { ...repo, pullRequests: { nodes: all } };
      after = info.endCursor;
    }
    throw new Unavailable(`${slug(this.repo)} has more open pull requests than the relay reads`);
  }

  /** The closed bot pull requests whose preview is still live: those of `numbers`, and with `recent` the CLOSED_READ most
   * recently updated closed ones too. One GraphQL request; any error is Unavailable. */
  async livePreviews(numbers: readonly number[], recent: boolean): Promise<number[]> {
    if (!numbers.length && !recent) return [];
    const { bot } = await this.token("read");
    const fields = numbers.map((n) => `p${n}: pullRequest(number: ${Math.trunc(n)}) { ${CLOSED_FIELDS} }`);
    if (recent) fields.push(`recent: pullRequests(states: [MERGED, CLOSED], first: ${CLOSED_READ}, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ${CLOSED_FIELDS} } }`);
    const { data, errors } = await this.graphql("read", `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`,
      { owner: this.repo.owner, name: this.repo.name });
    if (errors.length || !data.repository) throw new Unavailable(`GitHub could not read ${slug(this.repo)}'s closed pull requests: ${errors.join("; ")}`);
    const prs = [...numbers.map((n) => data.repository[`p${n}`]).filter((pr): pr is Json => !!pr), ...nodes(data.repository.recent)];
    return [...new Set(closedWithLivePreview(prs, bot))];
  }

  /** Everything the relay knows about the repository: one GraphQL request with a read token, then one aliased request
   * for how far each open bot pull request is behind its direct base (`Ref.compare`). `rewritten` is when each branch was
   * last force-pushed, as the hub recorded it. */
  async read(rewritten: ReadonlyMap<string, number> = new Map()): Promise<RepoState> {
    const { bot } = await this.token("read");
    const repo = await this.readRepository();
    const login = bot.replace(/\[bot\]$/, "");
    const mine = nodes(repo.pullRequests).filter((pr) => isMine(pr, bot));
    this.ids = new Map(mine.map((pr) => [Number(pr.number), String(pr.id)]));
    const behind = new Map<number, boolean>();
    if (mine.length) {
      const fields = mine.map((pr) =>
        `p${pr.number}: ref(qualifiedName: ${JSON.stringify(`refs/heads/${pr.baseRefName}`)}) { compare(headRef: ${JSON.stringify(String(pr.headRefOid))}) { behindBy } }`);
      const answer = await this.graphql("read", `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`, { owner: this.repo.owner, name: this.repo.name });
      if (answer.errors.length || !answer.data.repository) throw new Unavailable(`GitHub could not compare ${slug(this.repo)}'s branches: ${answer.errors.join("; ")}`);
      for (const pr of mine) behind.set(Number(pr.number), Number(answer.data.repository[`p${pr.number}`]?.compare?.behindBy ?? 0) > 0);
    }
    return landingsOf(repo, bot, behind, rewritten);
  }

  private node(number: number): string {
    const id = this.ids.get(number);
    if (!id) throw new Unavailable(`pull request ${number} was not in the last read`);
    return id;
  }

  /** A stack write, tried again while GitHub says the stack is locked. The answer's errors, lowercased. */
  private async stackWrite(query: string, variables: Json): Promise<{ data: Json; errors: string[] }> {
    for (let attempt = 1; ; attempt++) {
      const answer = await this.graphql("write", query, variables);
      const errors = answer.errors.map((e) => e.toLowerCase());
      if (!errors.some((e) => e.includes(STACK_LOCK)) || attempt >= STACK_LOCK_TRIES) return { data: answer.data, errors };
      await this.wait(STACK_LOCK_WAIT_MS);
    }
  }

  private async disarm(number: number): Promise<void> {
    const { errors } = await this.stackWrite("mutation($id: ID!) { disablePullRequestAutoMerge(input: {pullRequestId: $id}) { clientMutationId } }", { id: this.node(number) });
    if (errors.length && !errors.some((e) => e.includes("not enabled"))) throw new Unavailable(`disarming #${number}: ${errors.join("; ")}`);
  }

  private async headOf(number: number): Promise<string | null> {
    const { status, data } = await this.request("read", "GET", `/repos/${slug(this.repo)}/pulls/${number}`);
    return status === 200 ? String(data.head?.sha ?? "") : null;
  }

  private async rebase(layer: LayerHead): Promise<"moved" | "conflict" | "later"> {
    const { data, errors } = await this.stackWrite(
      "mutation($id: ID!, $head: GitObjectID!) { updatePullRequestBranch(input: {pullRequestId: $id, expectedHeadOid: $head, updateMethod: REBASE}) { pullRequest { headRefOid } } }",
      { id: this.node(layer.number), head: layer.head },
    );
    if (errors.some((e) => e.includes("conflict"))) return "conflict";
    if (errors.length) return "later";
    if (data.updatePullRequestBranch?.pullRequest?.headRefOid && data.updatePullRequestBranch.pullRequest.headRefOid !== layer.head) return "moved";
    for (let i = 0; i < HEAD_WAIT_TRIES; i++) {
      const head = await this.headOf(layer.number);
      if (head && head !== layer.head) return "moved";
      await this.wait(HEAD_WAIT_MS);
    }
    return "later";
  }

  /** Carry out one action of `drive`, naming the heads the read showed. Each is safe to repeat.
   *
   *   update-branch   PUT pulls/<n>/update-branch {expected_head_sha}; 422 (the head moved) is done
   *   rebase-stack    for each layer, lowest first: updatePullRequestBranch(REBASE, expectedHeadOid), waiting for the
   *                   new head before the next; RebaseConflictError -> restack for that layer, and the rest wait
   *   request-review  POST pulls/<n>/requested_reviewers
   *   arm-frontier    disablePullRequestAutoMerge on `disarm` when set, then enablePullRequestAutoMerge(SQUASH,
   *                   expectedHeadOid, includeStack: true); "Auto-merge is not needed" -> later
   *   merge-frontier  the disarm, then PUT pulls/<n>/merge-async {sha, merge_method: "squash"}, polled; a refusal -> later
   *   disarm          disablePullRequestAutoMerge
   *
   * A stack write GitHub answers with STACK_LOCK is tried STACK_LOCK_TRIES times, STACK_LOCK_WAIT_MS apart, then later.
   * Throws Unavailable when the gateway gives no write token (not gated, not installed, down). */
  async apply(action: Action): Promise<Applied> {
    const repo = slug(this.repo);
    switch (action.action) {
      case "update-branch": {
        const { status, data } = await this.request("write", "PUT", `/repos/${repo}/pulls/${action.number}/update-branch`, { expected_head_sha: action.head });
        if (status === 202) return { result: "done", moved: true, note: `updated #${action.number} with its base` };
        if (status === 422) return { result: "done", moved: false, note: `#${action.number} moved since the read` };
        return { result: "later", note: `update-branch #${action.number}: ${status} ${data.message ?? ""}` };
      }
      case "rebase-stack": {
        const done: number[] = [];
        for (const layer of action.layers) {
          const outcome = await this.rebase(layer);
          if (outcome === "conflict") return { result: "restack", number: layer.number };
          if (outcome === "later") return done.length ? { result: "done", moved: true, note: `rebased ${done.map((n) => `#${n}`).join(", ")}; #${layer.number} waits` } : { result: "later", note: `#${layer.number} could not be rebased now` };
          done.push(layer.number);
        }
        return { result: "done", moved: true, note: `rebased ${done.map((n) => `#${n}`).join(", ")} on GitHub` };
      }
      case "request-review": {
        const { status, data } = await this.request("write", "POST", `/repos/${repo}/pulls/${action.number}/requested_reviewers`, { reviewers: action.reviewers });
        if (status === 201 || status === 200) return { result: "done", moved: false, note: `asked ${action.reviewers.join(", ")} to review #${action.number}` };
        return { result: "later", note: `request-review #${action.number}: ${status} ${data.message ?? ""}` };
      }
      case "disarm":
        await this.disarm(action.number);
        return { result: "done", moved: false, note: `took the merge request off #${action.number}` };
      case "arm-frontier": {
        if (action.disarm !== null) await this.disarm(action.disarm);
        const { errors } = await this.stackWrite(
          "mutation($id: ID!, $head: GitObjectID!) { enablePullRequestAutoMerge(input: {pullRequestId: $id, mergeMethod: SQUASH, expectedHeadOid: $head, includeStack: true}) { clientMutationId } }",
          { id: this.node(action.layer.number), head: action.layer.head },
        );
        if (!errors.length) return { result: "done", moved: false, note: `armed the stack at #${action.layer.number}` };
        return { result: "later", note: `arm #${action.layer.number}: ${errors.join("; ")}` };
      }
      case "merge-frontier": {
        if (action.disarm !== null) await this.disarm(action.disarm);
        const write = await this.token("write");
        let { status, data } = await this.request(write, "PUT", `/repos/${repo}/pulls/${action.layer.number}/merge-async`, { sha: action.layer.head, merge_method: "squash" });
        for (let attempt = 1; status !== 202 && String(data.message ?? "").toLowerCase().includes(STACK_LOCK) && attempt < STACK_LOCK_TRIES; attempt++) {
          await this.wait(STACK_LOCK_WAIT_MS);
          ({ status, data } = await this.request(write, "PUT", `/repos/${repo}/pulls/${action.layer.number}/merge-async`, { sha: action.layer.head, merge_method: "squash" }));
        }
        if (status !== 202) return { result: "later", note: `merge-async #${action.layer.number}: ${status} ${data.message ?? ""}` };
        const id = data.details?.uuid;
        for (let i = 0; id && i < MERGE_POLL_TRIES; i++) {
          await this.wait(MERGE_POLL_MS);
          const poll = await this.request(write, "GET", `/repos/${repo}/pulls/${action.layer.number}/merge-async/${id}`);
          if (poll.data.status === "merged") return { result: "done", moved: true, note: `merged up to #${action.layer.number}` };
          if (poll.data.status === "failed") return { result: "later", note: `merge-async #${action.layer.number}: ${poll.data.details?.message ?? "failed"}` };
        }
        return { result: "done", moved: true, note: `asked GitHub to merge up to #${action.layer.number}` };
      }
    }
  }
}
