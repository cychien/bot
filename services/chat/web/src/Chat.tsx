import { useEffect, useLayoutEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { type AttachmentRef, type BotView, type CardView, type Command, type MessageView, type Outcome, attachmentProblem } from "../../src/clientwire";
import { leadingCommand, suggest } from "./commands";
import { decideCard, explain } from "./api";
import type { LinkState } from "./socket";
import { Process } from "./Process";
import type { Live, Pending } from "./store";
import { type Upload, attachmentUrl, fileSize, newUpload, uploadFile } from "./uploads";

interface Props {
  bot: BotView;
  commands: Command[];
  messages: MessageView[];
  pending: Pending[];
  live: Live | null;
  link: LinkState;
  complete: boolean;
  onBack: () => void;
  onSend: (text: string, attachments: AttachmentRef[]) => void;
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
    const el = scroller.current;
    if (!el) return;
    // An image that finishes loading grows the chat without a scroll event; load does not bubble, so listen in capture.
    const keepBottom = () => {
      if (stuck.current) el.scrollTop = el.scrollHeight;
    };
    el.addEventListener("load", keepBottom, true);
    return () => el.removeEventListener("load", keepBottom, true);
  }, []);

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
          <Message key={m.id} message={m} onAnswer={(text) => props.onSend(text, [])} />
        ))}
        {pending.map((p) => (
          <div key={p.clientId} className="row owner">
            <Attachments items={p.attachments} />
            {p.text && <div className={`bubble owner${p.failed ? " failed" : " sending"}`}>{p.text}</div>}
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
      <Composer bot={bot.id} commands={props.commands} offline={link !== "open" || bot.state === "deleting"} busy={busy} onSend={props.onSend} onStop={props.onStop} />
    </section>
  );
}

function Message({ message, onAnswer }: { message: MessageView; onAnswer: (text: string) => void }) {
  if (message.role === "divider") return <p className="divider">New conversation</p>;
  if (message.role === "note") return <p className="note">{message.text}</p>;
  if (message.role === "card" && message.card) return message.card.kind === "question" ? <Question card={message.card} onAnswer={onAnswer} /> : <Card card={message.card} />;
  if (message.role === "owner")
    return (
      <div className="row owner">
        <Attachments items={message.attachments} />
        {message.text && <div className="bubble owner">{<OwnerText text={message.text} />}</div>}
      </div>
    );
  const note = outcomeNote(message.outcome);
  return (
    <div className="row bot">
      {message.process && message.turn && <Process turn={message.turn} process={message.process} />}
      {message.text && (
        <div className="bubble bot">
          <Markdown remarkPlugins={[remarkGfm]}>{message.text}</Markdown>
        </div>
      )}
      {note && <p className={`meta${message.outcome?.kind === "done" ? "" : " warn"}`}>{note}</p>}
    </div>
  );
}

function OwnerText({ text }: { text: string }) {
  const c = leadingCommand(text);
  return c ? (
    <>
      <span className="command">{c.command}</span>
      {c.rest}
    </>
  ) : (
    <>{text}</>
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
  const steps = live.draft && live.steps.at(-1)?.kind === "text" ? live.steps.slice(0, -1) : live.steps;
  return (
    <div className="row bot" aria-live="polite">
      {steps.length > 0 && <Process turn={live.turn.id} process={{ steps, omitted: 0 }} live />}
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

const CHOICES: Record<CardView["kind"], [string, string, string][]> = {
  ticket: [["approve", "Approve", "primary"], ["deny", "Deny", "quiet"]],
  grant: [["allow", "Allow", "primary"], ["decline", "Decline", "quiet"]],
  review: [],
  question: [],
};

/** The bot's question: tap an option to answer with it, pick several and send them, or type an answer instead. */
function Question({ card, onAnswer }: { card: CardView; onAnswer: (text: string) => void }) {
  const [picked, setPicked] = useState<string[]>([]);
  const open = card.state === "open";
  const options = card.options ?? [];
  return (
    <article className={`card question${open ? "" : " settled"}`} aria-label="Question">
      <p className="card-detail">{card.detail}</p>
      {open && options.length > 0 && (
        <div className="card-options">
          {options.map((o) =>
            card.multi ? (
              <label key={o} className={`option${picked.includes(o) ? " picked" : ""}`}>
                <input type="checkbox" checked={picked.includes(o)} onChange={() => setPicked(picked.includes(o) ? picked.filter((x) => x !== o) : [...picked, o])} />
                {o}
              </label>
            ) : (
              <button key={o} className="option" onClick={() => onAnswer(o)}>
                {o}
              </button>
            ),
          )}
          {card.multi && (
            <button className="primary" disabled={picked.length === 0} onClick={() => onAnswer(picked.join(", "))}>
              Send
            </button>
          )}
        </div>
      )}
      {open && <p className="card-hint muted">{options.length ? "Or type your own answer." : "Type your answer below."}</p>}
      {card.outcome && <p className={`card-outcome ${card.state}`}>{card.outcome}</p>}
    </article>
  );
}

function Card({ card }: { card: CardView }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const open = card.state === "open";

  async function choose(decision: string) {
    setBusy(decision);
    setProblem(null);
    try {
      await decideCard(card.id, decision);
    } catch (error) {
      setProblem(explain(error));
    } finally {
      setBusy(null);
    }
  }

  return (
    <article className={`card ${card.kind}${open ? "" : " settled"}`} aria-label={card.title}>
      <h3>{card.title}</h3>
      <p className="card-detail">{card.detail}</p>
      {card.links.length > 0 && (
        <p className="card-links">
          {card.links.map((l) => (
            <a key={l.url} href={l.url} target="_blank" rel="noreferrer">
              {l.label}
            </a>
          ))}
        </p>
      )}
      {open && CHOICES[card.kind].length > 0 && (
        <div className="card-actions">
          {CHOICES[card.kind].map(([decision, label, style]) => (
            <button key={decision} className={style} disabled={busy !== null} onClick={() => choose(decision)}>
              {busy === decision ? "Sending…" : label}
            </button>
          ))}
        </div>
      )}
      {problem && <p className="card-problem">{problem}</p>}
      {card.outcome && <p className={`card-outcome ${card.state}`}>{card.outcome}</p>}
    </article>
  );
}

function Attachments({ items }: { items: AttachmentRef[] | undefined }) {
  if (!items?.length) return null;
  return (
    <div className="attachments">
      {items.map((a) =>
        /^image\/(png|jpeg|gif|webp)$/.test(a.mime) ? (
          <a key={a.key} className="thumb" href={attachmentUrl(a.key)} target="_blank" rel="noreferrer">
            <img src={attachmentUrl(a.key)} alt={a.name} loading="lazy" />
          </a>
        ) : (
          <a key={a.key} className="file" href={attachmentUrl(a.key)} download={a.name}>
            <FileIcon />
            <span className="file-name">{a.name}</span>
            <span className="file-size">{fileSize(a.size)}</span>
          </a>
        ),
      )}
    </div>
  );
}

function FileIcon() {
  return (
    <svg className="file-icon" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z M14 3v5h5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
    </svg>
  );
}

function Composer(props: {
  bot: string;
  commands: Command[];
  offline: boolean;
  busy: boolean;
  onSend: (text: string, attachments: AttachmentRef[]) => void;
  onStop: () => void;
}) {
  const { offline, busy } = props;
  const [text, setText] = useState("");
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const offered = dismissed === text ? null : suggest(props.commands, text);
  const offering = offered !== null && offered.length > 0;
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const touch = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
  const uploading = uploads.some((u) => u.ref === null && u.error === null);
  const ready = !offline && !uploading && uploads.every((u) => u.ref) && (text.trim() !== "" || uploads.length > 0);

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  useEffect(() => () => uploads.forEach((u) => u.preview && URL.revokeObjectURL(u.preview)), []);

  function patch(id: string, change: Partial<Upload>) {
    setUploads((all) => all.map((u) => (u.id === id ? { ...u, ...change } : u)));
  }

  function add(files: File[]) {
    if (files.length === 0) return;
    const why = attachmentProblem([...uploads.map((u) => u.file), ...files]);
    setProblem(why);
    if (why) return;
    const added = files.map(newUpload);
    setUploads((all) => [...all, ...added]);
    for (const u of added) {
      uploadFile(props.bot, u.file, (progress) => patch(u.id, { progress }))
        .then((ref) => patch(u.id, { ref, progress: 1 }))
        .catch((error: Error) => patch(u.id, { error: error.message }));
    }
  }

  function remove(u: Upload) {
    if (u.preview) URL.revokeObjectURL(u.preview);
    setUploads((all) => all.filter((x) => x.id !== u.id));
    setProblem(null);
  }

  function pick(command: Command) {
    setText(`/${command.name} `);
    setActive(0);
    area.current?.focus();
  }

  function submit() {
    if (!ready) return;
    props.onSend(text.trim(), uploads.map((u) => u.ref!));
    setText("");
    setUploads([]);
    setProblem(null);
  }

  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {(uploads.length > 0 || problem) && (
        <div className="tray">
          {problem && <p className="tray-problem">{problem}</p>}
          {uploads.map((u) => (
            <div key={u.id} className={`chip${u.error ? " failed" : ""}`} title={u.error ?? u.file.name}>
              {u.preview ? <img src={u.preview} alt="" /> : <FileIcon />}
              <span className="chip-text">
                <span className="file-name">{u.file.name}</span>
                <span className="file-size">{u.error ? "Not uploaded" : u.ref ? fileSize(u.file.size) : `${Math.round(u.progress * 100)}%`}</span>
              </span>
              {!u.ref && !u.error && <span className="chip-progress" style={{ width: `${u.progress * 100}%` }} />}
              <button type="button" className="chip-remove" aria-label={`Remove ${u.file.name}`} onClick={() => remove(u)}>
                ×
              </button>
            </div>
          ))}
        </div>
      )}
      {offering && (
        <ul className="commands" role="listbox" aria-label="Commands">
          {offered.map((c, i) => (
            <li key={c.name} role="option" aria-selected={!touch && i === active}>
              <button
                type="button"
                className={!touch && i === active ? "active" : ""}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(c)}
                ref={(el) => {
                  if (i === active) el?.scrollIntoView({ block: "nearest" });
                }}
              >
                <span className="command-name">/{c.name}</span>
                {c.description && <span className="command-description">{c.description}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="composer-row">
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            add([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
        <button type="button" className="attach" aria-label="Attach files" disabled={offline} onClick={() => picker.current?.click()}>
          <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
            <path
              d="M20.5 11.5 12.4 19.6a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        <textarea
          ref={area}
          rows={1}
          value={text}
          disabled={offline}
          placeholder={offline ? "Offline. Reconnecting…" : "Message"}
          aria-label="Message"
          onChange={(e) => {
            setText(e.target.value);
            setActive(0);
          }}
          onPaste={(e) => {
            const files = [...e.clipboardData.files];
            if (files.length) {
              e.preventDefault();
              add(files);
            }
          }}
          onKeyDown={(e) => {
            if (offering && !e.nativeEvent.isComposing) {
              const move = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
              if (move) {
                e.preventDefault();
                setActive((active + move + offered.length) % offered.length);
                return;
              }
              if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                e.preventDefault();
                pick(offered[Math.min(active, offered.length - 1)]!);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setDismissed(text);
                return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey && !touch && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
        {busy && (
          <button type="button" className="stop" onClick={props.onStop} aria-label="Stop">
            ■
          </button>
        )}
        <button className="send" disabled={!ready} aria-label="Send">
          ↑
        </button>
      </div>
    </form>
  );
}
