import {
  AlertCircleIcon, ArrowLeft01Icon, ArrowRight01Icon, BubbleChatQuestionIcon, CheckmarkCircle02Icon,
  GitPullRequestIcon, InboxCheckIcon, Notification01Icon, TaskDone01Icon, TickDouble01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";
import { type BotView, type InboxItem, type InboxPage, needsOwner } from "../../src/clientwire";
import { inboxPage } from "./api";
import { BotFace } from "./ui/avatar";
import { Button, IconButton } from "./ui/button";
import { cx } from "./ui/cx";
import { Icon } from "./ui/icon";
import { RowIcon } from "./ui/panel";
import { Spinner } from "./ui/spinner";

const sources = {
  finished: { icon: TaskDone01Icon, label: "Finished" },
  routine: { kind: "routine", label: "Routine" },
  trigger: { kind: "trigger", label: "Trigger" },
  question: { icon: BubbleChatQuestionIcon, label: "Question" },
  review: { icon: GitPullRequestIcon, label: "Review requested" },
  pull: { icon: GitPullRequestIcon, label: "Pull request" },
  approval: { icon: CheckmarkCircle02Icon, label: "Approval needed" },
  connection: { icon: CheckmarkCircle02Icon, label: "Connection request" },
  alert: { icon: Notification01Icon, label: "Alert" },
  notice: { icon: Notification01Icon, label: "Notification" },
  error: { icon: AlertCircleIcon, label: "Run failed" },
  native: { icon: AlertCircleIcon, label: "Native interaction" },
} as const;

interface InboxProps {
  bots: BotView[];
  unread: number;
  needs: number;
  revision: number;
  offline: boolean;
  onBack: () => void;
  onRead: (id: number, through: boolean) => void;
  onOpen: (item: InboxItem) => void;
}

export function Inbox(props: InboxProps) {
  const [actions, setActions] = useState(props.needs > 0);
  return (
    <section aria-labelledby="inbox-title" className="h-full overflow-y-auto overscroll-contain bg-white font-sans text-14 text-ink antialiased">
      <div className="mx-auto w-full max-w-180 px-5 pt-[calc(--spacing(5)+var(--inset-top))] pb-[calc(--spacing(10)+env(safe-area-inset-bottom))] md:px-8 md:pt-11">
        <header className="flex items-center gap-2">
          <IconButton icon={ArrowLeft01Icon} label="Back" onClick={props.onBack} className="-ml-1.5 md:hidden" />
          <h2 id="inbox-title" className="m-0 text-24 font-semibold tracking-[-0.025em]">Inbox</h2>
        </header>
        <InboxList key={String(actions)} {...props} actions={actions} onFilter={setActions} />
      </div>
    </section>
  );
}

function InboxList({ bots, revision, offline, unread, onRead, onOpen, actions, onFilter }: InboxProps & {
  actions: boolean;
  onFilter: (actions: boolean) => void;
}) {
  const [page, setPage] = useState<InboxPage>();
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [cursor, setCursor] = useState<{ before: number; revision: number }>();
  const before = cursor?.revision === revision ? cursor?.before : undefined;
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (offline) {
      setCursor(undefined);
      return;
    }
    let active = true;
    setError(false);
    setBusy(true);
    inboxPage(actions, before).then(
      result => {
        if (!active) return;
        setPage(current => before && current ? { items: [...current.items, ...result.items], more: result.more } : result);
      },
      () => { if (active) setError(true); },
    ).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [revision, offline, actions, before, retry]);

  // Marked here at once: the server's answer comes a moment later and says the same.
  const [cleared, setCleared] = useState<number[]>([]);
  function readAll(through: number) {
    setCleared(page!.items.filter((item) => !item.read && !needsOwner({ ...item, read: true })).map((item) => item.id));
    setPage({ ...page!, items: page!.items.map((item) => (item.id <= through ? { ...item, read: true } : item)) });
    onRead(through, true);
  }

  const latest = page?.items[0]?.id;
  const byId = new Map(bots.map(bot => [bot.id, bot]));
  return (
    <>
      <div className="mt-4 mb-2 flex items-center justify-between gap-2">
        <div className="flex gap-1" role="group" aria-label="Filter inbox">
          {[false, true].map(pending => (
            <Button key={String(pending)} variant="ghost" size="sm" aria-pressed={actions === pending}
              className="px-2.5 aria-pressed:bg-subtle aria-pressed:text-ink" onClick={() => onFilter(pending)}>{pending ? "Needs you" : "All"}</Button>
          ))}
        </div>
        {!actions && latest && unread > 0 ? (
          <Button variant="ghost" size="sm" icon={TickDouble01Icon} disabled={offline || busy} onClick={() => readAll(latest)}
            className="gap-1.5 px-1.5 text-12 text-ink-3">Mark all as read</Button>
        ) : null}
      </div>
      <div className="border-0 border-t border-solid border-line">
        {offline ? <p role="status" className="my-5 text-center text-14 text-ink-3">Reconnect to open your inbox.</p>
          : !page && !error ? <div className="grid h-40 place-items-center"><Spinner size={20} /></div> : null}
        {page && page.items.length === 0 && !offline && (
          <div className="flex flex-col items-center gap-2 px-4 py-20 text-center">
            <Icon icon={InboxCheckIcon} size={32} className="mb-2 text-ink-3" />
            <h3 className="m-0 text-15 font-medium">{actions ? "Nothing needs your attention" : "Your inbox is empty"}</h3>
            <p className="m-0 max-w-80 text-14 leading-relaxed text-ink-3">
              {actions ? "Questions and requests will appear here." : "You’ll find finished work, automation results, questions and requests here."}
            </p>
          </div>
        )}
        <ol className="m-0 list-none p-0">
          {page?.items.map(item => <InboxRow key={item.id} item={item} bot={byId.get(item.bot)} disabled={offline} place={cleared.indexOf(item.id)} onOpen={onOpen} />)}
        </ol>
        {error && !offline ? (
          <div role="alert" className="my-5 flex items-center justify-center gap-2 text-14 text-ink-2">
            Couldn’t load your inbox.
            <Button size="sm" onClick={() => setRetry(retry + 1)}>Try again</Button>
          </div>
        ) : page?.more && !offline ? (
          <Button variant="ghost" className="mx-auto mt-4 flex" loading={busy} onClick={() => setCursor({ before: page.items.at(-1)!.id, revision })}>Show more</Button>
        ) : null}
      </div>
    </>
  );
}

