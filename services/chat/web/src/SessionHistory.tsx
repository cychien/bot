import { Autocomplete } from "@base-ui/react/autocomplete";
import { Tick02Icon } from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useRef, useState } from "react";
import type { SessionItem, TabView } from "../../src/clientwire";
import { ago, moment } from "./ago";
import { type Session, SessionIcon, tabName } from "./SessionMark";
import { useSessionPages } from "./sessionPages";
import { Button, IconButton } from "./ui/button";
import { cx } from "./ui/cx";
import { Dialog } from "./ui/dialog";
import { SearchInput } from "./ui/field";
import { isTouch } from "./ui/media";
import { Spinner } from "./ui/spinner";

interface Props {
  bot: string;
  offline: boolean;
  /** Whether the session has a tab on this device. */
  isOpen: (id: string) => boolean;
  sessionOf: (tab: TabView) => Session;
  onOpenSession: (tab: TabView, message?: number) => void;
  onReadSession: (tab: TabView) => void;
}

/** Every session of the bot, by when it was last used, found by its name or by anything said in it. */
export function SessionHistory({ open, onOpenChange, onOpenSession, ...list }: Props & { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="History" width={560}>
      <SessionList
        {...list}
        onOpenSession={(tab, message) => {
          onOpenChange(false);
          onOpenSession(tab, message);
        }}
      />
    </Dialog>
  );
}

const TYPING_MS = 250;

function useSettled(value: string): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), value ? TYPING_MS : 0);
    return () => clearTimeout(timer);
  }, [value]);
  return settled;
}

interface Day {
  value: string;
  items: SessionItem[];
}

function byDay(items: SessionItem[], now: number): Day[] {
  const today = new Date(now).setHours(0, 0, 0, 0);
  const yesterday = new Date(today).setDate(new Date(today).getDate() - 1);
  const days: Day[] = [{ value: "Today", items: [] }, { value: "Yesterday", items: [] }, { value: "Earlier", items: [] }];
  for (const item of items) {
    const at = item.tab.lastActivityAt;
    days[at >= today ? 0 : at >= yesterday ? 1 : 2]!.items.push(item);
  }
  return days.filter((day) => day.items.length > 0);
}

const STATUS = { needs: "Needs you", running: "Working", queued: "Waiting", unread: "New reply" };

function SessionList({ bot, offline, isOpen, sessionOf, onOpenSession, onReadSession }: Props) {
  const [query, setQuery] = useState("");
  const search = useSettled(query.trim());
  const { items, next, loading, failed, retry, more } = useSessionPages(bot, "history", search);
  const [now] = useState(() => Date.now());
  const [typing] = useState(() => !isTouch());
  const days = useMemo(() => byDay(items ?? [], now), [items, now]);
  const scroller = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    scroller.current?.scrollTo(0, 0);
  }, [search]);

  useEffect(() => {
    if (!next || loading || failed) return;
    const observer = new IntersectionObserver(([entry]) => entry?.isIntersecting && more(), { root: scroller.current, rootMargin: "400px" });
    observer.observe(end.current!);
    return () => observer.disconnect();
  }, [next, loading, failed]);

  const searching = query.trim() !== search || (loading && !next && items !== null);
  return (
    <Autocomplete.Root
      open
      inline
      items={days}
      filter={null}
      value={query}
      onValueChange={(value, { reason }) => reason !== "item-press" && setQuery(value)}
      itemToStringValue={({ tab }: SessionItem) => tabName(tab)}
      autoHighlight={typing && "always"}
      keepHighlight
    >
      <Autocomplete.Input render={<SearchInput trail={searching && <Spinner size={15} />} />} placeholder="Search sessions" aria-label="Search sessions" maxLength={200} autoFocus={typing} />
      <div ref={scroller} aria-busy={loading} className="-mx-2.5 h-[min(52dvh,460px)] scroll-py-1 overflow-y-auto overscroll-contain">
        <Autocomplete.List>
          {(day: Day) => (
            <Autocomplete.Group key={day.value} items={day.items} className="not-first:mt-2">
              <Autocomplete.GroupLabel className="px-2.5 pt-1 pb-1 text-12 font-medium text-ink-3">{day.value}</Autocomplete.GroupLabel>
              <Autocomplete.Collection>
                {(item: SessionItem) => {
                  const { tab, mark } = sessionOf(item.tab);
                  const shown = isOpen(tab.id);
                  const date = new Date(item.tab.lastActivityAt);
                  return (
                    <Autocomplete.Item
                      key={tab.id}
                      value={item}
                      disabled={offline && !shown}
                      onClick={() => onOpenSession(item.tab, item.message ?? undefined)}
                      className="flex cursor-pointer items-start gap-2.5 rounded-md px-2.5 py-2 outline-none select-none pointer-coarse:rounded-xl pointer-coarse:py-3 pointer-coarse:hover:bg-subtle data-disabled:cursor-default data-disabled:opacity-45 pointer-fine:data-highlighted:bg-subtle"
                    >
                      <span className="grid h-5 place-items-center"><SessionIcon mark={mark} /></span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-3 leading-5">
                          <span className="min-w-0 flex-1 truncate text-14 font-medium text-ink">{tabName(tab)}</span>
                          <time dateTime={date.toISOString()} title={moment(item.tab.lastActivityAt, now)} className={cx("shrink-0 text-12", mark === "needs" ? "font-medium text-attn" : mark === "unread" ? "text-ok-ink" : "text-ink-3")}>
                            {mark ? STATUS[mark] : shown ? "Open" : ago(item.tab.lastActivityAt, now)}
                          </time>
                        </span>
                        {item.line && <span className="mt-0.5 block truncate text-12 leading-4.5 text-ink-3">{item.line}</span>}
                      </span>
                      {mark === "unread" && (
                        <IconButton
                          icon={Tick02Icon}
                          label="Mark as read"
                          iconSize={16}
                          disabled={offline}
                          className="-mr-1 self-center pointer-coarse:-mr-2"
                          onClick={(event) => {
                            event.stopPropagation();
                            onReadSession(tab);
                          }}
                        />
                      )}
                    </Autocomplete.Item>
                  );
                }}
              </Autocomplete.Collection>
            </Autocomplete.Group>
          )}
        </Autocomplete.List>
        {failed ? (
          <div role="alert" className={cx("flex flex-col items-center gap-3 text-14 text-ink-2", days.length ? "py-5" : "py-16")}>
            {offline ? "You’re offline." : "Couldn’t load sessions."}
            <Button size="sm" onClick={retry}>Try again</Button>
          </div>
        ) : days.length === 0 && items !== null && !searching ? (
          <p className="m-0 py-16 text-center text-14 text-ink-3">{search ? "No sessions found" : "No sessions yet"}</p>
        ) : (
          <div ref={end} className="grid min-h-px place-items-center">{(items === null || next) && <span className="py-5"><Spinner size={18} /></span>}</div>
        )}
      </div>
    </Autocomplete.Root>
  );
}
