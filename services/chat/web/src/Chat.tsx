import { Suspense, lazy, useEffect, useLayoutEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { type AttachmentRef, type BotView, type CardView, type Catalogs, type Command, type MessageView, type Outcome, type ProcessStep, type TabView, BOT_NAME_LIMIT, TAB_TITLE_LIMIT, attachmentProblem } from "../../src/clientwire";
import { leadingCommand, suggest } from "./commands";
import type { HarnessId } from "../../src/wire";
import { ModelPicker } from "./ModelPicker";

const TerminalView = lazy(() => import("./Terminal").then((m) => ({ default: m.TerminalView })));
import { effortLabel, modelCommand, modelName } from "./models";
import { botInfo, decideCard, decideChange, explain, undoChange } from "./api";
import type { ActionView, ManualSkill } from "../../src/abilities";
import type { LinkState } from "./socket";
import { Process } from "./Process";
import type { Live, Mark, Pending } from "./store";
import { type Upload, attachmentUrl, fileSize, newUpload, uploadFile } from "./uploads";

/** Turns of this many of a bot's tabs run at once; the Desk holds the rest. */
const RUNNING_TABS = 4;

interface Props {
  bot: BotView;
  tab: TabView;
  /** The bot's open tabs, each with what its mark in the tab bar says. */
  tabs: { tab: TabView; mark: Mark }[];
  closed: TabView[];
  /** How many of the bot's tabs run now. */
  running: number;
  commands: Command[];
  /** Moves whenever the bot's settings change, so its abilities' actions are read again. */
  infoSeq: number | undefined;
  /** The models each agent on the bot's machine offers; an agent's are missing until it said. */
  catalogs: Catalogs;
  messages: MessageView[];
  pending: Pending[];
  live: Live | null;
  link: LinkState;
  complete: boolean;
  onBack: () => void;
  info: boolean;
  onInfo: () => void;
  onTab: (id: string) => void;
  onNewTab: () => void;
  onRename: (title: string) => void;
  onClose: () => void;
  onReopen: (tab: TabView) => void;
  onModel: (model: string, effort: string | null, harness: HarnessId) => void;
  /** Open the tab's conversation in a terminal, or bring it back to the chat. */
  onView: (view: "chat" | "terminal") => void;
  /** Why the terminal did not open, until dismissed. */
  notice: string | null;
  onNotice: () => void;
  onSend: (text: string, attachments: AttachmentRef[]) => void;
  onResend: (pending: Pending) => void;
  onStop: () => void;
  onFresh: () => void;
  onRetry: () => void;
  onRenameBot: (name: string) => void;
  onDelete: () => void;
  onOlder: () => Promise<void>;
}

export function Chat(props: Props) {
  const { bot, tab, messages, pending, live, link } = props;
  const models = props.catalogs[tab.harness] ?? [];
  const scroller = useRef<HTMLDivElement>(null);
  const top = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const busy = live !== null;
  const terminal = tab.view === "terminal" && !!tab.ticket;
  const actions = useAbilityActions(bot.id, props.infoSeq);
  const [menu, setMenu] = useState(false);
  const tabBar = useRef<HTMLElement>(null);
  useEffect(() => {
    tabBar.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [tab.id, props.tabs.length]);
  const confirm = useRef<HTMLDialogElement>(null);
  const renaming = useRef<HTMLDialogElement>(null);
  const reopening = useRef<HTMLDialogElement>(null);
  const naming = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState("");
  const [name, setName] = useState("");
  const [picking, setPicking] = useState(false);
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
              : bot.paused
                ? "Paused"
                : "Asleep"
            : live.turn.state === "started"
              ? "Working…"
              : live.turn.state === "queued" && props.running >= RUNNING_TABS
                ? `Waiting: ${props.running} tabs are running`
                : bot.paused && !bot.online
                ? "Paused"
                : bot.waiting !== undefined && !bot.online
                ? bot.waiting === 1
                  ? "Waiting for your other bot"
                  : `Waiting for ${bot.waiting} other bots`
                : bot.online
                ? "Starting…"
                : "Waking…";
  const waitsPaused = busy && bot.paused && !bot.online && live.turn.state === "queued";
  const working = (busy && !waitsPaused) || bot.state === "making" || bot.state === "deleting";

  /** `/model` and `/effort` act here, as in Claude Code, so the Desk knows the model the tab runs on. */
  function command(text: string): boolean {
    const asked = modelCommand(text, models, tab, bot.efforts);
    if (asked === null) return false;
    if (asked.kind === "pick") setPicking(true);
    else props.onModel(asked.model, asked.effort, tab.harness);
    return true;
  }

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stuck.current) el.scrollTop = el.scrollHeight;
  });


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
          <p className={`status${working ? " busy" : bot.state === "failed" || waitsPaused ? " warn" : ""}`}>{status}</p>
        </div>
        <button className="quiet model-pick" aria-label={`Model: ${modelName(models, tab.model)}${tab.effort ? `, ${effortLabel(tab.effort)} effort` : ""}`} onClick={() => setPicking(true)} disabled={link !== "open"}>
          <span className="model-pick-name">{modelName(models, tab.model)}</span>
          {tab.effort && <span className="model-pick-effort">{effortLabel(tab.effort)}</span>}
          <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
            <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <button
          className={`quiet icon${tab.view === "terminal" ? " on" : ""}`}
          aria-label={tab.view === "terminal" ? "Back to chat" : "Open in terminal"}
          aria-pressed={tab.view === "terminal"}
          title={tab.view === "terminal" ? "Back to chat" : "Open in terminal"}
          onClick={() => props.onView(tab.view === "terminal" ? "chat" : "terminal")}
          disabled={link !== "open" || bot.state !== "ready" || tab.view === "returning" || (tab.view !== "terminal" && busy)}
        >
          <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
            <rect x="2.75" y="3.75" width="14.5" height="12.5" rx="2.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="m6 8 2.5 2L6 12M10.5 12.5h3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <button className="quiet icon" aria-label="New tab" title="New tab" onClick={props.onNewTab} disabled={link !== "open" || bot.state === "deleting"}>
          <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
            <rect x="2.75" y="4.75" width="14.5" height="11.5" rx="2.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M10 7.75v5.5M7.25 10.5h5.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </button>
        <button className={`quiet icon${props.info ? " on" : ""}`} aria-label="Bot info" aria-pressed={props.info} title="Bot info" onClick={props.onInfo}>
          <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
            <circle cx="10" cy="10" r="7.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M10 9v4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            <circle cx="10" cy="6.4" r="0.95" fill="currentColor" />
          </svg>
        </button>
        <div className="menu-anchor">
          <button className="quiet more" aria-label="More" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(!menu)}>
            ⋯
          </button>
          {menu && (
            <div className="menu" role="menu" onClick={() => setMenu(false)}>
              <button role="menuitem" onClick={props.onFresh} disabled={busy || bot.state !== "ready"}>
                New conversation
              </button>
              {!tab.main && (
                <button
                  role="menuitem"
                  onClick={() => {
                    setTitle(tab.title);
                    renaming.current?.showModal();
                  }}
                >
                  Rename tab
                </button>
              )}
              {props.tabs.length > 1 && (
                <button role="menuitem" onClick={props.onClose} disabled={link !== "open"}>
                  Close tab
                </button>
              )}
              {props.closed.length > 0 && (
                <button role="menuitem" onClick={() => reopening.current?.showModal()}>
                  Closed tabs
                </button>
              )}
              <button
                role="menuitem"
                onClick={() => {
                  setName(bot.name);
                  naming.current?.showModal();
                }}
                disabled={link !== "open" || bot.state === "deleting"}
              >
                Rename bot
              </button>
              <button role="menuitem" className="danger" onClick={() => confirm.current?.showModal()} disabled={bot.state === "deleting"}>
                Delete bot
              </button>
            </div>
          )}
        </div>
      </header>
      {props.tabs.length > 1 && (
        <nav ref={tabBar} className="tab-bar" role="tablist" aria-label="Tabs">
          {props.tabs.map(({ tab: t, mark }) => (
            <button
              key={t.id}
              role="tab"
              aria-selected={t.id === tab.id}
              className={`tab${t.id === tab.id ? " selected" : ""}`}
              onClick={() => t.id !== tab.id && props.onTab(t.id)}
              title={tabName(t)}
            >
              {t.automation && t.openedBy === "rule" ? (
                <svg className="tab-routine" viewBox="0 0 16 16" width="12" height="12" aria-label="Opened by a rule">
                  <path d="M9 1.75 3.5 9h4l-1 5.25L12.5 7h-4z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
                </svg>
              ) : t.automation ? (
                <svg className="tab-routine" viewBox="0 0 16 16" width="12" height="12" aria-label="Opened by a routine">
                  <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
                  <path d="M8 4.5V8l2.25 1.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
              ) : null}
              <span className="tab-name">{tabName(t)}</span>
              {mark && <span className={`tab-mark ${mark}`} aria-label={MARK_LABEL[mark]} />}
            </button>
          ))}
        </nav>
      )}
      {menu && <div className="menu-scrim" onClick={() => setMenu(false)} />}
      <ModelPicker
        open={picking}
        catalogs={props.catalogs}
        harness={tab.harness}
        harnesses={bot.harnesses ?? ["claude"]}
        botHarness={bot.harness ?? "claude"}
        running={tab.running}
        model={tab.model}
        effort={tab.effort}
        efforts={bot.efforts}
        onPick={props.onModel}
        onClose={() => setPicking(false)}
      />
      <dialog ref={renaming} className="confirm" aria-labelledby="rename-title">
        <form
          method="dialog"
          onSubmit={() => {
            if (title.trim()) props.onRename(title.trim());
          }}
        >
          <h3 id="rename-title">Rename tab</h3>
          <input className="field" value={title} maxLength={TAB_TITLE_LIMIT} onChange={(e) => setTitle(e.target.value)} aria-label="Tab name" autoFocus />
          <div className="confirm-actions">
            <button type="button" className="quiet" onClick={() => renaming.current?.close()}>
              Cancel
            </button>
            <button className="primary" disabled={!title.trim()}>
              Rename
            </button>
          </div>
        </form>
      </dialog>
      <dialog ref={naming} className="confirm" aria-labelledby="name-title">
        <form
          method="dialog"
          onSubmit={() => {
            if (name.trim() && name.trim() !== bot.name) props.onRenameBot(name.trim());
          }}
        >
          <h3 id="name-title">Rename bot</h3>
          <input className="field" value={name} maxLength={BOT_NAME_LIMIT} onChange={(e) => setName(e.target.value)} aria-label="Bot name" autoFocus />
          <div className="confirm-actions">
            <button type="button" className="quiet" onClick={() => naming.current?.close()}>
              Cancel
            </button>
            <button className="primary" disabled={!name.trim()}>
              Rename
            </button>
          </div>
        </form>
      </dialog>
      <dialog ref={reopening} className="confirm closed-tabs" aria-labelledby="closed-title">
        <h3 id="closed-title">Closed tabs</h3>
        <ul>
          {props.closed.map((t) => (
            <li key={t.id}>
              <span className="closed-text">
                <span className="closed-name">{tabName(t)}</span>
                <span className="closed-at muted">Closed {ago(t.closedAt!)}</span>
              </span>
              <button
                className="quiet strong"
                onClick={() => {
                  reopening.current?.close();
                  props.onReopen(t);
                }}
                disabled={link !== "open"}
              >
                Reopen
              </button>
            </li>
          ))}
        </ul>
        <form method="dialog" className="confirm-actions">
          <button className="quiet">Done</button>
        </form>
      </dialog>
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
        hidden={terminal}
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
        {messages.length === 0 && pending.length === 0 && !busy && (
          <p className="muted center">{tab.main ? `Say hello to ${bot.name}.` : `A new line of work for ${bot.name}.`}</p>
        )}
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
        {live && !waitsPaused && <LiveTurn live={live} />}
      </div>
      {bot.state === "failed" && (
        <div className="banner setup-failed">
          <span>Its computer could not be set up.</span>
          <button className="quiet" onClick={props.onRetry}>
            Try again
          </button>
        </div>
      )}
      {terminal && (
        <Suspense fallback={<div className="terminal-view" />}>
          <TerminalView ticket={tab.ticket!} harness={tab.harness} onBack={() => props.onView("chat")} />
        </Suspense>
      )}
      {tab.view === "returning" && <p className="banner hint returning">Bringing what was said in the terminal into the chat…</p>}
      {props.notice && (
        <div className="banner notice" role="status">
          <span>{props.notice}</span>
          <button className="quiet" onClick={props.onNotice}>
            OK
          </button>
        </div>
      )}
      {!terminal && <Composer bot={bot.id} draft={tab.id} commands={props.commands} actions={actions} onCommand={command} offline={link !== "open" || bot.state === "deleting"} busy={busy} onSend={props.onSend} onStop={props.onStop} />}
    </section>
  );
}

