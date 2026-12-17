import { useEffect, useRef, useState } from "react";
import type { Settings } from "../../src/config";
import { ApiError, type GoogleProduct, type GoogleSettings, googleSettings, removeGoogle, setGoogle } from "./api";
import { NeededBy } from "./Abilities";

const PRODUCTS: { id: GoogleProduct; name: string; does: string; given: (account: string) => string }[] = [
  { id: "gmail", name: "Gmail", does: "Search and read mail, and send mail as you", given: (a) => `Searches, reads, and sends mail as ${a}` },
  { id: "calendar", name: "Calendar", does: "Read your calendar", given: (a) => `Reads the calendar of ${a}` },
  { id: "drive", name: "Drive", does: "Find and read your files", given: (a) => `Finds and reads the files of ${a}` },
];
const RETURNED = "google";

type Picking = { subject: string; chosen: Set<GoogleProduct> };
type Dialog = { kind: "pick"; picking: Picking } | { kind: "remove" };

function problemOf(error: unknown): string {
  return error instanceof ApiError ? error.message : "Could not reach the server. Check the connection and try again.";
}

/** The Google products a bot may use, from one Google account the owner granted. */
export function Google({ bot, info, offline, onInfo }: { bot: string; info: Settings; offline: boolean; onInfo: (info: Settings) => void }) {
  const [settings, setSettings] = useState<GoogleSettings | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const ref = useRef<HTMLDialogElement>(null);
  const connected = info.connections?.some((c) => c.provider === "google") ?? false;

  useEffect(() => {
    if (offline) return;
    let live = true;
    googleSettings(bot).then(
      (s) => {
        if (!live) return;
        setSettings(s);
        const query = new URLSearchParams(location.search);
        const returned = query.get(RETURNED);
        if (returned) {
          query.delete(RETURNED);
          history.replaceState(history.state, "", `${location.pathname}${query.size ? `?${query}` : ""}`);
          if (s.links.some((l) => l.subject === returned)) pick(returned, s);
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

  function pick(subject: string, from = settings) {
    const link = from?.links.find((l) => l.subject === subject);
    const had = from?.connection?.subject === subject ? from.connection.products : (link?.products ?? []);
    setProblem(null);
    setDialog({ kind: "pick", picking: { subject, chosen: new Set(had) } });
  }

  function add() {
    const link = settings?.connection ? settings.links.find((l) => l.subject === settings.connection!.subject) : settings?.links[0];
    if (link) pick(link.subject);
    else if (settings?.connectUrl) location.assign(settings.connectUrl);
    else setProblem("This Bucky cannot reach Google yet.");
  }

  async function act(work: () => Promise<Settings>) {
    setBusy(true);
    setProblem(null);
    try {
      onInfo(await work());
      setSettings(await googleSettings(bot));
      setDialog(null);
    } catch (error) {
      setProblem(problemOf(error));
    } finally {
      setBusy(false);
    }
  }

  function toggle(picking: Picking, product: GoogleProduct, on: boolean) {
    const chosen = new Set(picking.chosen);
    if (on) chosen.add(product);
    else chosen.delete(product);
    setDialog({ kind: "pick", picking: { ...picking, chosen } });
  }

  const connection = connected ? settings?.connection : null;
  const linkOf = (subject: string) => settings?.links.find((l) => l.subject === subject);

  return (
    <section className="info-section">
      <div className="info-section-head">
        <h3>Google</h3>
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
      <NeededBy info={info} connector="google" />
      {problem && !dialog && (
        <p className="error" role="alert">
          {problem}
        </p>
      )}
      {connection ? (
        <ul className="library-list">
          {PRODUCTS.filter((p) => connection.products.includes(p.id)).map((p) => (
            <li key={p.id} className="library-row">
              <span className="library-text">
                <span className="library-name">{p.name}</span>
                <span className="library-detail">{p.given(connection.label)}</span>
              </span>
            </li>
          ))}
        </ul>
      ) : (
        !problem && <p className="muted info-empty">{settings ? "No Google yet. Add Gmail, Calendar, or Drive for it to use." : "Loading…"}</p>
      )}

      <dialog ref={ref} className="confirm library-dialog info-dialog" aria-labelledby="google-title" onClose={() => setDialog(null)}>
        {dialog?.kind === "pick" && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy) void act(() => setGoogle(bot, dialog.picking.subject, PRODUCTS.map((p) => p.id).filter((p) => dialog.picking.chosen.has(p))));
            }}
          >
            <h3 id="google-title">What it may use</h3>
            <p className="field-note muted">From {linkOf(dialog.picking.subject)?.label ?? "Google"}. It works through Bucky and never holds your Google password or tokens.</p>
            <ul className="repo-list">
              {PRODUCTS.map((p) => {
                const granted = linkOf(dialog.picking.subject)?.products.includes(p.id) ?? false;
                return (
                  <li key={p.id} className="repo-row">
                    <label className="repo-name">
                      <input type="checkbox" disabled={!granted} checked={dialog.picking.chosen.has(p.id)} onChange={(e) => toggle(dialog.picking, p.id, e.target.checked)} />
                      <span>{p.name}</span>
                      <span className="muted repo-private">{granted ? p.does : "Not allowed on Google"}</span>
                    </label>
                  </li>
                );
              })}
            </ul>
            {settings?.connectUrl && (
              <a className="small-link more-repos" href={settings.connectUrl}>
                Connect Google again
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
              if (!busy) void act(() => removeGoogle(bot));
            }}
          >
            <h3 id="google-title">Remove its Google access?</h3>
            <p className="muted">It can no longer use your Gmail, Calendar, or Drive. Your Google account stays connected for your other bots.</p>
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
