import type { GithubRepoInfo } from "../../../gateway/src/connector";

export type Repository = GithubRepoInfo & { private: boolean };
export type Picker = { installation: number; repos: Repository[]; chosen: Map<number, GithubRepoInfo["access"]> };

export function repositorySelection(installation: number, repos: Repository[], saved: GithubRepoInfo[], draft?: Picker): Picker {
  const previous = draft?.installation === installation ? draft : null;
  const known = new Map((previous?.repos ?? saved).map(r => [r.id, r]));
  const chosen: Picker["chosen"] = new Map();
  for (const repo of repos) {
    const before = known.get(repo.id);
    if (!before || before.slug.toLowerCase() !== repo.slug.toLowerCase()) continue;
    const access = previous ? previous.chosen.get(repo.id) : before.access;
    if (access) chosen.set(repo.id, access === "write" && repo.access === "write" ? "write" : "read");
  }
  return { installation, repos, chosen };
}