const MARK_LABEL: Record<NonNullable<Mark>, string> = {
  question: "Asks you something",
  running: "Working",
  queued: "Waiting to run",
  unread: "New reply",
};

/** How long ago `at` was, as a person says it. */
function ago(at: number): string {
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(at).toLocaleDateString([], { month: "short", day: "numeric" });
}

function tabName(tab: TabView): string {
  return tab.main ? "Main" : tab.title || "New tab";
}

function Message({ message, onAnswer }: { message: MessageView; onAnswer: (text: string) => void }) {
  if (message.role === "divider") return <p className="divider">New conversation</p>;
  if (message.role === "note") return <p className="note">{message.text}</p>;
  if (message.role === "card" && message.card) return message.card.kind === "question" ? <Question card={message.card} onAnswer={onAnswer} /> : <Card card={message.card} bot={message.bot} />;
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
      return outcome.lost ? "Interrupted: the bot's computer lost this message before it finished. Send it again if it still matters." : "Interrupted: the bot restarted before it finished.";
    case "in-terminal":
      return "This conversation is open in a terminal on the bot's computer. Close it there, or start a new conversation.";
    case "limited":
      return outcome.until === null ? "Usage limit reached." : `Usage limit reached; it resets at ${new Date(outcome.until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`;
  }
}

