import { useEffect, useRef, useState } from "react";
import type { Settings } from "../../src/config";
import { ApiError, type GithubSettings, explain, githubOwner, githubOwnerLink, githubRepos, githubSettings, removeGithub, setGithub } from "./api";
import { NeededBy } from "./Abilities";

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

  return (
    <section className="info-section">
      <div className="info-section-head">
        <h3>GitHub</h3>
        {settings && (
          <span className="head-actions">
            {connected && (
              <button className="quiet small-link" disabled={offline || busy} onClick={() => setDialog({ kind: "remove" })}>
                Remove
              </button>
            )}
            <button className="quiet small-link" disabled={offline || busy} onClick={add}>
              {connected ? "Edit" : "Add"}
            </button>
          </span>
        )}
      </div>
      <NeededBy info={info} connector="github" />
      {connected && <OwnerSignIn bot={bot} offline={offline} />}
      {problem && !dialog && (
        <p className="error" role="alert">
          {problem}
        </p>
      )}
      {connected && repos.length > 0 ? (
        <ul className="library-list">
          {repos.map((r) => (
            <li key={r.id} className="library-row">
              <span className="library-text">
                <span className="library-name">{r.slug}</span>
                <span className="library-detail">{r.access === "write" ? "Can push branches and open pull requests" : "Read only"}</span>
              </span>
            </li>
          ))}
        </ul>
      ) : (
        !problem && <p className="muted info-empty">{settings ? "No repositories yet. Add the ones it may work on." : "Loading…"}</p>
      )}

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
    </section>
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
  if (login) return <p className="info-needed">Signed in as {login}: approvals from a card are yours.</p>;
  return (
    <p className="info-needed">
      Not signed in as yourself, so a card cannot approve for you.{" "}
      <button
        className="quiet small-link"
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
      {problem && <span className="warn"> {problem}</span>}
    </p>
  );
}
