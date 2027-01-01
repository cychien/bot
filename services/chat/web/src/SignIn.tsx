import { AlertCircleIcon, Mail01Icon } from "@hugeicons/core-free-icons";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { signInRefusal } from "../../../gateway/src/signinText";
import type { MacApp } from "../../src/macapp";
import { appSession, enroll, explain, googleSignInUrl, signIn, signInMethods } from "./api";
import { macApp } from "./macApp";
import { Button, ButtonAnchor } from "./ui/button";
import { Input } from "./ui/field";
import { Icon } from "./ui/icon";
import { GoogleLogo } from "./ui/logos";
import { INVITE, SIGNED_IN, WINDOW_SIGN_IN, framed } from "./signInWindow";
import { Bucky, Lockup, warmWelcome } from "./ui/mark";

const SPENT_INVITE = new Set(["invite_unknown", "invite_used", "invite_expired"]);

interface Arrival {
  invite: string | null;
  refused: string | null;
  /** They signed up without an invite, so they wait for a place. */
  waitlisted: boolean;
}

/** What the sign-in page was opened with: an invite link's code, and why the last sign-in did not happen. Both are
 * dropped from the address bar; the invite stays in this tab until it signs in, so a reload or a cancelled Google
 * sign-in keeps it. */
function arrival(): Arrival {
  const query = new URLSearchParams(location.search);
  const linked = query.get("invite")?.trim();
  const reason = query.get("signin_error");
  if (linked) sessionStorage.setItem(INVITE, linked);
  if (reason && SPENT_INVITE.has(reason)) sessionStorage.removeItem(INVITE);
  if (query.has("invite") || query.has("signin_error")) {
    query.delete("invite");
    query.delete("signin_error");
    history.replaceState(null, "", `${location.pathname}${query.size ? `?${query}` : ""}`);
  }
  const waitlisted = reason === "waitlisted";
  return { invite: sessionStorage.getItem(INVITE), refused: waitlisted ? null : signInRefusal(reason), waitlisted };
}

/** One way in: Google, which also makes the account of whoever has an invite and puts anyone else on the waitlist. A passkey and an enroll code remain only where Google sign-in is
 * not set up. */
