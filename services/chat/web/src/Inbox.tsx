import {
  AlertCircleIcon, ArrowRight01Icon, BubbleChatQuestionIcon, CheckCheckIcon, CheckIcon, CheckmarkCircle02Icon, Clock01Icon, FlashIcon,
  GitPullRequestIcon, InboxCheckIcon, Link01Icon, Notification01Icon, SecurityCheckIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";
import { type BotView, dismissible, type InboxItem, type InboxPage, needsOwner } from "../../src/clientwire";
import { moment, shortMoment } from "./ago";
import { seedOf } from "./botLook";
import { inboxPage } from "./api";
import { BotFace } from "./ui/avatar";
import { Button, IconButton } from "./ui/button";
import { cx } from "./ui/cx";
import { Icon } from "./ui/icon";
import { CLOSE_MS, SmoothHeight } from "./ui/motion";
import { Page } from "./ui/page";
import { Segments } from "./ui/segments";
import { Spinner } from "./ui/spinner";

const sources = {
  finished: { icon: CheckmarkCircle02Icon, label: "Finished" },
  routine: { icon: Clock01Icon, label: "Routine" },
  trigger: { icon: FlashIcon, label: "Trigger" },
  question: { icon: BubbleChatQuestionIcon, label: "Question" },
  review: { icon: GitPullRequestIcon, label: "Review requested" },
  pull: { icon: GitPullRequestIcon, label: "Pull request" },
  approval: { icon: SecurityCheckIcon, label: "Approval needed" },
  connection: { icon: Link01Icon, label: "Connection request" },
  alert: { icon: Notification01Icon, label: "Alert" },
  notice: { icon: Notification01Icon, label: "Notification" },
  error: { icon: AlertCircleIcon, label: "Run failed" },
  blocked: { icon: AlertCircleIcon, label: "Waiting for you" },
  native: { icon: AlertCircleIcon, label: "Native interaction" },
} as const;

interface InboxProps {
  bots: BotView[];
  revision: number;
  offline: boolean;
  onRead: (id: number, through: boolean) => void;
  onDismiss: (id: number) => void;
  onOpen: (item: InboxItem) => void;
}

export function Inbox(props: InboxProps) {
  const [actions, setActions] = useState(false);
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

function InboxList({ bots, revision, offline, onRead, onDismiss, onOpen, actions, onFilter }: InboxProps & {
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

  // These leave at once: the server's answer comes a moment later and says the same.
  function readAll(through: number) {
    setPage({ ...page!, items: page!.items.filter((item) => needsOwner(item.kind)) });
    onRead(through, true);
  }
  function clear(item: InboxItem) {
    setPage({ ...page!, items: page!.items.filter(({ id }) => id !== item.id) });
    if (needsOwner(item.kind)) onDismiss(item.id);
    else onRead(item.id, false);
  }

  const rows = useLeaving(page?.items ?? NONE);
  const latest = page?.items[0]?.id;
  const byId = new Map(bots.map(bot => [bot.id, bot]));
  return (
    <>
      <div className="mb-3 flex items-center justify-between gap-2 md:-mt-2">
        <Segments label="Filter inbox" value={actions} options={[[false, "All"], [true, "Needs you"]]} onPick={onFilter} />
        {latest && page!.items.some((item) => !needsOwner(item.kind)) ? (
          <Button variant="ghost" size="sm" icon={CheckCheckIcon} disabled={offline || busy} onClick={() => readAll(latest)}
            className="gap-1.5 px-1.5 text-12 text-ink-3">Mark all as read</Button>
        ) : null}
      </div>
      <div>
        {offline ? <p role="status" className="my-5 text-center text-14 text-ink-3">Reconnect to open your inbox.</p>
          : !page && !error ? <div className="grid h-40 place-items-center"><Spinner size={20} /></div> : null}
        {page && rows.length === 0 && !offline && (
          <div className="flex flex-col items-center gap-2 px-4 py-20 text-center">
            <Icon icon={InboxCheckIcon} size={32} className="mb-2 text-ink-3" />
            <h3 className="m-0 text-15 font-medium">{actions ? "Nothing is waiting for you" : "You’re all caught up"}</h3>
            <p className="m-0 max-w-80 text-14 leading-relaxed text-ink-3">
              {actions ? "Questions, requests and anything else that keeps a bot from going on will appear here." : "New results and anything a bot needs from you will appear here. What you’ve read stays in its chat."}
            </p>
          </div>
        )}
        <ol className="m-0 list-none p-0">
          {rows.map(({ item, gone }) => (
            <InboxRow key={item.id} item={item} bot={byId.get(item.bot)} disabled={offline || gone} gone={gone} onOpen={onOpen} onClear={clear} />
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

function InboxRow({ item, bot, disabled, gone, onOpen, onClear }: {
  item: InboxItem;
  bot?: BotView;
  disabled: boolean;
  gone: boolean;
  onOpen: (item: InboxItem) => void;
  onClear: (item: InboxItem) => void;
}) {
  // A server newer than this page may send a kind that it does not know.
  const source = sources[item.kind] ?? sources.notice;
  const needsYou = needsOwner(item.kind);
  const clears = !needsYou || dismissible(item.kind);
  // What keeps a bot from going on comes before the session it is about.
  const [headline, detail] = needsYou && item.summary ? [item.summary, item.title] : [item.title || source.label, item.summary];
  return (
    <li>
      <SmoothHeight open={!gone}>
      <div className={cx("relative border-0 border-b border-solid border-line py-1.5 transition-opacity duration-150 [li:last-child_&]:border-b-0", gone && "opacity-0")}>
      <button type="button" disabled={disabled} onClick={() => onOpen(item)}
        className="group -mx-3 flex w-[calc(100%+--spacing(6))] cursor-pointer items-start gap-3.5 rounded-lg border-0 bg-transparent px-3 py-3 text-left font-sans outline-none hover:bg-canvas focus-visible:shadow-focus disabled:cursor-default">
        <span className="relative grid size-9 shrink-0 place-items-center rounded-md max-md:size-10">
          {bot ? <BotFace seed={seedOf(bot)} image={bot.avatar} variant="icon" /> : <Icon icon={source.icon} size={20} className="text-ink-3" />}
          {needsYou && <span role="img" aria-label="Needs you" className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full bg-attn ring-2 ring-white" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2 text-12 text-ink-3">
            <span className="min-w-0 flex-1 truncate text-14 font-medium text-ink">{headline}</span>
            <time dateTime={new Date(item.at).toISOString()} title={moment(item.at, Date.now())} className="shrink-0">{shortMoment(item.at, Date.now())}</time>
            <Icon icon={ArrowRight01Icon} size={14} className="text-ink-3 group-hover:text-ink" />
          </span>
          <span className="mt-0.5 line-clamp-3 text-13 leading-relaxed whitespace-pre-line text-ink-2 [overflow-wrap:anywhere]">{detail}</span>
          <span className={cx("mt-1.5 flex items-center gap-1.25 text-12 text-ink-3", clears && (needsYou ? "pr-20" : "pr-10"))}>
            <Icon icon={source.icon} size={14} className={item.kind === "error" ? "text-bad" : undefined} />
            <span className="shrink-0">{source.label}</span>
            <span aria-hidden="true">·</span>
            <span className="truncate">{bot?.name ?? item.bot}</span>
          </span>
        </span>
      </button>
      {clears && (needsYou ? (
        <Button variant="ghost" size="sm" disabled={disabled} onClick={() => onClear(item)}
          className="absolute right-0 bottom-2.5 px-2 text-12 text-ink-3 pointer-coarse:bottom-1.5 pointer-coarse:px-2.5">Dismiss</Button>
      ) : (
        <IconButton icon={CheckIcon} label="Mark as read" iconSize={16} disabled={disabled} onClick={() => onClear(item)}
          className="absolute -right-1 bottom-3.75 pointer-coarse:-right-2.5 pointer-coarse:bottom-2.5" />
      ))}
      </div>
      </SmoothHeight>
    </li>
  );
}
