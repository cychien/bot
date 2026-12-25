import {
  AlertCircleIcon, ArrowRight01Icon, BubbleChatQuestionIcon, CheckmarkCircle02Icon,
  GitPullRequestIcon, InboxCheckIcon, Notification01Icon, TaskDone01Icon, TickDouble01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";
import { type BotView, dismissible, type InboxItem, type InboxPage, needsOwner } from "../../src/clientwire";
import { inboxPage } from "./api";
import { BotFace } from "./ui/avatar";
import { Button } from "./ui/button";
import { cx } from "./ui/cx";
import { Icon } from "./ui/icon";
import { CLOSE_MS, SmoothHeight } from "./ui/motion";
import { Page } from "./ui/page";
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
  blocked: { icon: AlertCircleIcon, label: "Waiting for you" },
  native: { icon: AlertCircleIcon, label: "Native interaction" },
} as const;

interface InboxProps {
  bots: BotView[];
  unread: number;
  needs: number;
  revision: number;
  offline: boolean;
  onReadAll: (through: number) => void;
  onDismiss: (id: number) => void;
  onOpen: (item: InboxItem) => void;
}

export function Inbox(props: InboxProps) {
  const [actions, setActions] = useState(props.needs > 0);
  return (
    <Page title="Inbox">
      <InboxList key={String(actions)} {...props} actions={actions} onFilter={setActions} />
    </Page>
  );
}

async function firstPages(actions: boolean, count: number): Promise<InboxPage> {
  const all: InboxPage = { items: [], more: true };
  for (let page = 0; page < count && all.more; page++) {
    const { items, more } = await inboxPage(actions, all.items.at(-1)?.id);
    all.items.push(...items);
    all.more = more;
  }
  return all;
}

