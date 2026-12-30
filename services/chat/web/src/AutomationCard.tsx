import { type Shown, automationLine } from "./automationLine";
import { Pebble } from "./ui/panel";
import { Spinner } from "./ui/spinner";

/** One row, like a file's card: what it opens, it opens in place. */
export function AutomationCard({ open, outcome, opening, onOpen, ...shown }: Shown & { open: boolean; outcome: string | null; opening: boolean; onOpen: () => void }) {
  const { title, on, paused } = shown;
  const line = [outcome ?? (paused && "Paused"), automationLine(shown, Date.now())].filter(Boolean).join(" · ");
  const content = (
    <>
      <Pebble kind={on === "event" ? "trigger" : "routine"} size={40} />
      <span className="grid min-w-0 flex-1 text-left">
        <span className="file-name font-medium">{title}</span>
        <span className="file-size truncate">{line}</span>
      </span>
      {opening && <span className="grid animate-fade-in place-items-center [animation-delay:300ms] [animation-fill-mode:both]"><Spinner size={14} /></span>}
    </>
  );
  if (!open) return <div className="file-body pr-3.5" title={line}>{content}</div>;
  return <button type="button" className="file-body pr-3.5" title={line} onClick={onOpen}>{content}</button>;
}
