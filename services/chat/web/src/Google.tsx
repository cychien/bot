import { useEffect, useState } from "react";
import type { Settings } from "../../src/config";
import { ApiError, type GoogleProduct, type GoogleSettings, googleSettings, removeGoogle, setGoogle } from "./api";
import { NeededBy } from "./Abilities";
import { type AppProps, ConnectForm, ConnectedApp } from "./ConnectorAccess";
import { cx } from "./ui/cx";
import { Checkbox } from "./ui/field";
import { List, ROW_PADDING } from "./ui/panel";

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
export function Google(props: AppProps) {
  const { bot, info, offline, onInfo, connection: connected } = props;
  const [settings, setSettings] = useState<GoogleSettings | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Set<GoogleProduct> | null>(null);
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
        <ProductList granted={link?.products ?? ALL} selected={picks} disabled={offline || busy} onChange={setChosen} />
        <NeededBy info={info} connector="google" />
      </ConnectForm>
    );
  }

  const picking = dialog?.kind === "pick" ? dialog.picking : null;
  return (
    <ConnectedApp
      {...props}
      connection={connected}
      mode={dialog?.kind === "remove" ? "remove" : picking ? "edit" : null}
      loading={!settings}
      busy={busy}
      problem={problem}
      invalid={!picking?.chosen.size}
      onEdit={add}
      onClose={() => { setProblem(null); setDialog(null); }}
      onSave={() => picking && void act(() => setGoogle(bot, picking.subject, ALL.filter((p) => picking.chosen.has(p))))}
      onRemove={() => { setProblem(null); setDialog({ kind: "remove" }); }}
      onConfirm={() => void act(() => removeGoogle(bot))}
      removeHint="This bot will lose access to Gmail, Calendar, and Drive. Your other bots keep their Google access."
    >
      {picking && (
        <ProductList
          granted={linkOf(picking.subject)?.products ?? []}
          selected={picking.chosen}
          disabled={offline || busy}
          onChange={(chosen) => setDialog({ kind: "pick", picking: { ...picking, chosen } })}
        />
      )}
      {settings?.connectUrl && <a className="text-13 text-ink underline underline-offset-3" href={settings.connectUrl}>Reconnect Google</a>}
      <NeededBy info={info} connector="google" />
    </ConnectedApp>
  );
}

function ProductList({ granted, selected, disabled, onChange }: {
  granted: readonly GoogleProduct[];
  selected: ReadonlySet<GoogleProduct>;
  disabled: boolean;
  onChange: (selected: Set<GoogleProduct>) => void;
}) {
  return (
    <List>
      {PRODUCTS.map((p) => {
        const allowed = granted.includes(p.id);
        return (
          <label key={p.id} className={cx(ROW_PADDING, "flex items-center gap-3", allowed ? "cursor-pointer" : "text-ink-3")}>
            <Checkbox
              disabled={!allowed || disabled}
              checked={allowed && selected.has(p.id)}
              onChange={(e) => {
                const next = new Set(selected);
                if (e.target.checked) next.add(p.id);
                else next.delete(p.id);
                onChange(next);
              }}
            />
            <span className="min-w-0">
              <span className="block text-14 font-medium">{p.name}</span>
              <span className="block text-12 text-ink-3">{allowed ? p.does : "Not allowed on Google"}</span>
            </span>
          </label>
        );
      })}
    </List>
  );
}
