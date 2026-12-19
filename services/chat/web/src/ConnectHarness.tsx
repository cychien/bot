import { LinkSquare02Icon, Loading03Icon, SquareLock02Icon } from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";
import type { HarnessId } from "../../src/wire";
import { addModelKey, explain } from "./api";
import { signInWithChatgpt } from "./chatgptSignIn";
import { Button } from "./ui/button";
import { CopyButton } from "./ui/copy";
import { Dialog, DialogNote, Step, Steps } from "./ui/dialog";
import { Input } from "./ui/field";
import { Icon } from "./ui/icon";
import { HarnessLogo, OpenAILogo } from "./ui/logos";

interface Props {
  harness: HarnessId | null;
  offline: boolean;
  onClose: () => void;
  onConnected: () => void;
}

/** Connects a harness to the owner's own plan: Claude Code by a pasted `claude setup-token`, Codex by ChatGPT's
 * device-code sign-in. The gateway keeps what it gets. */
export function ConnectHarness({ harness, offline, onClose, onConnected }: Props) {
  // The closing dialog keeps its harness and state while it animates out; each opening starts a fresh one.
  const [shown, setShown] = useState<{ harness: HarnessId; opening: number }>({ harness: harness ?? "claude", opening: 0 });
  const [last, setLast] = useState(harness);
  if (harness !== last) {
    setLast(harness);
    if (harness) setShown({ harness, opening: shown.opening + 1 });
  }
  const open = harness !== null;
  const Connect = shown.harness === "claude" ? ConnectClaude : ConnectCodex;
  return <Connect key={shown.opening} open={open} offline={offline} onClose={onClose} onConnected={onConnected} />;
}

const SEALED = <DialogNote icon={<Icon icon={SquareLock02Icon} size={14} />}>Sealed on the server. Bots never see it.</DialogNote>;

function Problem({ text }: { text: string | null }) {
  return text ? (
    <p role="alert" className="m-0 text-13 text-bad">
      {text}
    </p>
  ) : null;
}

function ConnectClaude({ open, offline, onClose, onConnected }: { open: boolean; offline: boolean; onClose: () => void; onConnected: () => void }) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function connect() {
    setBusy(true);
    setProblem(null);
    try {
      await addModelKey("anthropic", token.trim());
      onConnected();
    } catch (error) {
      setProblem(explain(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      tile={<HarnessLogo harness="claude" size={22} />}
      title="Connect Claude Code"
      description="Use your Claude Pro or Max plan"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="connect-claude" loading={busy} disabled={!token.trim() || offline}>
            Connect
          </Button>
        </>
      }
    >
      <form
        id="connect-claude"
        onSubmit={(event) => {
          event.preventDefault();
          if (token.trim() && !busy) void connect();
        }}
      >
        <Steps>
          <Step n={1}>
            In a terminal on your computer, run
            <div className="mt-2 flex h-10 items-center gap-2 rounded-field bg-canvas pr-1.5 pl-3 shadow-tile">
              <code className="flex-1 font-mono text-13 text-ink">claude setup-token</code>
              <CopyButton value="claude setup-token" label="Copy command" />
            </div>
          </Step>
          <Step n={2}>
            <label htmlFor="claude-token">Paste the token it prints</label>
            <Input
              id="claude-token"
              type="password"
              autoFocus
              value={token}
              placeholder="sk-ant-oat01-…"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setToken(e.target.value)}
              className="mt-2"
            />
          </Step>
        </Steps>
      </form>
      <Problem text={problem} />
      {SEALED}
    </Dialog>
  );
}

type CodexState = { kind: "idle" } | { kind: "starting" } | { kind: "code"; code: string; url: string };

function ConnectCodex({ open, offline, onClose, onConnected }: { open: boolean; offline: boolean; onClose: () => void; onConnected: () => void }) {
  const [state, setState] = useState<CodexState>({ kind: "idle" });
  const [problem, setProblem] = useState<string | null>(null);
  const run = useRef(0);

  useEffect(
    () => () => {
      run.current++;
    },
    [],
  );

  async function start() {
    const mine = ++run.current;
    const cancelled = () => run.current !== mine;
    setProblem(null);
    setState({ kind: "starting" });
    try {
      await signInWithChatgpt((code) => setState({ kind: "code", ...code }), cancelled);
      if (!cancelled()) onConnected();
    } catch (error) {
      if (cancelled()) return;
      setProblem(explain(error));
      setState({ kind: "idle" });
    }
  }

  function close() {
    run.current++;
    onClose();
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && close()}
      tile={
        <span className="flex text-ink">
          <HarnessLogo harness="codex" size={22} />
        </span>
      }
      title="Connect Codex"
      description="Use your ChatGPT Plus or Pro plan"
      footer={
        <Button variant="ghost" onClick={close}>
          Cancel
        </Button>
      }
    >
      {state.kind === "code" ? (
        <>
          <Steps>
            <Step n={1}>
              Open{" "}
              <a href={state.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-ink-2 underline decoration-line-2 underline-offset-4 hover:text-ink">
                {state.url.replace(/^https:\/\//, "")}
                <Icon icon={LinkSquare02Icon} size={14} />
              </a>{" "}
              and sign in to ChatGPT
            </Step>
            <Step n={2}>Enter this code</Step>
          </Steps>
          <div className="relative grid h-18 place-items-center rounded-card bg-canvas shadow-tile">
            <code className="font-mono text-28 tracking-[0.18em] text-ink">{state.code}</code>
            <span className="absolute right-3">
              <CopyButton value={state.code} label="Copy code" />
            </span>
          </div>
          <p className="m-0 flex items-center justify-center gap-2 text-13 text-ink-2">
            <Icon icon={Loading03Icon} size={16} className="animate-spin" />
            Waiting for ChatGPT…
          </p>
        </>
      ) : (
        <>
          <p className="m-0 text-14 text-ink-2">Sign in with your ChatGPT account. Bucky gets a code for you to confirm on OpenAI’s site, and your bots run Codex on your plan.</p>
          <Button variant="primary" size="lg" lead={<OpenAILogo size={18} />} loading={state.kind === "starting"} disabled={offline} onClick={() => void start()}>
            Sign in with ChatGPT
          </Button>
          <Problem text={problem} />
          {SEALED}
        </>
      )}
    </Dialog>
  );
}
