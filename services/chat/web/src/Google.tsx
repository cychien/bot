import { useEffect, useState } from "react";
import { explain, type GoogleProduct, type GoogleSettings, googleSettings, setGoogle } from "./api";
import { type AppProps, ConnectForm, NeededBy } from "./ConnectorAccess";
import { Checkbox } from "./ui/field";
import { List, ROW_PADDING } from "./ui/panel";

const PRODUCTS: { id: GoogleProduct; name: string; does: string }[] = [
  { id: "gmail", name: "Gmail", does: "Search and read mail, and send mail as you" },
  { id: "calendar", name: "Calendar", does: "Read your calendar" },
  { id: "drive", name: "Drive", does: "Find and read your files" },
];
const ALL = PRODUCTS.map(p => p.id);

export function Google(props: AppProps) {
  const { bot, info, offline, busy, returned, authorize } = props;
  const [settings, setSettings] = useState<GoogleSettings | null>(null);
  const [chosen, setChosen] = useState<GoogleProduct[]>();
  const [subject, setSubject] = useState(returned);
  const [problem, setProblem] = useState("");
  const [atGoogle, setAtGoogle] = useState(false);

  useEffect(() => {
    if (offline) return;
    let live = true;
    googleSettings(bot).then(
      (s) => { if (live) setSettings(s); },
      (e) => { if (live) setProblem(explain(e)); },
    );
    return () => { live = false; };
  }, [bot, offline]);

  const account = subject ?? settings?.connection?.subject;
  const link = account ? settings?.links.find(l => l.subject === account) : settings?.links[0];
  const picks = chosen ?? settings?.connection?.products ?? link?.products ?? ALL;
  const needsConsent = !link || link.ended || picks.some(p => !link.products.includes(p));

  async function consent(reconnect = false) {
    setProblem("");
    setAtGoogle(true);
    const { returned: id } = await authorize({
      provider: "google",
      url: async () => {
        const { connectUrl } = await googleSettings(bot, picks);
        if (!connectUrl) throw new Error("This Bucky cannot reach Google yet.");
        return connectUrl;
      },
    }).finally(() => setAtGoogle(false));
    const next = await googleSettings(bot);
    setSettings(next);
    const granted = next.links.find(l => l.subject === id);
    if (!granted) throw new Error("Google access could not be verified. Try again.");
    setSubject(granted.subject);
    const allowed = picks.filter(p => granted.products.includes(p));
    setChosen(allowed);
    if (allowed.length !== picks.length) {
      setProblem("Google didn’t grant all the permissions you chose. Review the selection before saving.");
    } else if (link && link.subject !== id) {
      setProblem("You signed in with a different Google account. Review the account before saving.");
    } else if (!reconnect) {
      return setGoogle(bot, granted.subject, allowed);
    }
  }

  return (
    <ConnectForm
      context={props}
      onSubmit={() => link && !needsConsent ? setGoogle(bot, link.subject, picks) : consent()}
      label={needsConsent ? "Continue to Google" : "Save"}
      loading={!settings}
      disabled={!picks.length}
      problem={problem}
    >
      <p className="m-0 text-14 text-ink-2">Choose what your bot can use{link ? ` from ${link.label}` : ""}.</p>
      <List>
        {PRODUCTS.map((p) => (
          <label key={p.id} className={ROW_PADDING + " flex cursor-pointer items-center gap-3"}>
            <Checkbox
              disabled={offline || busy}
              checked={picks.includes(p.id)}
              onChange={(e) => {
                setProblem("");
                setChosen(e.target.checked ? [...picks, p.id] : picks.filter(id => id !== p.id));
              }}
            />
            <span className="min-w-0">
              <span className="block text-14 font-medium">{p.name}</span>
              <span className="block text-12 text-ink-3">{p.does}{link && !link.products.includes(p.id) && " · Requires Google approval"}</span>
            </span>
          </label>
        ))}
      </List>
      {needsConsent || atGoogle ? (
        <div className="grid gap-2 text-13 text-ink-2">
          <p className="m-0">
            Your bot uses these only for the work you give it. What it reads goes to the AI model it runs on, through your own account there.{" "}
            <a className="text-ink underline underline-offset-3" href="/privacy#google" target="_blank" rel="noreferrer">Privacy policy</a>
          </p>
          <p className="m-0">Google opens in a new tab. It hasn’t verified Bucky yet, so it shows a warning first. To go on, choose the link that starts with <b className="font-medium text-ink">Go to</b>. It may be under <b className="font-medium text-ink">Advanced</b>.</p>
        </div>
      ) : settings?.connectUrl && (
        <button type="button" className="cursor-pointer justify-self-start border-0 bg-transparent p-0 font-sans text-13 text-ink underline underline-offset-3 disabled:cursor-default disabled:opacity-45" disabled={offline || busy || !picks.length} onClick={() => props.run(() => consent(true))}>
          Reconnect Google
        </button>
      )}
      {!props.fromAbility && <NeededBy info={info} connector="google" />}
    </ConnectForm>
  );
}
