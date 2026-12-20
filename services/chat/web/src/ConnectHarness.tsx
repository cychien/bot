import { LinkSquare02Icon, Loading03Icon } from "@hugeicons/core-free-icons";
import { useEffect, useId, useRef, useState } from "react";
import type { ModelLoginView } from "../../../gateway/src/modelauth";
import type { HarnessId } from "../../src/wire";
import { addModelKey, explain, pickModelLogin } from "./api";
import { signInWithChatgpt } from "./chatgptSignIn";
import { HARNESS_NAMES, HARNESS_PROVIDER } from "./harnesses";
import { Button } from "./ui/button";
import { CopyButton } from "./ui/copy";
import { Dialog, Step, Steps } from "./ui/dialog";
import { Field, Input } from "./ui/field";
import { Icon } from "./ui/icon";
import { HarnessLogo, OpenAILogo } from "./ui/logos";
import { ClaudeTokenSteps, SignInNote } from "./ui/modelSignIn";

interface Props {
  harness: HarnessId | null;
  mode?: "setup" | "connect" | "reconnect";
  offline: boolean;
  onClose: () => void;
  onConnected: () => void;
}

/** Connects a harness to the owner's own plan: Claude Code by a pasted `claude setup-token`, Codex by ChatGPT's
 * device-code sign-in. The gateway keeps what it gets. */
export function ConnectHarness({ harness, ...props }: Props) {
  // The closing dialog keeps its harness and state while it animates out; each opening starts a fresh one.
  const [shown, setShown] = useState<{ harness: HarnessId; opening: number }>({ harness: harness ?? "claude", opening: 0 });
  const [last, setLast] = useState(harness);
  if (harness !== last) {
    setLast(harness);
    if (harness) setShown({ harness, opening: shown.opening + 1 });
  }
  return <ConnectionDialog key={shown.opening} harness={shown.harness} open={harness !== null} {...props} />;
}

type ConnectionState =
  | { kind: "idle" }
  | { kind: "starting" }
  | { kind: "code"; code: string; url: string }
  | { kind: "saving" }
  | { kind: "activating" }
  | { kind: "retry"; login: ModelLoginView };

function ConnectionDialog({ harness, mode = "setup", open, offline, onClose, onConnected }: Props & { harness: HarnessId; open: boolean }) {
  const [state, setState] = useState<ConnectionState>({ kind: "idle" });
  const [token, setToken] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const id = useId();
  const run = useRef(0);
  const claude = harness === "claude";
  const allowApiKey = mode !== "setup";
  const action = mode === "reconnect" ? "Reconnect" : "Connect";
  const saving = state.kind === "saving" || state.kind === "activating";
  const showForm = (claude || allowApiKey) && (state.kind === "idle" || state.kind === "starting" || state.kind === "saving");

  useEffect(
    () => () => {
      run.current++;
    },
    [],
  );

  function close() {
    if (saving) return;
    run.current++;
    setToken("");
    onClose();
  }

  async function activate(login: ModelLoginView) {
    if (mode === "reconnect") {
      setState({ kind: "activating" });
      setProblem(null);
      try {
        await pickModelLogin(null, login.provider, login.id);
      } catch (error) {
        setState({ kind: "retry", login });
        setProblem(explain(error));
        return;
      }
    }
    onConnected();
  }

  async function connect(method: "chatgpt" | "token") {
    if (offline || state.kind !== "idle" || (method === "token" && !token.trim())) return;
    const mine = ++run.current;
    const cancelled = () => run.current !== mine;
    setProblem(null);
    setState({ kind: method === "chatgpt" ? "starting" : "saving" });
    try {
      const login = method === "chatgpt"
        ? await signInWithChatgpt((code) => setState({ kind: "code", ...code }), cancelled)
        : await addModelKey(HARNESS_PROVIDER[harness], token.trim());
      if (login && !cancelled()) {
        setToken("");
        await activate(login);
      }
    } catch (error) {
      if (cancelled()) return;
      setProblem(explain(error));
      setState({ kind: "idle" });
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && close()}
      tile={<HarnessLogo harness={harness} size={22} />}
      title={`${action} ${HARNESS_NAMES[harness]}`}
      description={claude ? `Use your Claude Pro or Max plan${allowApiKey ? ", or an API key" : ""}` : "Use your ChatGPT Plus or Pro plan"}
      footer={
        <>
          <Button variant="ghost" disabled={saving} onClick={close}>
            Cancel
          </Button>
          {state.kind === "retry" ? (
            <Button variant="primary" disabled={offline} onClick={() => void activate(state.login)}>Try again</Button>
          ) : showForm && (
            <Button variant="primary" type="submit" form={id} loading={saving} disabled={state.kind !== "idle" || !token.trim() || offline}>
              {claude ? action : "Use API key"}
            </Button>
          )}
        </>
      }
    >
      {state.kind === "code" ? (
        <ChatGPTCode code={state.code} url={state.url} />
      ) : state.kind === "activating" ? (
        <p role="status" className="m-0 text-14 text-ink-2">Updating the default sign-in…</p>
      ) : state.kind === "retry" ? (
        <p className="m-0 text-14 text-ink-2">You’re signed in. Try again to make this the default for your bots.</p>
      ) : (
        <>
          {!claude && (
            <>
              <p className="m-0 text-14 text-ink-2">Sign in with your ChatGPT account. Bucky gets a code for you to confirm on OpenAI’s site, and your bots run Codex on your plan.</p>
              <Button variant="primary" size="lg" lead={<OpenAILogo size={18} />} loading={state.kind === "starting"} disabled={offline || saving} onClick={() => void connect("chatgpt")}>
                Sign in with ChatGPT
              </Button>
            </>
          )}
          {showForm && (
            <form id={id} onSubmit={(event) => {
              event.preventDefault();
              void connect("token");
            }}>
              {claude ? (
                <ClaudeTokenSteps allowApiKey={allowApiKey} value={token} onChange={setToken} />
              ) : (
                <Field label="Or paste an OpenAI API key" htmlFor={`${id}-key`}>
                  <Input
                    id={`${id}-key`}
                    type="password"
                    value={token}
                    disabled={state.kind !== "idle"}
                    placeholder="sk-…"
                    autoComplete="off"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(event) => setToken(event.target.value)}
                  />
                </Field>
              )}
            </form>
          )}
          <SignInNote />
        </>
      )}
      {problem && <p role="alert" className="m-0 text-13 text-bad">{problem}</p>}
    </Dialog>
  );
}

function ChatGPTCode({ code, url }: { code: string; url: string }) {
  return (
    <>
      <Steps>
        <Step n={1}>
          Open{" "}
          <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-ink-2 underline decoration-line-2 underline-offset-4 hover:text-ink">
            {url.replace(/^https:\/\//, "")}
            <Icon icon={LinkSquare02Icon} size={14} />
          </a>{" "}
          and sign in to ChatGPT
        </Step>
        <Step n={2}>Enter this code</Step>
      </Steps>
      <div className="relative grid h-18 place-items-center rounded-card bg-canvas shadow-tile">
        <code className="font-mono text-28 tracking-[0.18em] text-ink">{code}</code>
        <span className="absolute right-3">
          <CopyButton value={code} label="Copy code" />
        </span>
      </div>
      <p className="m-0 flex items-center justify-center gap-2 text-13 text-ink-2">
        <Icon icon={Loading03Icon} size={16} className="animate-spin" />
        Waiting for ChatGPT…
      </p>
    </>
  );
}
