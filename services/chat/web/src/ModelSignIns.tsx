import { useEffect, useRef, useState } from "react";
import type { ModelLoginView, ModelProvider, ModelSettings } from "../../../gateway/src/modelauth";
import { ApiError, addModelKey, addModelSignIn, modelSettings, pickModelLogin, removeModelLogin } from "./api";

const PROVIDER: Record<ModelProvider, string> = { anthropic: "Claude", openai: "OpenAI" };
const KIND: Record<ModelLoginView["kind"], string> = { subscription: "Subscription", "api-key": "API key" };

type Adding = { provider: ModelProvider; value: string; code: { code: string; url: string } | null };

function problemOf(error: unknown): string {
  return error instanceof ApiError ? error.message : "Could not reach the server. Check the connection and try again.";
}

/** The account's model sign-ins, or with `bot` which of them that bot runs on. Nothing secret ever reaches the page.
 * `onLogins` hears how many sign-ins the account has, each time they are read. */
export function ModelSignIns({ bot, offline, title = "Model sign-ins", onLogins }: { bot: string | null; offline: boolean; title?: string; onLogins?: (count: number) => void }) {
  const [settings, setSettings] = useState<ModelSettings | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [adding, setAdding] = useState<Adding | null>(null);
  const [chosen, setChosen] = useState<ModelLoginView | null>(null);
  const [busy, setBusy] = useState(false);
  const addDialog = useRef<HTMLDialogElement>(null);
  const loginDialog = useRef<HTMLDialogElement>(null);
  const polling = useRef(0);

  async function reload() {
    try {
      const read = await modelSettings();
      setSettings(read);
      setProblem(null);
      onLogins?.(read.logins.length);
    } catch (error) {
      setProblem(problemOf(error));
    }
  }

  useEffect(() => {
    void reload();
    return () => {
      polling.current++;
    };
  }, []);

  useEffect(() => {
    if (adding) addDialog.current?.showModal();
    else {
      addDialog.current?.close();
      polling.current++;
    }
  }, [adding !== null]);

  useEffect(() => {
    if (chosen) loginDialog.current?.showModal();
    else loginDialog.current?.close();
  }, [chosen]);

  async function act(run: () => Promise<unknown>): Promise<boolean> {
    setBusy(true);
    setProblem(null);
    try {
      await run();
      await reload();
      return true;
    } catch (error) {
      setProblem(problemOf(error));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function signInWithChatgpt() {
    const run = ++polling.current;
    setProblem(null);
    try {
      const started = await addModelSignIn("openai", { start: true });
      if (!("pending" in started)) throw new ApiError("The sign-in did not start. Try again.", 502);
      const { code, url, poll, interval } = started.pending;
      setAdding((a) => (a ? { ...a, code: { code, url } } : a));
      while (polling.current === run) {
        await new Promise((r) => setTimeout(r, Math.max(interval, 2) * 1000));
        if (polling.current !== run) return;
        const answer = await addModelSignIn("openai", { finish: poll });
        if ("waiting" in answer) continue;
        await reload();
        setAdding(null);
        return;
      }
    } catch (error) {
      if (polling.current !== run) return;
      setProblem(problemOf(error));
      setAdding((a) => (a ? { ...a, code: null } : a));
    }
  }

  const logins = settings?.logins ?? [];
  const defaults = settings?.defaults ?? {};
  const own = bot ? (settings?.bots[bot] ?? {}) : {};
  const providers = (["anthropic", "openai"] as const).filter((p) => logins.some((l) => l.provider === p));

  if (bot) {
    return (
      <section className="info-section">
        <div className="info-section-head">
          <h3>Model sign-in</h3>
        </div>
        {problem && (
          <p className="error" role="alert">
            {problem}
          </p>
        )}
        {!settings ? (
          !problem && <p className="muted info-empty">Loading…</p>
        ) : providers.length === 0 ? (
          <p className="muted info-empty">No model sign-in yet. Add one in Shared settings.</p>
        ) : (
          <div className="info-card model-picks">
            {providers.map((p) => {
              const running = logins.find((l) => l.id === (own[p] ?? defaults[p]));
              return (
                <label key={p} className="field-label">
                  {PROVIDER[p]}
                  <select
                    className="field"
                    value={own[p] ?? ""}
                    disabled={busy || offline}
                    onChange={(e) => void act(() => pickModelLogin(bot, p, e.target.value || null))}
                  >
                    <option value="">Account default</option>
                    {logins
                      .filter((l) => l.provider === p)
                      .map((l) => (
                        <option key={l.id} value={l.id}>
                          {l.label}
                        </option>
                      ))}
                  </select>
                  {running && <span className={`library-detail${running.state === "expired" ? " warn" : ""}`}>Runs on {running.label}{running.state === "expired" ? ", which expired" : ""}</span>}
                </label>
              );
            })}
          </div>
        )}
      </section>
    );
  }

  return (
    <section className="info-section">
      <div className="info-section-head">
        <h3>{title}</h3>
        <button className="quiet small-link" disabled={offline || !settings} onClick={() => setAdding({ provider: "anthropic", value: "", code: null })}>
          Add
        </button>
      </div>
      {problem && !adding && !chosen && (
        <p className="error" role="alert">
          {problem}
        </p>
      )}
      {!settings ? (
        !problem && <p className="muted info-empty">Loading…</p>
      ) : logins.length === 0 ? (
        <p className="muted info-empty">Bots need a Claude or OpenAI sign-in to answer. Add one.</p>
      ) : (
        <ul className="library-list">
          {logins.map((l) => (
            <li key={l.id}>
              <button className="library-row" disabled={offline} onClick={() => setChosen(l)}>
                <span className="library-text">
                  <span className="library-name">{l.label}</span>
                  <span className={`library-detail${l.state === "expired" ? " warn" : ""}`}>
                    {[PROVIDER[l.provider], KIND[l.kind], defaults[l.provider] === l.id ? "Every bot's default" : null, l.state === "expired" ? "Expired, add it again" : null]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </span>
                <span className="chevron" aria-hidden="true">
                  ›
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      <dialog ref={addDialog} className="confirm library-dialog info-dialog" aria-labelledby="model-add-title" onClose={() => setAdding(null)}>
        {adding && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy && adding.value.trim()) void act(() => addModelKey(adding.provider, adding.value.trim())).then((ok) => ok && setAdding(null));
            }}
          >
            <h3 id="model-add-title">Add a model sign-in</h3>
            <div className="effort-options" role="radiogroup" aria-label="Provider">
              {(["anthropic", "openai"] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  role="radio"
                  aria-checked={adding.provider === p}
                  className="effort-option"
                  disabled={adding.code !== null}
                  onClick={() => setAdding({ provider: p, value: "", code: null })}
                >
                  {PROVIDER[p]}
                </button>
              ))}
            </div>
            {adding.provider === "openai" && (
              <div className="device-signin">
                {adding.code ? (
                  <>
                    <p className="device-step">
                      Open{" "}
                      <a href={adding.code.url} target="_blank" rel="noreferrer">
                        {adding.code.url.replace(/^https:\/\//, "")}
                      </a>
                      , sign in to ChatGPT, and enter this code:
                    </p>
                    <p className="device-code">{adding.code.code}</p>
                    <p className="muted device-step">Waiting for ChatGPT…</p>
                  </>
                ) : (
                  <button type="button" className="primary" disabled={offline} onClick={() => void signInWithChatgpt()}>
                    Sign in with ChatGPT
                  </button>
                )}
              </div>
            )}
            <label className="field-label">
              {adding.provider === "anthropic" ? "Claude token or API key" : "Or paste an OpenAI API key"}
              <input
                className="field"
                type="password"
                value={adding.value}
                placeholder={adding.provider === "anthropic" ? "sk-ant-…" : "sk-…"}
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => setAdding({ ...adding, value: e.target.value })}
              />
            </label>
            {adding.provider === "anthropic" && (
              <p className="field-note muted">For a Claude subscription, paste the token that <code>claude setup-token</code> prints. It stays sealed on the server; bots never see it.</p>
            )}
            {problem && (
              <p className="error" role="alert">
                {problem}
              </p>
            )}
            <div className="confirm-actions">
              <button type="button" className="quiet" onClick={() => setAdding(null)}>
                Cancel
              </button>
              <button className="primary" disabled={busy || offline || !adding.value.trim()}>
                Add
              </button>
            </div>
          </form>
        )}
      </dialog>

      <dialog ref={loginDialog} className="confirm" aria-labelledby="model-login-title" onClose={() => setChosen(null)}>
        {chosen && (
          <form method="dialog">
            <h3 id="model-login-title">{chosen.label}</h3>
            <p className="muted">
              {PROVIDER[chosen.provider]} · {KIND[chosen.kind]} · added {new Date(chosen.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}
            </p>
            {problem && (
              <p className="error" role="alert">
                {problem}
              </p>
            )}
            <div className="confirm-actions">
              <button
                type="button"
                className="quiet danger-text"
                disabled={busy}
                onClick={() => void act(() => removeModelLogin(chosen.id)).then((ok) => ok && setChosen(null))}
              >
                Remove
              </button>
              <button type="button" className="quiet" onClick={() => setChosen(null)}>
                Close
              </button>
              {defaults[chosen.provider] !== chosen.id && (
                <button type="button" className="primary" disabled={busy || offline} onClick={() => void act(() => pickModelLogin(null, chosen.provider, chosen.id)).then((ok) => ok && setChosen(null))}>
                  Use for every bot
                </button>
              )}
            </div>
          </form>
        )}
      </dialog>
    </section>
  );
}
