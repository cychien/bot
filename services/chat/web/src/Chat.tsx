import { useEffect, useLayoutEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { BotView, MessageView, Outcome, Step } from "../../src/clientwire";
import type { LinkState } from "./socket";
import type { Live, Pending } from "./store";

interface Props {
  bot: BotView;
  messages: MessageView[];
  pending: Pending[];
  live: Live | null;
  link: LinkState;
  complete: boolean;
  onBack: () => void;
  onSend: (text: string) => void;
  onResend: (pending: Pending) => void;
  onStop: () => void;
  onFresh: () => void;
  onRetry: () => void;
  onDelete: () => void;
  onOlder: () => Promise<void>;
}

export function Chat(props: Props) {
  const { bot, messages, pending, live, link } = props;
  const scroller = useRef<HTMLDivElement>(null);
  const top = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const busy = live !== null;
  const [menu, setMenu] = useState(false);
  const confirm = useRef<HTMLDialogElement>(null);
  const status =
    bot.state === "making"
      ? "Setting up its computer…"
      : bot.state === "failed"
        ? "Setup failed"
        : bot.state === "deleting"
          ? "Deleting…"
          : !busy
            ? bot.online
              ? "Online"
              : "Asleep"
            : live.turn.state === "started"
              ? "Working…"
              : bot.online
                ? "Starting…"
                : "Waking…";
  const working = busy || bot.state === "making" || bot.state === "deleting";

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stuck.current) el.scrollTop = el.scrollHeight;
  });

  useEffect(() => {
    stuck.current = true;
  }, [bot.id]);

  useEffect(() => {
    const el = top.current;
    if (!el || props.complete) return;
    const observer = new IntersectionObserver(async ([entry]) => {
      if (!entry?.isIntersecting || loadingOlder) return;
      const box = scroller.current!;
      const before = box.scrollHeight;
      setLoadingOlder(true);
      await props.onOlder().finally(() => setLoadingOlder(false));
      requestAnimationFrame(() => (box.scrollTop += box.scrollHeight - before));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [props, loadingOlder]);

  return (
    <section className="chat" aria-label={`Chat with ${bot.name}`}>
      <header className="chat-head">
        <button className="quiet back" onClick={props.onBack} aria-label="All bots">
          ‹
        </button>
        <span className="avatar" aria-hidden="true">
          {bot.name.slice(0, 1).toUpperCase()}
        </span>
        <div className="chat-title">
          <h2>{bot.name}</h2>
          <p className={`status${working ? " busy" : bot.state === "failed" ? " warn" : ""}`}>{status}</p>
        </div>
        <div className="menu-anchor">
          <button className="quiet more" aria-label="More" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(!menu)}>
            ⋯
          </button>
          {menu && (
            <div className="menu" role="menu" onClick={() => setMenu(false)}>
              <button role="menuitem" onClick={props.onFresh} disabled={busy || bot.state !== "ready"}>
                New conversation
              </button>
              {bot.job !== null && (
                <button role="menuitem" className="danger" onClick={() => confirm.current?.showModal()} disabled={bot.state === "deleting"}>
                  Delete bot
                </button>
              )}
            </div>
          )}
        </div>
      </header>
      {menu && <div className="menu-scrim" onClick={() => setMenu(false)} />}
      <dialog ref={confirm} className="confirm" aria-labelledby="confirm-title">
        <h3 id="confirm-title">Delete {bot.name}?</h3>
        <p>Its computer, its files, and this chat are deleted. This cannot be undone.</p>
        <form method="dialog" className="confirm-actions">
          <button className="quiet">Cancel</button>
          <button className="primary danger" onClick={props.onDelete}>
            Delete
          </button>
        </form>
      </dialog>
      <div
        className="messages"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
      >
        <div ref={top} className="older">
          {!props.complete && messages.length > 0 && <span className="muted">{loadingOlder ? "Loading…" : ""}</span>}
        </div>
        {messages.length === 0 && pending.length === 0 && !busy && <p className="muted center">Say hello to {bot.name}.</p>}
        {messages.map((m) => (
          <Message key={m.id} message={m} />
        ))}
        {pending.map((p) => (
          <div key={p.clientId} className="row owner">
            <div className={`bubble owner${p.failed ? " failed" : " sending"}`}>{p.text}</div>
            <p className="meta">
              {p.failed ? (
                <>
                  {p.failed}{" "}
                  <button className="link inline" onClick={() => props.onResend(p)}>
                    Retry
                  </button>
                </>
              ) : (
                "Sending…"
              )}
            </p>
          </div>
        ))}
        {live && <LiveTurn live={live} />}
      </div>
      {bot.state === "failed" && (
        <div className="banner setup-failed">
          <span>Its computer could not be set up.</span>
          <button className="quiet" onClick={props.onRetry}>
            Try again
          </button>
        </div>
      )}
      <Composer offline={link !== "open" || bot.state === "deleting"} busy={busy} onSend={props.onSend} onStop={props.onStop} />
    </section>
  );
}

function Message({ message }: { message: MessageView }) {
  if (message.role === "divider") return <p className="divider">New conversation</p>;
  if (message.role === "note") return <p className="note">{message.text}</p>;
  if (message.role === "owner")
    return (
      <div className="row owner">
        <div className="bubble owner">{message.text}</div>
      </div>
    );
  const note = outcomeNote(message.outcome);
  return (
    <div className="row bot">
      {message.text && (
        <div className="bubble bot">
          <Markdown remarkPlugins={[remarkGfm]}>{message.text}</Markdown>
        </div>
      )}
      {note && <p className={`meta${message.outcome?.kind === "done" ? "" : " warn"}`}>{note}</p>}
    </div>
  );
}

function outcomeNote(outcome: Outcome | null): string | null {
  switch (outcome?.kind) {
    case undefined:
    case "done":
      return null;
    case "stopped":
      return "Stopped.";
    case "error":
      return `Error: ${outcome.message}`;
    case "interrupted":
      return "Interrupted: the bot restarted before it finished.";
    case "in-terminal":
      return "This conversation is open in a terminal on the bot's computer. Close it there, or start a new conversation.";
    case "limited":
      return outcome.until === null ? "Usage limit reached." : `Usage limit reached; it resets at ${new Date(outcome.until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`;
  }
}

function LiveTurn({ live }: { live: Live }) {
  const tools = live.steps.filter((s): s is Extract<Step, { kind: "tool" }> => s.kind === "tool");
  return (
    <div className="row bot" aria-live="polite">
      {tools.length > 0 && (
        <details className="steps">
          <summary>
            {tools.at(-1)!.name} {tools.at(-1)!.summary}
            <span className="muted"> · {tools.length} {tools.length === 1 ? "step" : "steps"}</span>
          </summary>
          <ol>
            {tools.map((s, i) => (
              <li key={i}>
                <strong>{s.name}</strong> {s.summary}
              </li>
            ))}
          </ol>
        </details>
      )}
      <div className="bubble bot">
        {live.draft ? (
          <Markdown remarkPlugins={[remarkGfm]}>{live.draft}</Markdown>
        ) : (
          <span className="typing" aria-label="Working">
            <i />
            <i />
            <i />
          </span>
        )}
      </div>
    </div>
  );
}

function Composer({ offline, busy, onSend, onStop }: { offline: boolean; busy: boolean; onSend: (text: string) => void; onStop: () => void }) {
  const [text, setText] = useState("");
  const area = useRef<HTMLTextAreaElement>(null);
  const touch = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  function submit() {
    const body = text.trim();
    if (!body || offline) return;
    onSend(body);
    setText("");
  }

  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <textarea
        ref={area}
        rows={1}
        value={text}
        disabled={offline}
        placeholder={offline ? "Offline. Reconnecting…" : "Message"}
        aria-label="Message"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !touch && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
      />
      {busy && (
        <button type="button" className="stop" onClick={onStop} aria-label="Stop">
          ■
        </button>
      )}
      <button className="send" disabled={offline || !text.trim()} aria-label="Send">
        ↑
      </button>
    </form>
  );
}