/** The items in their order, with the ones that just left still in place until they have folded away. */
function useLeaving(items: InboxItem[]): { item: InboxItem; gone: boolean }[] {
  const [last, setLast] = useState(items);
  const [left, setLeft] = useState<InboxItem[]>([]);
  if (items !== last) {
    const here = new Set(items.map((item) => item.id));
    setLast(items);
    setLeft([...left, ...last].filter((item) => !here.has(item.id)));
  }
  useEffect(() => {
    if (!left.length) return;
    const timer = window.setTimeout(() => setLeft([]), CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, [left]);
  return [...items.map((item) => ({ item, gone: false })), ...left.map((item) => ({ item, gone: true }))].sort((a, b) => b.item.id - a.item.id);
}

const NONE: InboxItem[] = [];

function InboxList({ bots, revision, offline, unread, onReadAll, onDismiss, onOpen, actions, onFilter }: InboxProps & {
  actions: boolean;
  onFilter: (actions: boolean) => void;
}) {
  const [page, setPage] = useState<InboxPage>();
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [pages, setPages] = useState(1);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (offline) return;
    let active = true;
    setError(false);
    setBusy(true);
    firstPages(actions, pages).then(
      result => { if (active) setPage(result); },
      () => { if (active) setError(true); },
    ).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [revision, offline, actions, pages, retry]);

  // Both show here at once: the server's answer comes a moment later and says the same.
  const [cleared, setCleared] = useState<number[]>([]);
  function readAll(through: number) {
    setCleared(page!.items.filter((item) => !item.read && !needsOwner(item.kind)).map((item) => item.id));
    setPage({ ...page!, items: page!.items.map((item) => ({ ...item, read: true })) });
    onReadAll(through);
  }
  function dismiss(id: number) {
    setPage({ ...page!, items: page!.items.filter((item) => item.id !== id) });
    onDismiss(id);
  }

  const rows = useLeaving(page?.items ?? NONE);
  const latest = page?.items[0]?.id;
  const byId = new Map(bots.map(bot => [bot.id, bot]));
  return (
    <>
      <div className="mb-2 flex items-center justify-between gap-2 md:-mt-3">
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
        {page && rows.length === 0 && !offline && (
          <div className="flex flex-col items-center gap-2 px-4 py-20 text-center">
            <Icon icon={InboxCheckIcon} size={32} className="mb-2 text-ink-3" />
            <h3 className="m-0 text-15 font-medium">{actions ? "Nothing is waiting for you" : "Your inbox is empty"}</h3>
            <p className="m-0 max-w-80 text-14 leading-relaxed text-ink-3">
              {actions ? "Questions, requests and anything else that keeps a bot from going on will appear here." : "Finished work, automation results and anything a bot needs from you will appear here."}
            </p>
          </div>
        )}
        <ol className="m-0 list-none p-0">
          {rows.map(({ item, gone }) => (
            <InboxRow key={item.id} item={item} bot={byId.get(item.bot)} disabled={offline || gone} gone={gone} place={cleared.indexOf(item.id)}
              onOpen={onOpen} onDismiss={dismiss} />
          ))}
        </ol>
        {error && !offline ? (
          <div role="alert" className="my-5 flex items-center justify-center gap-2 text-14 text-ink-2">
            Couldn’t load your inbox.
            <Button size="sm" onClick={() => setRetry(retry + 1)}>Try again</Button>
          </div>
        ) : page?.more && !offline ? (
          <div className="mt-4 text-center">
            <Button variant="ghost" loading={busy} onClick={() => setPages(pages + 1)}>Show more</Button>
          </div>
        ) : null}
      </div>
    </>
  );
}

/** Dots cleared together leave one after another, up to this many apart. */
const WAVE_ROWS = 10;
const WAVE_MS = 30;

function InboxRow({ item, bot, disabled, gone, place, onOpen, onDismiss }: {
  item: InboxItem;
  bot?: BotView;
  disabled: boolean;
  gone: boolean;
  /** Its place among the rows just cleared; below 0 for none. */
  place: number;
} & Pick<InboxProps, "onOpen" | "onDismiss">) {
  // A server newer than this page may send a kind that it does not know.
  const source = sources[item.kind] ?? sources.notice;
  const needsYou = needsOwner(item.kind);
  const marked = needsYou || !item.read;
  const date = new Date(item.at);
  const today = new Date();
  const time = date.toDateString() === today.toDateString()
    ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString([], { month: "short", day: "numeric", ...(today.getFullYear() !== date.getFullYear() && { year: "numeric" }) });
  return (
    <li>
      <SmoothHeight open={!gone}>
      <div className={cx("relative border-0 border-b border-solid border-line transition-opacity duration-150", gone && "opacity-0")}>
      <button type="button" disabled={disabled} onClick={() => onOpen(item)}
        className="group -mx-2 flex w-[calc(100%+1rem)] cursor-pointer items-start gap-3 rounded-md border-0 bg-transparent px-2 py-4 text-left font-sans outline-none hover:bg-canvas focus-visible:shadow-focus disabled:cursor-default">
        <span className={cx("relative mt-0.5 grid size-8 shrink-0 place-items-center rounded-md", !("kind" in source) && "bg-subtle")}>
          {"kind" in source ? <RowIcon kind={source.kind} /> : <Icon icon={source.icon} size={17} className={item.kind === "error" ? "text-bad" : "text-ink-2"} />}
          <span
            role={marked ? "img" : undefined}
            aria-label={marked ? (needsYou ? "Needs you" : "Unread") : undefined}
            aria-hidden={!marked}
            style={{ transitionDelay: `${Math.max(0, Math.min(place, WAVE_ROWS)) * WAVE_MS}ms` }}
            className={cx("absolute -top-px -right-px size-2 rounded-full ring-2 ring-white transition-[scale,opacity] duration-120 motion-reduce:transition-opacity", needsYou ? "bg-attn" : "bg-ok", !marked && "scale-0 opacity-0")}
          />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2 text-12 text-ink-3">
            <span className={cx("min-w-0 flex-1 truncate text-14 text-ink", marked ? "font-semibold" : "font-medium")}>{item.title || source.label}</span>
            <time dateTime={date.toISOString()} title={date.toLocaleString()} className="shrink-0">{time}</time>
            <Icon icon={ArrowRight01Icon} size={14} className="text-ink-3 group-hover:text-ink" />
          </span>
          <span className="mt-1 line-clamp-3 text-13 leading-relaxed whitespace-pre-line text-ink-2 [overflow-wrap:anywhere]">{item.summary}</span>
          <span className={cx("mt-2 flex items-center gap-1.5 text-12 text-ink-3", dismissible(item.kind) && "pr-20")}>
            {bot && <span className="grid size-4 shrink-0 place-items-center rounded-sm"><BotFace seed={bot.avatarSeed} image={bot.avatar} variant="icon" /></span>}
            <span className="truncate">{bot?.name ?? item.bot}</span>
            <span aria-hidden="true">·</span>
            <span className="shrink-0">{source.label}</span>
          </span>
        </span>
      </button>
      {dismissible(item.kind) && (
        <Button variant="ghost" size="sm" disabled={disabled} onClick={() => onDismiss(item.id)}
          className="absolute right-0 bottom-2.5 px-2 text-12 text-ink-3 pointer-coarse:bottom-1.5 pointer-coarse:px-2.5">Dismiss</Button>
      )}
      </div>
      </SmoothHeight>
    </li>
  );
}
