import { useEffect, useRef, useState } from "react";
import type { Settings } from "../../src/config";
import { ApiError, type GoogleProduct, type GoogleSettings, googleSettings, removeGoogle, setGoogle } from "./api";
import { NeededBy } from "./Abilities";
import { type AppProps, ConnectForm, ConnectorToggle } from "./ConnectorAccess";
import { cx } from "./ui/cx";
import { Checkbox } from "./ui/field";
import { GoogleLogo } from "./ui/logos";
import { Group, List, Problem, Row, RowButton, RowIcon } from "./ui/panel";

const PRODUCTS: { id: GoogleProduct; name: string; does: string; given: (account: string) => string }[] = [
  { id: "gmail", name: "Gmail", does: "Search and read mail, and send mail as you", given: (a) => `Searches, reads, and sends mail as ${a}` },
  { id: "calendar", name: "Calendar", does: "Read your calendar", given: (a) => `Reads the calendar of ${a}` },
  { id: "drive", name: "Drive", does: "Find and read your files", given: (a) => `Finds and reads the files of ${a}` },
];
const RETURNED = "google";
const ALL: GoogleProduct[] = PRODUCTS.map((p) => p.id);
/** What the owner picked before going to Google, kept for when consent comes back. */
const pickedKey = (bot: string) => `google-picked:${bot}`;

function takePicked(bot: string): GoogleProduct[] | null {
  const saved = sessionStorage.getItem(pickedKey(bot));
  sessionStorage.removeItem(pickedKey(bot));
  if (!saved) return null;
  try {
    const products: unknown = JSON.parse(saved);
    return Array.isArray(products) ? ALL.filter((p) => products.includes(p)) : null;
  } catch {
    return null;
  }
}

type Picking = { subject: string; chosen: Set<GoogleProduct> };
type Dialog = { kind: "pick"; picking: Picking } | { kind: "remove" };

function problemOf(error: unknown): string {
  return error instanceof ApiError ? error.message : "Could not reach the server. Check the connection and try again.";
}

/** The Google products a bot may use, from one Google account the owner granted. */
export function Google({ bot, info, offline, onInfo, connection: connected }: AppProps) {
  const [settings, setSettings] = useState<GoogleSettings | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Set<GoogleProduct> | null>(null);
  const ref = useRef<HTMLDialogElement>(null);
  const [subject, setSubject] = useState<string | null>(null);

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
          const link = s.links.find((l) => l.subject === returned);
          const granted = takePicked(bot)?.filter((p) => link?.products.includes(p)) ?? [];
          if (link && !connected) setSubject(returned);
          if (granted.length > 0) {
            setChosen(new Set(granted));
            void act(() => setGoogle(bot, returned, granted));
          } else if (link && connected) pick(returned, s);
        }
      },
      (e) => live && setProblem(problemOf(e)),
    );
    return () => {
      live = false;
    };
  }, [bot, offline]);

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
      if (connected) setSettings(await googleSettings(bot));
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

  const connection = settings?.connection;
  const linkOf = (subject: string) => settings?.links.find((l) => l.subject === subject);
  const link = subject ? linkOf(subject) : settings?.links[0];
  const picks = chosen ?? new Set(link?.products ?? ALL);
  const picked = ALL.filter((p) => picks.has(p));

  async function connect() {
    if (link) return act(() => setGoogle(bot, link.subject, picked));
    setBusy(true);
    setProblem(null);
    try {
      const { connectUrl } = await googleSettings(bot, picked);
      if (!connectUrl) return setProblem("This Bucky cannot reach Google yet.");
      sessionStorage.setItem(pickedKey(bot), JSON.stringify(picked));
      location.assign(connectUrl);
    } catch (error) {
      setProblem(problemOf(error));
    } finally {
      setBusy(false);
    }
  }

  if (!connected) {
    return (
      <ConnectForm
        onSubmit={connect}
        label={link ? "Connect Google" : "Continue to Google"}
        busy={busy}
        loading={!settings}
        disabled={offline || picked.length === 0}
        problem={problem}
      >
        <p className="m-0 text-14 text-ink-2">Choose what your bot can use{link ? ` from ${link.label}` : ""}.</p>
        <List>
          {PRODUCTS.map((p) => {
            const granted = link?.products.includes(p.id) ?? true;
            return (
              <label key={p.id} className={cx("flex items-center gap-3 px-3.5 py-2.5", granted ? "cursor-pointer" : "text-ink-3")}>
                <Checkbox
                  disabled={!granted || offline || busy}
                  checked={granted && picks.has(p.id)}
                  onChange={(e) => {
                    const next = new Set(picks);
                    if (e.target.checked) next.add(p.id);
                    else next.delete(p.id);
                    setChosen(next);
                  }}
                />
                <span className="min-w-0">
                  <span className="block text-14 font-medium">{p.name}</span>
                  <span className="block text-12 text-ink-3">{granted ? p.does : "Not allowed on Google"}</span>
                </span>
              </label>
            );
          })}
        </List>
        <NeededBy info={info} connector="google" />
      </ConnectForm>
    );
  }

  return (
    <Group title="Google" action={<ConnectorToggle info={info} id="google" offline={offline || busy} onInfo={onInfo} />}>
      {problem && !dialog && <Problem>{problem}</Problem>}
      <List>
        <Row
          lead={<RowIcon><GoogleLogo size={15} /></RowIcon>}
          title={connection?.label ?? connected.label}
          detail={connection && PRODUCTS.filter((p) => connection.products.includes(p.id)).map((p) => p.name).join(", ")}
          trail={<RowButton disabled={!settings || offline || busy} onClick={add}>Edit</RowButton>}
        />
      </List>
      <NeededBy info={info} connector="google" />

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
                      <Checkbox disabled={!granted} checked={dialog.picking.chosen.has(p.id)} onChange={(e) => toggle(dialog.picking, p.id, e.target.checked)} />
                      <span className="truncate">{p.name}</span>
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
    </Group>
  );
}
