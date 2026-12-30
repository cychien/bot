import { type Ref, useState } from "react";
import type { BotMention, BotView, MessageView } from "../../src/clientwire";
import { outcomeNote } from "./BotTurn";
import { Attachments } from "./FilePreview";
import { Mention } from "./Mention";
import { cx } from "./ui/cx";

export function TaskResult({ anchor, message, mention, bot, needs, onOpen }: {
  anchor?: Ref<HTMLDivElement> | undefined;
  message: Pick<MessageView, "task" | "text" | "outcome" | "attachments">;
  mention?: BotMention;
  bot?: BotView;
  needs: boolean;
  onOpen: (bot: string, tab: string) => void;
}) {
  const { task, text, outcome, attachments } = message;
  const [filesOpen, setFilesOpen] = useState(false);
  if (!task) return null;
  const tag = mention ?? { bot: task.bot, name: task.name, seed: bot?.avatarSeed ?? task.bot };
  const recipient = <Mention variant="status" tag={tag} />;
  const error = outcome?.kind === "stopped" ? null : outcomeNote(outcome);
  function statusLine() {
    if (outcome?.kind === "done") return <>{recipient} {text.trim() || attachments.length ? "reported back" : "returned no result"}</>;
    if (outcome?.kind === "stopped") return <>Stopped work with {recipient}</>;
    if (error) return <>{recipient} couldn’t finish</>;
    if (needs) return <>{recipient} needs your input</>;
    if (bot?.unreachable) return <>Reconnecting to {recipient}</>;
    if (bot?.alone) return <>{recipient} is paused and waits for you</>;
    if (bot?.paused) return <>{recipient} is out of compute hours</>;
    if (bot?.queued || bot?.waiting) return <>Waiting for {recipient}</>;
    return null;
  }
  const status = statusLine();
  const available = bot?.avatarSeed === tag.seed;
  const link = {
    disabled: !available,
    title: available ? "Open task with " + task.name : undefined,
    onClick: () => onOpen(task.bot, task.tab),
    className: "m-0 flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-sm border-0 bg-transparent p-0 text-left font-sans whitespace-nowrap text-inherit underline-offset-3 outline-none enabled:hover:underline focus-visible:shadow-focus disabled:cursor-default pointer-coarse:min-h-7",
  };
  return (
    <div ref={anchor} className="task-line flex min-w-0 flex-col items-start gap-1 text-14 leading-5 text-ink-3">
      <button type="button" {...link}>Sent a message to {recipient}</button>
      <div role="status" className={cx("flex max-w-full items-center gap-2 empty:hidden", error ? "text-bad" : needs && !outcome && "text-attn")}>
        {status && <button type="button" {...link} title={error ?? link.title}>{status}</button>}
        {attachments.length > 0 && (
          <button type="button" aria-expanded={filesOpen} onClick={() => setFilesOpen(!filesOpen)} className="shrink-0 cursor-pointer border-0 bg-transparent p-0 font-sans text-ink-2 underline underline-offset-3 pointer-coarse:min-h-7">
            {attachments.length === 1 ? "1 file" : attachments.length + " files"}
          </button>
        )}
      </div>
      {filesOpen && <Attachments items={attachments} />}
    </div>
  );
}
