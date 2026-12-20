import { useEffect, useState } from "react";
import type { Settings } from "../../src/config";
import { ApiError, type GithubRepository, type GithubSettings, explain, githubOwner, githubOwnerLink, githubRepos, githubSettings, removeGithub, setGithub } from "./api";
import { NeededBy } from "./Abilities";
import { type AppProps, ConnectForm, ConnectedApp } from "./ConnectorAccess";
import { Checkbox } from "./ui/field";
import { Hint } from "./ui/panel";

type Access = "read" | "write";
type Picking = { installation: number; repos: GithubRepository[] | null; chosen: Map<number, Access> };
type Dialog = { kind: "pick"; picking: Picking } | { kind: "remove" };

const RETURNED = "github";

function problemOf(error: unknown): string {
  return error instanceof ApiError ? error.message : "Could not reach the server. Check the connection and try again.";
}

/** The repositories a bot may work on through the account's GitHub installations, each read only or with push. */
export function GitHub(props: AppProps) {
  const { bot, info, offline, onInfo, connection: connected } = props;
  const [settings, setSettings] = useState<GithubSettings | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (offline) return;
    let live = true;
    githubSettings(bot).then(
      (s) => {
        if (!live) return;
        setSettings(s);
        const query = new URLSearchParams(location.search);
        const returned = Number(query.get(RETURNED));
        if (returned && s.links.some((l) => l.installation === returned)) {
          query.delete(RETURNED);
          history.replaceState(history.state, "", `${location.pathname}${query.size ? `?${query}` : ""}`);
          void pick(returned, s);
        } else if (!connected && s.links[0]) {
          void pick(s.links[0].installation, s);
        }
      },
      (e) => live && setProblem(problemOf(e)),
    );
    return () => {
      live = false;
    };
  }, [bot, offline]);

  async function pick(installation: number, from = settings) {
    const chosen = new Map<number, Access>();
    setProblem(null);
    setDialog({ kind: "pick", picking: { installation, repos: null, chosen } });
    try {
      const repos = await githubRepos(installation);
      const selected = new Map<number, Access>();
      if (from?.connection?.installation === installation) {
        for (const repo of repos) {
          const saved = from.connection.repos.find((r) => r.id === repo.id && r.slug.toLowerCase() === repo.slug.toLowerCase());
          if (saved) selected.set(repo.id, saved.access === "write" && repo.access === "write" ? "write" : "read");
        }
      }
      setDialog((d) => (d?.kind === "pick" && d.picking.installation === installation ? { kind: "pick", picking: { installation, repos, chosen: selected } } : d));
    } catch (error) {
      setProblem(problemOf(error));
    }
  }

  function add() {
    const link = settings?.connection ? settings.links.find((l) => l.installation === settings.connection!.installation) : settings?.links[0];
    if (link) void pick(link.installation);
    else if (settings?.installUrl) location.assign(settings.installUrl);
    else setProblem("This Bucky cannot reach GitHub yet.");
  }

  async function act(work: () => Promise<Settings>) {
    setBusy(true);
    setProblem(null);
    try {
      const next = await work();
      onInfo(next);
      if (connected) {
        setSettings(await githubSettings(bot));
        setDialog(null);
      }
    } catch (error) {
      setProblem(problemOf(error));
    } finally {
      setBusy(false);
    }
  }

  function choose(picking: Picking, id: number, access: Access | null) {
    const chosen = new Map(picking.chosen);
    if (access) chosen.set(id, access);
    else chosen.delete(id);
    setDialog({ kind: "pick", picking: { ...picking, chosen } });
  }

  const picking = dialog?.kind === "pick" ? dialog.picking : null;
  function save() {
    if (busy || offline || !picking?.repos || !picking.chosen.size) return;
    const picks = [...picking.chosen].map(([id, access]) => ({ id, access }));
    void act(() => setGithub(bot, picking.installation, picks));
  }

  const picker = picking && (
    <>
      <p className="m-0 text-14 text-ink-2">
        Choose repositories from {settings?.links.find((l) => l.installation === picking.installation)?.label ?? "GitHub"}. With push access, your bot can push branches and open pull requests. Repository rules still decide what merges.
      </p>
      {picking.repos === null ? (
        !problem && <p className="muted">Loading repositories…</p>
      ) : picking.repos.length === 0 ? (
        <p className="muted">No repositories are available to both you and the GitHub App.</p>
      ) : (
        <ul className="repo-list">
          {picking.repos.map((r) => {
            const access = picking.chosen.get(r.id) ?? null;
            return (
              <li key={r.id} className="repo-row">
                <label className="repo-name cursor-pointer text-14">
                  <Checkbox checked={access !== null} onChange={(e) => choose(picking, r.id, e.target.checked ? "read" : null)} />
                  <span className="truncate" title={r.slug}>{r.slug}</span>
                  {r.private && <span className="shrink-0 text-12 text-ink-3">Private</span>}
                </label>
                <select className="field repo-access rounded-md border-0 bg-canvas p-1.5 font-sans text-13 text-ink shadow-field" aria-label={`Access to ${r.slug}`} disabled={access === null || r.access !== "write"} value={access ?? "read"} onChange={(e) => choose(picking, r.id, e.target.value as Access)}>
                  <option value="read">Read only</option>
                  {r.access === "write" && <option value="write">Can push</option>}
                </select>
              </li>
            );
          })}
        </ul>
      )}
      {settings?.installUrl && (
        <a className="small-link more-repos" href={settings.installUrl}>
          Add repositories on GitHub
        </a>
      )}
    </>
  );

  if (!connected) {
    return (
      <ConnectForm
        onSubmit={picking ? save : add}
        label={picking ? "Connect GitHub" : "Continue to GitHub"}
        busy={busy}
        loading={!settings}
        disabled={offline || picking?.chosen.size === 0}
        problem={problem}
      >
        {picker ?? <p className="m-0 text-14 text-ink-2">Install the GitHub App, then choose which repositories your bot can read or push to.</p>}
        <NeededBy info={info} connector="github" />
      </ConnectForm>
    );
  }

  return (
    <ConnectedApp
      {...props}
      connection={connected}
      mode={dialog?.kind === "remove" ? "remove" : picking ? "edit" : null}
      loading={!settings}
      busy={busy}
      problem={problem}
      invalid={!picking?.chosen.size || !picking.repos}
      onEdit={add}
      onClose={() => { setProblem(null); setDialog(null); }}
      onSave={save}
      onRemove={() => { setProblem(null); setDialog({ kind: "remove" }); }}
      onConfirm={() => void act(() => removeGithub(bot))}
      removeHint="This bot will lose access to your repositories. The GitHub App stays installed for your other bots."
    >
      {picker}
      <NeededBy info={info} connector="github" />
      <OwnerSignIn bot={bot} offline={offline} />
    </ConnectedApp>
  );
}

/** Whether the owner is signed in to GitHub as themselves, which makes an approval from a card theirs. */
function OwnerSignIn({ bot, offline }: { bot: string; offline: boolean }) {
  const [login, setLogin] = useState<string | null | undefined>(undefined);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    githubOwner().then(
      (owner) => live && setLogin(owner.login),
      () => live && setLogin(null),
    );
    return () => {
      live = false;
    };
  }, [bot]);
  if (login === undefined) return null;
  if (login) return <Hint>Signed in as {login}: approvals from a card are yours.</Hint>;
  return (
    <Hint>
      Sign in to verify repository access and approve pull requests.{" "}
      <button
        className="m-0 cursor-pointer border-0 bg-transparent p-0 font-sans text-12 font-medium text-ink-2 underline decoration-line underline-offset-3 hover:text-ink disabled:cursor-default"
        disabled={offline}
        onClick={() =>
          githubOwnerLink(bot).then(
            ({ url }) => window.location.assign(url),
            (error) => setProblem(explain(error)),
          )
        }
      >
        Sign in
      </button>
      {problem && <span className="text-bad"> {problem}</span>}
    </Hint>
  );
}