export function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const [{ invite, refused, waitlisted }] = useState(arrival);
  const [google, setGoogle] = useState<boolean | null>(null);
  const [beta, setBeta] = useState<boolean | null>(null);
  const [enrolling, setEnrolling] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(refused ?? "");

  useEffect(warmWelcome, []);

  const signedIn = useRef(onSignedIn);
  signedIn.current = onSignedIn;
  useEffect(() => {
    const channel = new BroadcastChannel(SIGNED_IN);
    channel.onmessage = () => signedIn.current();
    return () => channel.close();
  }, []);

  useEffect(() => {
    signInMethods().then(
      (m) => {
        setGoogle(m.google);
        setBeta(m.beta);
      },
      () => setGoogle(false),
    );
  }, []);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await work();
      onSignedIn();
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }

  const invited = invite !== null && !error;
  const [title, lead, foot] = invited
    ? ["You’re invited", "Sign up with Google to make your first bot.", null]
    : waitlisted
      ? ["You’re on the waitlist", "We’ll email you when a place opens up.", "Have an account or an invite already? Continue with that Google account, or open the invite’s link."]
      : ["Sign in to Bucky", "Your bots, each on its own computer.", "New here? Bucky is invite-only for now. Without an invite, you join the waitlist."];
  const next = location.pathname + location.search;
  return (
    <div className="flex min-h-full flex-col bg-surface max-md:bg-white font-sans text-15 text-ink antialiased [color-scheme:light]">
      <header className="flex items-center justify-between px-5 pt-[max(--spacing(5),calc(var(--title-bar)+--spacing(1)),var(--inset-top))] pb-5 sm:px-8 sm:pt-[max(--spacing(6),calc(var(--title-bar)+--spacing(1)))] sm:pb-6">
        <Lockup />
        {beta !== null && <span className="animate-fade-in text-13 text-ink-3 max-sm:hidden">{beta ? "Invite-only beta" : "Invite-only"}</span>}
      </header>
      <main className="grid flex-1 place-items-center px-6 pb-6">
        <div className="flex w-full max-w-85 flex-col items-center text-center">
          <Bucky pose="building" height={184} />
          <h1 className="m-0 mt-7 text-28 font-semibold tracking-[-0.025em] text-ink">{title}</h1>
          <p role={waitlisted ? "status" : undefined} className="m-0 mt-2 text-ink-2">{lead}</p>
          {error ? (
            <Notice tone="error">{error}</Notice>
          ) : invited ? (
            <Notice tone="invite">You have an invite. It works once and stays in this tab until you finish.</Notice>
          ) : null}
          <div className={`w-full ${error || invited ? "mt-7" : "mt-8"}`}>
            {macApp ? (
              <BrowserSignIn app={macApp} onProblem={setError} onSignedIn={onSignedIn} />
            ) : google === null ? (
              <div className="h-11" aria-busy="true" />
            ) : google ? (
              <ButtonAnchor
                href={googleSignInUrl(invite, next)}
                onClick={(event) => {
                  if (!framed()) return;
                  event.preventDefault();
                  window.open(googleSignInUrl(invite, WINDOW_SIGN_IN), "bucky-signin", "popup,width=520,height=680");
                }}
                variant="secondary"
                lead={<GoogleLogo size={18} />}
                className="h-11 w-full gap-2.5 rounded-lg text-15 shadow-google"
              >
                Continue with Google
              </ButtonAnchor>
            ) : enrolling ? (
              <form
                className="grid gap-2.5 text-left"
                onSubmit={(event) => {
                  event.preventDefault();
                  void run(() => enroll(code));
                }}
              >
                <label htmlFor="code" className="text-13 font-medium text-ink">
                  Code from the gateway’s admin page
                </label>
                <Input
                  id="code"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  autoComplete="one-time-code"
                  autoCapitalize="characters"
                  spellCheck={false}
                  placeholder="ABCD2345"
                  required
                  className="h-11"
                  controlClassName="tracking-[0.12em] uppercase"
                />
                <Button type="submit" variant="primary" size="lg" loading={busy} disabled={code.trim().length < 8} className="w-full">
                  Set up a passkey
                </Button>
                <Button variant="ghost" size="sm" className="justify-self-center" onClick={() => setEnrolling(false)}>
                  I already have a passkey here
                </Button>
              </form>
            ) : (
              <div className="grid gap-2.5">
                <Button variant="primary" size="lg" loading={busy} className="w-full" onClick={() => void run(signIn)}>
                  Sign in with passkey
                </Button>
                <Button variant="ghost" size="sm" className="justify-self-center" onClick={() => setEnrolling(true)}>
                  First time on this device?
                </Button>
              </div>
            )}
          </div>
          {import.meta.env.DEV && (
            <ButtonAnchor href="/__dev/signin" variant="ghost" size="sm" className="mt-3">
              Dev: sign in as the owner
            </ButtonAnchor>
          )}
          {(google || macApp) && foot && <p className="m-0 mt-4 text-12 text-balance text-ink-3">{foot}</p>}
        </div>
      </main>
      <footer className="flex justify-center gap-5 px-6 pb-[max(--spacing(5),env(safe-area-inset-bottom))] text-12">
        <FootLink href="/about">About Bucky</FootLink>
        <FootLink href="/privacy">Privacy policy</FootLink>
      </footer>
    </div>
  );
}

function FootLink({ href, children }: { href: string; children: ReactNode }) {
  return <a href={href} target={macApp ? "_blank" : undefined} className="text-ink-3 no-underline hover:underline">{children}</a>;
}

/** Google signs nobody in inside an app, so the owner's own browser does. */
function BrowserSignIn({ app, onProblem, onSignedIn }: { app: MacApp; onProblem: (text: string) => void; onSignedIn: () => void }) {
  const [waiting, setWaiting] = useState(false);

  async function begin() {
    setWaiting(true);
    onProblem("");
    try {
      const { code, verifier } = await app.signIn();
      await appSession(code, verifier);
      onSignedIn();
    } catch (error) {
      onProblem(explain(error));
      setWaiting(false);
    }
  }

  return (
    <>
      <Button variant="primary" size="lg" className="w-full" onClick={() => void begin()}>{waiting ? "Open the browser again" : "Sign in with your browser"}</Button>
      {waiting && <p role="status" className="m-0 mt-3 text-13 text-ink-2">Finish signing in in your browser, then come back here.</p>}
    </>
  );
}

function Notice({ tone, children }: { tone: "invite" | "error"; children: ReactNode }) {
  return (
    <p role={tone === "error" ? "alert" : undefined} className={`m-0 mt-4 flex w-full gap-2.5 rounded-lg px-3.5 py-3 text-left text-13 ${tone === "error" ? "bg-bad-soft text-bad-ink" : "bg-white text-ink-2 shadow-card"}`}>
      <Icon icon={tone === "error" ? AlertCircleIcon : Mail01Icon} size={16} className="mt-0.5" />
      <span>{children}</span>
    </p>
  );
}
