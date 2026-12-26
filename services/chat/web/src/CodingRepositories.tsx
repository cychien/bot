import { useEffect, useState } from "react";
import type { CodingRepository } from "../../../gateway/src/connector";
import { explain, githubCoding, githubSettings, type GithubRepo } from "./api";
import { Button, ButtonAnchor } from "./ui/button";
import { Pill, Row } from "./ui/panel";

type Status = CodingRepository | { state: "checking" };
const failed = (error: unknown): Status => ({ state: "blocked", message: explain(error) });

export function CodingRepositories({ bot, offline }: { bot: string; offline: boolean }) {
  const [repos, setRepos] = useState<GithubRepo[]>([]);
  const [statuses, setStatuses] = useState<Record<number, Status>>({});
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [readOnly, setReadOnly] = useState(false);
  useEffect(() => {
    if (offline) return;
    let stopped = false;
    setError("");
    setReadOnly(false);
    setRepos([]);
    setStatuses({});
    void githubSettings(bot).then(async ({ connection }) => {
      if (stopped) return;
      const writable = connection?.repos.filter(r => r.access === "write") ?? [];
      if (!writable.length) {
        setReadOnly(true);
        return;
      }
      setRepos(writable);
      const queue = writable.values();
      async function check() {
        for (const repo of queue) {
          if (stopped) return;
          const result = await githubCoding(bot, repo).catch(failed);
          if (!stopped) setStatuses(old => ({ ...old, [repo.id]: result }));
        }
      }
      await Promise.all([check(), check(), check()]);
    }).catch(e => { if (!stopped) setError(explain(e)); });
    return () => { stopped = true; };
  }, [bot, offline, reload]);

  useEffect(() => {
    if (offline) return;
    const reviews = repos.filter(repo => statuses[repo.id]?.state === "review");
    if (!reviews.length) return;
    let stopped = false;
    function refresh() {
      for (const repo of reviews) {
        void githubCoding(bot, repo).catch(failed).then(result => {
          if (!stopped && result.state !== "review") setStatuses(old => ({ ...old, [repo.id]: result }));
        });
      }
    }
    window.addEventListener("focus", refresh);
    return () => { stopped = true; window.removeEventListener("focus", refresh); };
  }, [bot, offline, repos, statuses]);

  async function run(repo: GithubRepo, status: Status) {
    setStatuses(old => ({ ...old, [repo.id]: { state: "checking" } }));
    const result = await githubCoding(bot, repo, status.state === "enable" ? status : null).catch(failed);
    setStatuses(old => ({ ...old, [repo.id]: result }));
  }

  if (offline) return null;
  if (readOnly) return <div className="px-3 py-2 text-13 text-ink-2">Choose Can push in Configure to open pull requests.</div>;
  if (error) return <div className="flex items-center gap-3 px-3 py-2 text-13 text-ink-2">
    <span className="flex-1">{error}</span>
    <Button type="button" size="sm" onClick={() => setReload(n => n + 1)}>Retry</Button>
  </div>;
  const pending = repos.filter(r => statuses[r.id]?.state !== "ready");
  if (!pending.length) return <Row title="Pull requests" actions={repos.length ? <Pill tone="good">Ready</Pill> : <Pill>Checking…</Pill>} />;
  return <div className="grid max-h-56 gap-3 overflow-y-auto px-3 py-3">
    {pending.map(repo => {
      const status = statuses[repo.id] ?? { state: "checking" };
      const waiting = status.state === "checking";
      const review = status.state === "review";
      const action = status.state === "blocked" ? "Retry" : status.state === "enable" && status.refresh ? "Update" : "Enable";
      return <div key={repo.id} className="flex items-center gap-3">
        <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <div className="text-13 font-medium">{repo.slug}</div>
          <div className="mt-0.5 text-12 leading-relaxed text-ink-2">
            {waiting ? "Checking pull requests…" : review ? "Merge the setup PR to finish." : status.state === "blocked" ? status.message :
              status.state === "enable" && status.refresh
                ? `Update checks for the new GitHub App.${status.settings ? " Enable auto-merge and squash merging." : ""}` :
              status.state === "enable" && status.protect
                ? `Add review checks and block direct pushes to ${status.branch}. Require up-to-date squash PRs.${status.settings ? " Enable auto-merge." : ""}`
                : "Enable auto-merge and squash merging."}
          </div>
        </div>
        {review ? <ButtonAnchor size="sm" href={`https://github.com/${repo.slug}/pull/${status.number}`} target="_blank" rel="noopener">View PR</ButtonAnchor> :
          <Button type="button" size="sm" disabled={waiting} loading={waiting} aria-label={`${action} pull request checks for ${repo.slug}`} onClick={() => void run(repo, status)}>
            {action}
          </Button>}
      </div>;
    })}
  </div>;
}