/** A running turn: what it said and did so far, the text streaming in last, all as narration. Only its final reply,
 * once the turn ends, takes a bubble, because until then no text is known to be the reply. */
function LiveTurn({ live }: { live: Live }) {
  const steps = withDraft(live.steps, live.draft);
  return (
    <div className="row bot" aria-live="polite">
      {steps.length > 0 && <Process turn={live.turn.id} process={{ steps, omitted: 0 }} live />}
      <span className="typing" aria-label="Working">
        <i />
        <i />
        <i />
      </span>
    </div>
  );
}

function withDraft(steps: ProcessStep[], draft: string): ProcessStep[] {
  if (!draft) return steps;
  const settled = steps.at(-1)?.kind === "text" ? steps.slice(0, -1) : steps;
  return [...settled, { kind: "text", text: draft }];
}

const CHOICES: Record<CardView["kind"], [string, string, string][]> = {
  ticket: [["approve", "Approve", "primary"], ["deny", "Deny", "quiet"]],
  grant: [["allow", "Allow", "primary"], ["decline", "Decline", "quiet"]],
  review: [],
  question: [],
  change: [["undo", "Undo", "quiet"]],
};

const PENDING_CHANGE: [string, string, string][] = [["allow", "Allow", "primary"], ["decline", "Decline", "quiet"]];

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

