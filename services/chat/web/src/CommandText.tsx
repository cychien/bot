import { type ComponentPropsWithoutRef, type ReactNode, type RefObject, createContext, useContext, useLayoutEffect, useMemo, useRef } from "react";
import type { BotMention, BotView } from "../../src/clientwire";
import { type ComposerCommand, commandHighlights } from "./commands";
import { BotFace } from "./ui/avatar";
import { cx } from "./ui/cx";
import { shrink } from "./ui/motion";

export const MentionBots = createContext<readonly BotView[]>([]);

function Mention({ tag, editing }: { tag: BotMention; editing: boolean }) {
  const bot = useContext(MentionBots).find(b => b.id === tag.bot && b.avatarSeed === tag.seed);
  const face = <BotFace seed={tag.seed} image={bot?.avatar ?? null} />;
  if (editing) {
    return (
      <span className="command">
        <span className="relative text-transparent">@<span className="absolute top-1/2 -left-[0.08em] size-[0.94em] -translate-y-1/2 rounded-[0.24em]">{face}</span></span>
        {tag.name}
      </span>
    );
  }
  return (
    <span className="command inline-flex max-w-full items-center gap-1 align-bottom font-medium">
      <span className="size-5 shrink-0 rounded-[5px]">{face}</span>
      <span className="min-w-0"><span className="sr-only">@</span>{tag.name}</span>
    </span>
  );
}

function highlights(text: string, skills: ReadonlySet<string>, mentions?: BotMention[], available?: readonly ComposerCommand[]) {
  const commands = commandHighlights(text, skills, available);
  if (!mentions?.length) return commands;
  const tags = mentions.filter(m => text.startsWith("@" + m.name, m.start)).map(tag => ({ start: tag.start, end: tag.start + tag.name.length + 1, tag }));
  return [...tags, ...commands.filter(c => !tags.some(t => c.start < t.end && c.end > t.start))].sort((a, b) => a.start - b.start);
}

function coloredText(text: string, commands: ReturnType<typeof highlights>, editing = false) {
  const parts: ReactNode[] = [];
  let offset = 0;
  for (const range of commands) {
    const { start, end } = range;
    parts.push(text.slice(offset, start), "tag" in range
      ? <Mention key={start} tag={range.tag} editing={editing} />
      : <span key={start} className="command">{text.slice(start, end)}</span>);
    offset = end;
  }
  return <>{parts}{text.slice(offset)}</>;
}

export function OwnerText({ text, skills, mentions }: { text: string; skills: ReadonlySet<string>; mentions?: BotMention[] }) {
  return coloredText(text, highlights(text, skills, mentions));
}

type RangeInput = HTMLTextAreaElement & {
  createValueRange(start: number, end: number): AbstractRange & { disconnect(): void };
};

const nativeHighlights = typeof HTMLTextAreaElement !== "undefined" && "createValueRange" in HTMLTextAreaElement.prototype
  && typeof Highlight !== "undefined" && "highlights" in CSS;
const typography = "px-1 py-0.5 font-sans text-15 leading-[1.6]";

type InputProps = ComponentPropsWithoutRef<"textarea"> & {
  area: RefObject<HTMLTextAreaElement | null>;
  available: readonly ComposerCommand[];
  mentions: BotMention[];
  skills: ReadonlySet<string>;
  value: string;
};

export function MessageInput({ area, available, skills, mentions, value, ...props }: InputProps) {
  const commands = useMemo(() => highlights(value, skills, mentions, available), [value, skills, mentions, available]);
  const mirror = useRef<HTMLDivElement>(null);
  const shrinking = useRef<Animation>(undefined);
  const mirrored = mentions.length > 0 || (!nativeHighlights && commands.length > 0);

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const before = el.offsetHeight;
    shrinking.current?.cancel();
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
    if (!value && el.offsetHeight < before) shrinking.current = shrink(el, before);
    if (!commands.length) return;
    if (mirror.current) {
      mirror.current.style.right = `${el.offsetWidth - el.clientWidth}px`;
      mirror.current.scrollTop = el.scrollTop;
      return;
    }
    const highlight = CSS.highlights.get("bucky-command") ?? new Highlight();
    const ranges = commands.map(({ start, end }) => (el as RangeInput).createValueRange(start, end));
    for (const range of ranges) highlight.add(range);
    CSS.highlights.set("bucky-command", highlight);
    return () => {
      for (const range of ranges) {
        highlight.delete(range);
        range.disconnect();
      }
      if (!highlight.size) CSS.highlights.delete("bucky-command");
    };
  }, [area, commands]);

  return (
    <div className="relative">
      {mirrored && (
        <div ref={mirror} aria-hidden="true" className={cx(typography, "pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap text-ink select-none [overflow-wrap:break-word]")}>
          {coloredText(value, commands, true)}{value.endsWith("\n") && "\u200b"}
        </div>
      )}
      <textarea
        {...props}
        ref={area}
        value={value}
        className={cx(typography, "relative m-0 block max-h-50 min-h-6 w-full resize-none border-0 bg-transparent outline-none placeholder:text-ink-3 disabled:bg-transparent", mirrored ? "text-transparent caret-ink" : "text-ink")}
        onScroll={(event) => {
          if (mirror.current) mirror.current.scrollTop = event.currentTarget.scrollTop;
        }}
      />
    </div>
  );
}