/** Dots cleared together leave one after another, up to this many apart. */
const WAVE_ROWS = 10;
const WAVE_MS = 30;

function InboxRow({ item, bot, disabled, place, onOpen }: { item: InboxItem; bot?: BotView; disabled: boolean; /** Its place among the rows just cleared; below 0 for none. */ place: number; onOpen: InboxProps["onOpen"] }) {
  const source = sources[item.kind];
  const needsYou = needsOwner(item);
  const marked = needsYou || !item.read;
  const [wasAttn, setWasAttn] = useState(needsYou);
  if (marked && wasAttn !== needsYou) setWasAttn(needsYou);
  const date = new Date(item.at);
  const today = new Date();
  const time = date.toDateString() === today.toDateString()
    ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString([], { month: "short", day: "numeric", ...(today.getFullYear() !== date.getFullYear() && { year: "numeric" }) });
  return (
    <li className="border-0 border-b border-solid border-line">
      <button type="button" disabled={disabled} onClick={() => onOpen(item)}
        className="group -mx-2 flex w-[calc(100%+1rem)] cursor-pointer items-start gap-3 rounded-md border-0 bg-transparent px-2 py-4 text-left font-sans outline-none hover:bg-canvas focus-visible:shadow-focus disabled:cursor-default">
        <span className={cx("relative mt-0.5 grid size-8 shrink-0 place-items-center rounded-md", !("kind" in source) && "bg-subtle")}>
          {"kind" in source ? <RowIcon kind={source.kind} /> : <Icon icon={source.icon} size={17} className={item.kind === "error" ? "text-bad" : "text-ink-2"} />}
          <span
            role={marked ? "img" : undefined}
            aria-label={marked ? (needsYou ? "Needs you" : "Unread") : undefined}
            aria-hidden={!marked}
            style={{ transitionDelay: `${Math.max(0, Math.min(place, WAVE_ROWS)) * WAVE_MS}ms` }}
            className={cx("absolute -top-px -right-px size-2 rounded-full ring-2 ring-white transition-[scale,opacity] duration-120 motion-reduce:transition-opacity", wasAttn ? "bg-attn" : "bg-ok", !marked && "scale-0 opacity-0")}
          />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2 text-12 text-ink-3">
            <span className={cx("min-w-0 flex-1 truncate text-14 text-ink", item.read ? "font-medium" : "font-semibold")}>{item.title || source.label}</span>
            <time dateTime={date.toISOString()} title={date.toLocaleString()} className="shrink-0">{time}</time>
            <Icon icon={ArrowRight01Icon} size={14} className="text-ink-3 group-hover:text-ink" />
          </span>
          <span className="mt-1 line-clamp-3 text-13 leading-relaxed whitespace-pre-line text-ink-2 [overflow-wrap:anywhere]">{item.summary}</span>
          <span className="mt-2 flex items-center gap-1.5 text-12 text-ink-3">
            {bot && <span className="grid size-4 shrink-0 place-items-center rounded-sm"><BotFace seed={bot.avatarSeed} image={bot.avatar} variant="icon" /></span>}
            <span className="truncate">{bot?.name ?? item.bot}</span>
            <span aria-hidden="true">·</span>
            <span className="shrink-0">{source.label}</span>
          </span>
        </span>
      </button>
    </li>
  );
}
