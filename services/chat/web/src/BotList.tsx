import { closestCenter, DndContext, type DragEndEvent, MouseSensor, TouchSensor, useSensor, useSensors } from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { arrayMove, SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { type KeyboardEvent, useState } from "react";
import type { BotView } from "../../src/clientwire";
import { type BotStatus, botStatus } from "./botStatus";
import { stoneLife } from "./stoneLife";
import type { State } from "./store";
import { BotFace } from "./ui/avatar";
import { cx } from "./ui/cx";

interface Props {
  state: State;
  selected: string | null;
  disabled: boolean;
  offline: boolean;
  onOpen: (bot: string) => void;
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
            status={botStatus(state, bot)}
            selected={bot.id === selected}
            disabled={disabled}
            fixed={fixed}
            onOpen={() => onOpen(bot.id)}
            onMove={(by) => move(i, i + by)}
          />
        ))}
      </SortableContext>
      <span role="status" className="sr-only">{moved}</span>
    </DndContext>
  );
}

const STATUS_TEXT = {
  needs: "font-medium text-attn",
  working: "text-ink-3",
  quiet: "text-ink-3",
};

function BotRow({ bot, status, selected, disabled, fixed, onOpen, onMove }: {
  bot: BotView;
  status: BotStatus | null;
  selected: boolean;
  disabled: boolean;
  fixed: boolean;
  onOpen: () => void;
  onMove: (by: 1 | -1) => void;
}) {
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({ id: bot.id });

  function onKeyDown(event: KeyboardEvent) {
    if (fixed || !event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    event.preventDefault();
    onMove(event.key === "ArrowUp" ? -1 : 1);
  }

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cx("min-w-0 motion-reduce:transition-none!", isDragging && "relative z-10")}
    >
      <button
        {...listeners}
        type="button"
        aria-current={selected ? "page" : undefined}
        aria-keyshortcuts={fixed ? undefined : "Alt+ArrowUp Alt+ArrowDown"}
        onClick={onOpen}
        onKeyDown={onKeyDown}
        disabled={disabled}
        className={cx(
          "bot-row m-0 flex min-w-0 w-full touch-manipulation items-center gap-3 rounded-md border-0 px-2.5 py-2 text-left font-sans outline-none select-none [-webkit-touch-callout:none] focus-visible:shadow-focus disabled:cursor-default disabled:bg-transparent disabled:opacity-100 motion-reduce:transition-none!",
          isDragging ? "cursor-grabbing bg-white shadow-pop" : cx("cursor-pointer active:scale-[0.98] motion-reduce:active:scale-100", selected ? "bg-ink/[0.065]" : "bg-transparent hover:bg-ink/[0.035]"),
        )}
      >
        <span aria-hidden="true" data-bot-face={bot.id} className="relative grid size-9 shrink-0 place-items-center rounded-md">
          <BotFace seed={bot.avatarSeed} image={bot.avatar} variant="icon" life={stoneLife(bot)} />
          {status && status.kind !== "quiet" && (
            <span className="absolute -right-0.5 -bottom-0.5 grid rounded-full bg-surface p-0.5">
              <StatusBadge kind={status.kind} />
            </span>
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-14 leading-5 font-medium text-ink">{bot.name}</span>
          {status && <span className={cx("block truncate text-12 leading-4", STATUS_TEXT[status.kind])}>{status.line}</span>}
        </span>
      </button>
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
