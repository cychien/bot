import { ConnectorToggle } from "./ConnectorAccess";
import { useEffect, useRef, useState } from "react";
import type { Settings } from "../../src/config";
import { ApiError, type GithubSettings, explain, githubOwner, githubOwnerLink, githubRepos, githubSettings, removeGithub, setGithub } from "./api";
import { NeededBy } from "./Abilities";
import { GitHubLogo } from "./ui/logos";
import { Group, Hint, List, Pill, Problem, Row, RowButton, RowIcon } from "./ui/panel";

type Access = "read" | "write";
type Picking = { installation: number; repos: { id: number; slug: string; private: boolean }[] | null; chosen: Map<number, Access> };
type Dialog = { kind: "pick"; picking: Picking } | { kind: "remove" };

const RETURNED = "github";

function problemOf(error: unknown): string {
  return error instanceof ApiError ? error.message : "Could not reach the server. Check the connection and try again.";
}

/** The repositories a bot may work on through the account's GitHub installations, each read only or with push. */
export function GitHub({ bot, info, offline, onInfo }: { bot: string; info: Settings; offline: boolean; onInfo: (info: Settings) => void }) {
  const [settings, setSettings] = useState<GithubSettings | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const ref = useRef<HTMLDialogElement>(null);
  const connected = info.connections?.some((c) => c.provider === "github") ?? false;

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
        }
      },
      (e) => live && setProblem(problemOf(e)),
    );
    return () => {
      live = false;
    };
  }, [bot, offline, connected]);

  useEffect(() => {
    if (dialog) ref.current?.showModal();
    else ref.current?.close();
  }, [dialog]);

  async function pick(installation: number, from = settings) {
    const chosen = new Map<number, Access>();
    if (from?.connection?.installation === installation) for (const r of from.connection.repos) chosen.set(r.id, r.access);
    setProblem(null);
    setDialog({ kind: "pick", picking: { installation, repos: null, chosen } });
    try {
      const repos = await githubRepos(installation);
      setDialog((d) => (d?.kind === "pick" && d.picking.installation === installation ? { kind: "pick", picking: { ...d.picking, repos } } : d));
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
      setSettings(await githubSettings(bot));
      setDialog(null);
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

  const repos = settings?.connection?.repos ?? [];

  const label = settings?.connection ? (settings.links.find((l) => l.installation === settings.connection!.installation)?.label ?? "GitHub") : "GitHub";

  return (
    <Group title="GitHub" action={<ConnectorToggle info={info} id="github" offline={offline || busy} onInfo={onInfo} />}>
      {problem && !dialog && <Problem>{problem}</Problem>}
      <List>
        {connected ? (
          <>
            <Row
              lead={<RowIcon><GitHubLogo size={15} /></RowIcon>}
              title={label}
              detail={`GitHub App · ${repos.length} ${repos.length === 1 ? "repository" : "repositories"}`}
              trail={settings && <RowButton disabled={offline || busy} onClick={add}>Edit</RowButton>}
            />
            {repos.map((r) => (
              <Row key={r.id} compact title={r.slug} trail={<Pill tone={r.access === "write" ? "ok" : "quiet"}>{r.access === "write" ? "Push" : "Read"}</Pill>} />
            ))}
          </>
        ) : (
          <Row
            lead={<RowIcon><GitHubLogo size={15} /></RowIcon>}
            title="Not connected"
            detail={settings ? "Pick repositories it may use" : "Loading…"}
            trail={settings && <RowButton disabled={offline || busy} onClick={add}>Connect</RowButton>}
          />
        )}
      </List>
      <NeededBy info={info} connector="github" />
      {connected && <OwnerSignIn bot={bot} offline={offline} />}

      <dialog ref={ref} className="confirm library-dialog info-dialog" aria-labelledby="github-title" onClose={() => setDialog(null)}>
        {dialog?.kind === "pick" && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const picks = [...dialog.picking.chosen].map(([id, access]) => ({ id, access }));
              if (!busy) void act(() => setGithub(bot, dialog.picking.installation, picks));
            }}
          >
            <h3 id="github-title">Repositories it may work on</h3>
            <p className="field-note muted">
              From {settings?.links.find((l) => l.installation === dialog.picking.installation)?.label ?? "GitHub"}. With push, it can push branches and open pull requests; the repository's rules still decide what merges.
            </p>
            {dialog.picking.repos === null ? (
              !problem && <p className="muted">Loading repositories…</p>
            ) : dialog.picking.repos.length === 0 ? (
              <p className="muted">The App can see no repositories there yet.</p>
            ) : (
              <ul className="repo-list">
                {dialog.picking.repos.map((r) => {
                  const access = dialog.picking.chosen.get(r.id) ?? null;
                  return (
                    <li key={r.id} className="repo-row">
                      <label className="repo-name">
                        <input type="checkbox" checked={access !== null} onChange={(e) => choose(dialog.picking, r.id, e.target.checked ? "read" : null)} />
                        <span>{r.slug}</span>
                        {r.private && <span className="muted repo-private">Private</span>}
                      </label>
                      <select className="field repo-access" aria-label={`Access to ${r.slug}`} disabled={access === null} value={access ?? "read"} onChange={(e) => choose(dialog.picking, r.id, e.target.value as Access)}>
                        <option value="read">Read only</option>
                        <option value="write">Can push</option>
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
            {problem && (
              <p className="error" role="alert">
                {problem}
              </p>
            )}
            <div className="confirm-actions">
              {connected && (
                <button type="button" className="quiet danger-text" disabled={busy} onClick={() => setDialog({ kind: "remove" })}>
                  Remove access
                </button>
              )}
              <button type="button" className="quiet" onClick={() => setDialog(null)}>
                Cancel
              </button>
              <button className="primary" disabled={busy || offline || dialog.picking.chosen.size === 0}>
                Save
              </button>
            </div>
          </form>
        )}
        {dialog?.kind === "remove" && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy) void act(() => removeGithub(bot));
            }}
          >
            <h3 id="github-title">Remove its GitHub access?</h3>
            <p className="muted">It can no longer clone or push any of these repositories. The App stays installed on GitHub for your other bots.</p>
            {problem && (
              <p className="error" role="alert">
                {problem}
              </p>
            )}
            <div className="confirm-actions">
              <button type="button" className="quiet" onClick={() => setDialog(null)}>
                Cancel
              </button>
              <button className="primary danger" disabled={busy || offline}>
                Remove
              </button>
            </div>
          </form>
        )}
      </dialog>
    </Group>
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
      Not signed in as yourself, so a card cannot approve for you.{" "}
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
