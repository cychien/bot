import type { WorktreeView } from "../../src/clientwire";
import { ago } from "./ago";

/** Where anyone with the link can try it, while that preview still runs. */
export function openPreview({ preview }: WorktreeView, now: number): string | null {
  return preview && preview.until > now ? preview.url : null;
}

export function worktreeState({ changes, usedAt }: WorktreeView, working: boolean, now: number): string {
  if (working) return "Working";
  if (changes > 0) return `${changes} uncommitted`;
  const since = ago(usedAt, now);
  return since === "now" ? "Used just now" : `Used ${since} ago`;
}

export function deletionText({ changes }: WorktreeView): string {
  const lost = changes === 0 ? "" : changes === 1 ? " and 1 file that was never committed" : ` and ${changes} files that were never committed`;
  return `This deletes the worktree${lost}. What was committed is kept.`;
}
