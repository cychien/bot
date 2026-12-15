// api.github.com as far as the library uses it: the App's installation and tokens, and git data (refs, commits, trees,
// blobs) kept in memory. The gateway's tests answer fetches with it, and a local run serves it over HTTP.
export interface HubAnswer {
  status: number;
  body: unknown;
}

type Entry = { mode: string; sha: string };
type Commit = { tree: Map<string, Entry>; parents: string[]; message: string };

export class FakeHub {
  readonly blobs = new Map<string, string>();
  readonly commits = new Map<string, Commit>();
  readonly trees = new Map<string, Map<string, Entry>>();
  readonly refs = new Map<string, string>();
  readonly writes: { method: string; path: string; bearer: string }[] = [];
  minted: Record<string, string>[] = [];
  readonly repo: string;
  readonly branch: string;
  private next = 0;

  constructor(repo: string, files: Record<string, string>, branch = "main") {
    this.repo = repo;
    this.branch = branch;
    const tree = new Map<string, Entry>();
    for (const [path, text] of Object.entries(files)) tree.set(path, { mode: path.endsWith(".sh") ? "100755" : "100644", sha: this.blob(text) });
    this.refs.set(branch, this.commit(tree, [], "seed"));
  }

  private sha(): string {
    this.next += 1;
    return this.next.toString(16).padStart(40, "0");
  }

  private blob(text: string): string {
    const sha = this.sha();
    this.blobs.set(sha, text);
    return sha;
  }

  private commit(tree: Map<string, Entry>, parents: string[], message: string): string {
    const sha = this.sha();
    const treeSha = this.sha();
    this.trees.set(treeSha, tree);
    this.commits.set(sha, { tree, parents, message });
    return sha;
  }

  /** Commits `files` (null deletes) on the branch, as another machine's push would. */
  push(files: Record<string, string | null>, message = "elsewhere"): string {
    const tree = new Map(this.commits.get(this.head())!.tree);
    for (const [path, text] of Object.entries(files)) {
      if (text === null) tree.delete(path);
      else tree.set(path, { mode: tree.get(path)?.mode ?? "100644", sha: this.blob(text) });
    }
    const sha = this.commit(tree, [this.head()], message);
    this.refs.set(this.branch, sha);
    return sha;
  }

  head(): string {
    return this.refs.get(this.branch)!;
  }

  /** The text of every file at the branch's head. */
  files(): Record<string, string> {
    return Object.fromEntries([...this.commits.get(this.head())!.tree].map(([p, e]) => [p, this.blobs.get(e.sha)!]));
  }

  mode(path: string): string | undefined {
    return this.commits.get(this.head())!.tree.get(path)?.mode;
  }

  private ancestors(sha: string): Set<string> {
    const seen = new Set<string>();
    const todo = [sha];
    while (todo.length) {
      const at = todo.pop()!;
      if (seen.has(at)) continue;
      seen.add(at);
      todo.push(...(this.commits.get(at)?.parents ?? []));
    }
    return seen;
  }

  answer(method: string, path: string, body: unknown, bearer: string): HubAnswer {
    const repo = `/repos/${this.repo}`;
    const git = `${repo}/git`;
    let m: RegExpExecArray | null;
    if (method !== "GET" && path.startsWith(git)) this.writes.push({ method, path, bearer });
    if (path === "/app") return { status: 200, body: { slug: "cychien-land" } };
    if (path === `${repo}/installation`) return { status: 200, body: { id: 7, app_slug: "cychien-land" } };
    if (path === "/app/installations/7/access_tokens" && method === "POST") {
      const asked = (body as { permissions: Record<string, string> }).permissions;
      this.minted.push(asked);
      const kind = asked.contents === "write" ? "write" : "read";
      return {
        status: 201,
        body: { token: `ghs_${kind}_${this.minted.length}`, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: asked, repositories: [{ id: 42 }] },
      };
    }
    if ((m = new RegExp(`^${git}/ref/heads/(.+)$`).exec(path))) {
      const sha = this.refs.get(decodeURIComponent(m[1]));
      return sha ? { status: 200, body: { object: { sha } } } : { status: 404, body: { message: "Not Found" } };
    }
    if ((m = new RegExp(`^${git}/trees/([0-9a-f]{40})\\?recursive=1$`).exec(path))) {
      const tree = this.commits.get(m[1])?.tree ?? this.trees.get(m[1]);
      if (!tree) return { status: 404, body: { message: "Not Found" } };
      const entries = [...tree].map(([p, e]) => ({ path: p, mode: e.mode, type: "blob", sha: e.sha, size: this.blobs.get(e.sha)!.length }));
      return { status: 200, body: { tree: entries, truncated: false } };
    }
    if ((m = new RegExp(`^${git}/commits/([0-9a-f]{40})$`).exec(path))) {
      const commit = this.commits.get(m[1]);
      if (!commit) return { status: 404, body: { message: "Not Found" } };
      const treeSha = [...this.trees].find(([, t]) => t === commit.tree)![0];
      return { status: 200, body: { sha: m[1], tree: { sha: treeSha }, message: commit.message } };
    }
    if ((m = new RegExp(`^${git}/blobs/([0-9a-f]{40})$`).exec(path))) {
      const text = this.blobs.get(m[1]);
      if (text === undefined) return { status: 404, body: { message: "Not Found" } };
      const bytes = new TextEncoder().encode(text);
      return { status: 200, body: { content: btoa(String.fromCharCode(...bytes)), encoding: "base64" } };
    }
    if (path === `${git}/trees` && method === "POST") {
      const asked = body as { base_tree: string; tree: { path: string; mode: string; content?: string; sha?: string | null }[] };
      const base = this.trees.get(asked.base_tree);
      if (!base) return { status: 422, body: { message: "base_tree is not a tree" } };
      const tree = new Map(base);
      for (const e of asked.tree) {
        if (e.sha === null) {
          if (!tree.delete(e.path)) return { status: 422, body: { message: `${e.path} is not in the tree` } };
        } else tree.set(e.path, { mode: e.mode, sha: this.blob(e.content ?? "") });
      }
      const sha = this.sha();
      this.trees.set(sha, tree);
      return { status: 201, body: { sha } };
    }
    if (path === `${git}/commits` && method === "POST") {
      const asked = body as { message: string; tree: string; parents: string[] };
      const tree = this.trees.get(asked.tree);
      if (!tree) return { status: 422, body: { message: "tree is not a tree" } };
      const sha = this.sha();
      this.commits.set(sha, { tree, parents: asked.parents, message: asked.message });
      return { status: 201, body: { sha } };
    }
    if ((m = new RegExp(`^${git}/refs/heads/(.+)$`).exec(path)) && method === "PATCH") {
      const branch = decodeURIComponent(m[1]);
      const asked = body as { sha: string; force: boolean };
      if (!asked.force && !this.ancestors(asked.sha).has(this.refs.get(branch)!)) return { status: 422, body: { message: "Update is not a fast forward" } };
      this.refs.set(branch, asked.sha);
      return { status: 200, body: { object: { sha: asked.sha } } };
    }
    return { status: 404, body: { message: `fake hub has no ${method} ${path}` } };
  }

  respond(url: string, init?: RequestInit): Response {
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    const bearer = String(new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
    const asked = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const { status, body } = this.answer(init?.method ?? "GET", path, asked, bearer);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }
}
