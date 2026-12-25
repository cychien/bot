// What a worktree has on the machine beside its folder: its drafts, the services that run from it, and its programs.
import { join } from "node:path";
import { runFile } from "../preview/platform.ts";
import { connect, DRAFT_LIFETIME_MS } from "../preview/runtime.ts";
import { type PreviewState, StateDir } from "../preview/state.ts";
import { endProgramsIn } from "../processes.ts";
import type { WorktreeHost } from "./worktrees.ts";

const bootedAt = (draft: PreviewState) => Date.parse(draft.booted_at);

/** The drafts made in `folder` or below it, the newest first. */
export function draftsIn(agents: string, folder: string): PreviewState[] {
  const drafts = new StateDir(join(agents, "preview")).list().map(({ state }) => state);
  return drafts.filter((d) => d.pr === null && `${d.folder ?? ""}/`.startsWith(`${folder}/`)).sort((a, b) => bootedAt(b) - bootedAt(a));
}

/** The services in what `sprite-env services list` prints that name `folder`, and not one whose name only begins alike. */
export function servicesIn(listed: string, folder: string): string[] {
  const { services } = JSON.parse(listed) as { services?: Record<string, object> };
  const names = (service: object) => JSON.stringify(service).split(folder).slice(1).some((rest) => !/^[\w.-]/.test(rest));
  return Object.entries(services ?? {}).filter(([, service]) => names(service)).map(([name]) => name);
}

export function machine(agents: string, spriteEnv: string | null, env: NodeJS.ProcessEnv): Pick<WorktreeHost, "preview" | "stopPreviews" | "services" | "endService" | "endPrograms"> {
  return {
    preview: (folder) => {
      const [draft] = draftsIn(agents, folder);
      return draft ? { url: draft.url, at: bootedAt(draft), until: bootedAt(draft) + DRAFT_LIFETIME_MS } : null;
    },
    stopPreviews: async (folder) => {
      for (const draft of draftsIn(agents, folder)) await connect(agents, env).stopDraft(draft.repo);
    },
    services: async (folder) => {
      if (spriteEnv === null) return [];
      const listed = await runFile(spriteEnv, ["services", "list"]);
      if (listed.code !== 0) throw new Error(`sprite-env services list: ${listed.stderr}`);
      return servicesIn(listed.stdout, folder);
    },
    endService: async (name) => void (spriteEnv !== null && (await runFile(spriteEnv, ["services", "delete", name]))),
    endPrograms: endProgramsIn,
  };
}