function Card({ card, bot }: { card: CardView; bot: string }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const open = card.state === "open";
  const choices = card.change?.pending ? PENDING_CHANGE : CHOICES[card.kind];

  async function choose(decision: string) {
    setBusy(decision);
    setProblem(null);
    try {
      if (card.change?.pending) await decideChange(bot, card.change.id, decision === "allow");
      else if (card.kind === "change" && card.change) await undoChange(bot, card.change.id);
      else await decideCard(card.id, decision);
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
      {open && choices.length > 0 && (
        <div className="card-actions">
          {choices.map(([decision, label, style]) => (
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

/** The actions of the abilities installed on `bot`, read again whenever its settings change. */
/** The composer's chips from the bot's installed abilities, and their manual skills, whose questions the composer asks. */
interface AbilityOffer {
  actions: ActionView[];
  skills: ManualSkill[];
}

function useAbilityActions(bot: string, seq: number | undefined): AbilityOffer {
  const [actions, setActions] = useState<AbilityOffer>({ actions: [], skills: [] });
  useEffect(() => {
    let live = true;
    botInfo(bot).then(
      (info) => {
        if (!live) return;
        const installed = (info.abilities ?? []).filter((a) => a.installed !== null);
        setActions({ actions: installed.flatMap((a) => a.actions.filter((x) => x.where.includes("composer"))), skills: installed.flatMap((a) => a.skills) });
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [bot, seq]);
  return actions;
}

/** What the owner typed in each tab and has not sent, kept while the app runs. */
const drafts = new Map<string, string>();

function Composer(props: {
  bot: string;
  /** The tab whose draft this is. */
  draft: string;
  commands: Command[];
  /** The installed abilities' actions, each offered while the composer is empty, and their manual skills. */
  actions: AbilityOffer;
  /** Acts on a message the chat handles itself, and says whether it did. */
  onCommand: (text: string) => boolean;
  offline: boolean;
  busy: boolean;
  onSend: (text: string, attachments: AttachmentRef[]) => void;
  onStop: () => void;
}) {
  const { offline, busy } = props;
  const [text, setText] = useState(() => drafts.get(props.draft) ?? "");
  const [question, setQuestion] = useState<string | null>(null);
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

  useEffect(() => {
    if (text) drafts.set(props.draft, text);
    else drafts.delete(props.draft);
  }, [props.draft, text]);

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
    if (uploads.length === 0 && props.onCommand(text.trim())) {
      setText("");
    setQuestion(null);
      return;
    }
    props.onSend(text.trim(), uploads.map((u) => u.ref!));
    setText("");
    setQuestion(null);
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
      {question !== null && text.startsWith("/") && <p className="composer-question">{question}</p>}
      {!offering && text === "" && uploads.length === 0 && props.actions.actions.length > 0 && (
        <div className="composer-actions" role="group" aria-label="Actions">
          {props.actions.actions.map((a) => (
            <button
              key={a.id}
              type="button"
              className="action-chip"
              disabled={offline}
              onClick={() => {
                const effect = a.do;
                if ("send" in effect) return props.onSend(effect.send, []);
                if ("open" in effect) return void window.open(effect.open, "_blank", "noopener");
                if ("skill" in effect) {
                  if (effect.input) return props.onSend(`/${effect.skill} ${effect.input}`, []);
                  setText(`/${effect.skill} `);
                  setQuestion(props.actions.skills.find((s) => s.name === effect.skill)?.ask ?? null);
                } else setText(effect.compose);
                area.current?.focus();
              }}
            >
              {a.label}
            </button>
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
              const chosen = offered[Math.min(active, offered.length - 1)]!;
              const complete = text === `/${chosen.name}`;
              if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !complete)) {
                e.preventDefault();
                pick(chosen);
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
