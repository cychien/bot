import { homedir } from "node:os";
import { join } from "node:path";
import { freshFetch } from "../freshfetch.ts";
import { connect } from "./runtime.ts";
import { StateDir } from "./state.ts";

export async function pullClosed(gateway: URL, token: string, slug: string, pr: number): Promise<boolean> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(slug) || slug.split("/").some(s => s === "." || s === "..") || !Number.isSafeInteger(pr) || pr < 1) return false;
  const response = await freshFetch(new URL(`/github/api/repos/${slug}/pulls/${pr}`, gateway), {
    headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000), redirect: "error",
  });
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`);
  const pull = await response.json() as { state: string; number: number };
  return pull.number === pr && pull.state === "closed";
}

export async function cleanPreviews(agents: string, closed: (slug: string, number: number) => Promise<boolean>, removeDrafts = false, env = process.env) {
  const state = new StateDir(join(agents, "preview"));
  if (state.list().some(h => h.state.pr === null || h.state.slug)) await connect(agents, env).collect(closed, removeDrafts);
}

if (import.meta.main && process.argv[2] === "--remove") {
  await cleanPreviews(join(homedir(), ".agents"), async () => true, true);
}
