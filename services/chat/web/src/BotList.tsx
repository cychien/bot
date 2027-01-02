import { closestCenter, DndContext, type DragEndEvent, MouseSensor, TouchSensor, useSensor, useSensors } from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { arrayMove, SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { type KeyboardEvent, useState } from "react";
import type { BotView } from "../../src/clientwire";
import { seedOf } from "./botLook";
import { botStatus } from "./botStatus";
import { stoneLife } from "./stoneLife";
import { type MessageTarget, newestUnread, type State } from "./store";
import { BotFace } from "./ui/avatar";
import { cx } from "./ui/cx";
import { useLinkLost } from "./useLinkLost";

interface Props {
  state: State;
  selected: string | null;
  disabled: boolean;
  offline: boolean;
  onOpen: (bot: string, target?: MessageTarget) => void;
  onOrder: (bots: string[]) => void;
}

/** The bots where the owner put them: dragged with a mouse, held then dragged on a touch screen, or moved with Alt and an
 * arrow key. Nothing a bot does moves it. */
export function BotList({ state, selected, disabled, offline, onOpen, onOrder }: Props) {
  const [moved, setMoved] = useState("");
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 6 } }),
  );
  const ids = state.bots.map((bot) => bot.id);
  const fixed = disabled || offline || ids.length < 2;

  function move(from: number, to: number) {
    if (from === to || from < 0 || !ids[to]) return;
    onOrder(arrayMove(ids, from, to));
    setMoved(`${state.bots[from]!.name} moved to position ${to + 1} of ${ids.length}`);
  }

  function onDragEnd({ active, over }: DragEndEvent) {
    if (over) move(ids.indexOf(String(active.id)), ids.indexOf(String(over.id)));
  }

  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} modifiers={[restrictToVerticalAxis, restrictToParentElement]} onDragEnd={onDragEnd}>
      <SortableContext items={ids} strategy={verticalListSortingStrategy} disabled={fixed}>
        {state.bots.map((bot, i) => (
          <BotRow
            key={bot.id}
            bot={bot}
            state={state}
            selected={bot.id === selected}
            disabled={disabled}
            fixed={fixed}
            onOpen={(target) => onOpen(bot.id, target)}
            onMove={(by) => move(i, i + by)}
          />
        ))}
      </SortableContext>
      <span role="status" className="sr-only">{moved}</span>
    </DndContext>
  );
}

const STATUS_TEXT = {
  needs: "text-attn",
  working: "text-ink-3",
  quiet: "text-ink-3",
};

function BotRow({ bot, state, selected, disabled, fixed, onOpen, onMove }: {
  bot: BotView;
  state: State;
  selected: boolean;
  disabled: boolean;
  fixed: boolean;
  onOpen: (target?: MessageTarget) => void;
  onMove: (by: 1 | -1) => void;
}) {
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({ id: bot.id });
  const status = botStatus(state, bot, useLinkLost(bot));
  const unread = newestUnread(state, bot.id);
  const separate = unread && status?.kind === "needs";

  function onKeyDown(event: KeyboardEvent) {
    if (fixed || !event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    event.preventDefault();
    onMove(event.key === "ArrowUp" ? -1 : 1);
  }

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cx("relative min-w-0 motion-reduce:transition-none!", isDragging && "z-10", selected || isDragging ? "[--under:white]" : "md:[--under:var(--color-surface)]")}
    >
      <button
        {...listeners}
        type="button"
        aria-current={selected ? "page" : undefined}
        aria-keyshortcuts={fixed ? undefined : "Alt+ArrowUp Alt+ArrowDown"}
        onClick={() => onOpen()}
        onKeyDown={onKeyDown}
        disabled={disabled}
        className={cx(
          "bot-row m-0 flex min-h-10 min-w-0 w-full touch-manipulation items-center gap-2.5 rounded-md border-0 px-2 py-0.5 text-left md:pointer-coarse:min-h-12 max-md:min-h-14.5 max-md:gap-3 max-md:rounded-xl max-md:px-2.5 font-sans outline-none select-none [-webkit-touch-callout:none] focus-visible:shadow-focus disabled:cursor-default disabled:bg-transparent disabled:opacity-100 motion-reduce:transition-none!",
          isDragging ? "cursor-grabbing bg-white shadow-pop" : cx("cursor-pointer active:scale-[0.98] motion-reduce:active:scale-100", selected ? "bg-white shadow-chosen" : "bg-transparent hover:bg-hover"),
        )}
      >
        <span aria-hidden="true" data-bot-face={bot.id} className="relative grid size-7 shrink-0 place-items-center rounded-md md:pointer-coarse:size-8 max-md:size-11 max-md:rounded-lg">
          <BotFace seed={seedOf(bot)} image={bot.avatar} life={stoneLife(bot, status?.kind)} news={selected ? undefined : unread?.message} />
          {unread ? (
            <span className="absolute -right-0.75 -bottom-0.75 size-3 rounded-full border-2 border-solid border-(--under,white) bg-ok max-md:-right-0.5 max-md:-bottom-0.5 max-md:size-4 max-md:border-3" />
          ) : status && status.kind !== "quiet" && (
            <span className="absolute -right-0.75 -bottom-0.75 grid rounded-full bg-(--under,white) p-0.25 max-md:-right-0.5 max-md:-bottom-0.5 max-md:p-0.75 max-md:[&>svg]:size-3.5">
              <StatusBadge kind={status.kind} />
            </span>
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-13 leading-4.5 font-medium text-ink md:pointer-coarse:leading-[1.3] max-md:text-16 max-md:leading-[1.3] max-md:font-semibold">{bot.name}</span>
          {unread && !separate && <span className="sr-only">New reply</span>}
          {status && <span className={cx("block truncate text-12 leading-3.75 md:pointer-coarse:leading-[1.3] max-md:text-13 max-md:leading-[1.3]", STATUS_TEXT[status.kind])}>{status.line}</span>}
        </span>
      </button>
      {separate && (
        <button
          type="button"
          aria-label={`Open new reply from ${bot.name}`}
          title="Open new reply"
          disabled={disabled}
          onClick={() => onOpen(unread)}
          className="absolute top-1/2 left-1.5 size-8 -translate-y-1/2 max-md:left-2.5 max-md:size-11 cursor-pointer rounded-md border-0 bg-transparent outline-none focus-visible:shadow-focus"
        />
      )}
    </div>
  );
}

function StatusBadge({ kind }: { kind: "needs" | "working" }) {
  if (kind === "working") {
    return (
      <svg width="12" height="12" viewBox="0 0 14 14" className="animate-[spin_1.1s_linear_infinite] motion-reduce:animate-none">
        <circle cx="7" cy="7" r="5" fill="none" stroke="var(--color-hat)" strokeWidth="2.2" strokeDasharray="20 12" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg width="12" height="12" viewBox="0 0 14 14">
      <circle cx="7" cy="7" r="4.5" fill="var(--color-attn)" />
    </svg>
  );
}
