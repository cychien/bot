import { HourglassIcon, LeftToRightListBulletIcon, PauseIcon, WifiDisconnected01Icon } from "@hugeicons/core-free-icons";
import { type ReactNode, type Ref, type RefObject, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type AttachmentRef, type BotMention, type MessageView, type Process, RETRY_COOLDOWN_MS } from "../../src/clientwire";
import { CODEX_SIGN_IN, NATIVE_CONTINUATION, workspaceUnauthorized } from "../../src/wire";
import { momentWithin } from "./ago";
import { BubbleMotion, type Size, stillness } from "./bubbleMotion";
import { Attachments } from "./FilePreview";
import { TurnMentions } from "./Mention";
import { MessageText } from "./MessageText";
import { Elapsed, WorkSteps, WorkSummary } from "./Process";
import type { Progress } from "./progress";
import { type Live, taken } from "./store";
import { FADE_MS, STAGGER_MS } from "./textReveal";
import { foldedBefore, isFolded, timeline } from "./timeline";
import { cx } from "./ui/cx";
import { Button, IconButton } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { Icon } from "./ui/icon";
import { join, Joining, useJoining, useLasting, useLinger } from "./ui/motion";
import { TextAction } from "./ui/textAction";

const CLOSING_MS = 600;
/** Between two messages a bot often stops for less than this, too short to show that it is writing. */
const LULL_MS = 500;

/** The turn to draw: the running one, or for a moment one that just ended, until its saved reply arrives in a frame of its
 * own. The next turn may have begun by then, and waits for it. */
export function useLingeringTurn(live: Live | null, saved: (turn: string) => boolean): Live | null {
  const drawn = useRef(live);
  const [given, setGiven] = useState<string | null>(null);
  const last = drawn.current;
  const id = last?.turn.id ?? null;
  const lingers = last !== null && id !== live?.turn.id && taken(last.turn) && id !== given && !saved(last.turn.id);
  useLayoutEffect(() => {
    if (!lingers) drawn.current = live;
  });
  useEffect(() => {
    if (!lingers) return;
    const timer = window.setTimeout(() => setGiven(id), CLOSING_MS);
    return () => window.clearTimeout(timer);
  }, [lingers, id]);
  return lingers ? last : live;
}

const CORNER = "0% 100%";

interface BubbleProps {
  children: string;
  /** The bot is still writing it. */
  growing?: boolean;
  joining?: boolean;
  /** The size of the three dots that were in its place, which it then grows out of. */
  dots?: RefObject<Size | null>;
  onDetails?: () => void;
}

export const Bubble = memo(function Bubble({ children, growing = false, joining = false, dots, onDetails }: BubbleProps) {
  const row = useRef<HTMLDivElement>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const motion = useRef<BubbleMotion>(null);
  const [arrives] = useState(joining);
  const arrived = useLasting(arrives, FADE_MS + STAGGER_MS);
  const moving = useLinger(growing, FADE_MS + STAGGER_MS) || (arrives && !arrived);
  useLayoutEffect(() => {
    const from = joining && !stillness() ? dots?.current ?? null : null;
    motion.current = new BubbleMotion(from, joining ? "" : children);
    if (from) {
      dots!.current = null;
      return () => { dots!.current = from; };
    }
    if (!joining) return;
    const entrance = join(row.current!, CORNER);
    return () => entrance?.cancel();
  }, []);
  useLayoutEffect(() => {
    if (moving) motion.current!.update(row.current!, bubble.current!, children);
  }, [children, moving]);
  return (
    <div ref={row} className="said flex min-w-0 gap-1">
      <div ref={bubble} className={cx("bubble reply self-start", growing && "growing")}><MessageText growing={moving}>{children}</MessageText></div>
      {onDetails && <DetailsButton onClick={onDetails} />}
    </div>
  );
});

function DetailsButton({ onClick }: { onClick: () => void }) {
  return <IconButton icon={LeftToRightListBulletIcon} label="Show details" size="sm" className="turn-details self-end pointer-coarse:hidden" onClick={onClick} />;
}

const HALTED = { paused: PauseIcon, alone: PauseIcon, busy: HourglassIcon, unreachable: WifiDisconnected01Icon, reconnecting: WifiDisconnected01Icon, offline: WifiDisconnected01Icon };
const ELAPSED_AFTER_S = 10;

function TryAgain({ onRetry, label = "Try again", tryingLabel = "Trying…" }: { onRetry: () => void; label?: string; tryingLabel?: string }) {
  const [trying, setTrying] = useState(false);
  useEffect(() => {
    if (!trying) return;
    const timer = window.setTimeout(() => setTrying(false), RETRY_COOLDOWN_MS);
    return () => window.clearTimeout(timer);
  }, [trying]);
  return (
    <TextAction
      label={trying ? tryingLabel : label}
      disabled={trying}
      onClick={() => {
        setTrying(true);
        onRetry();
      }}
    />
  );
}

/** `place` holds the size of the dots while they show, for the message that takes their place. */
function Typing({ status, quiet, startedAt, joining, place, onDetails }: Progress & { startedAt?: number; joining: boolean; place: RefObject<Size | null>; onDetails?: () => void }) {
  const row = useJoining<HTMLDivElement>(joining, CORNER);
  const dots = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    place.current = { width: dots.current!.offsetWidth, height: dots.current!.offsetHeight };
  }, []);
  const label = !quiet && (
    <>
      {status}
      {startedAt !== undefined && <Elapsed startedAt={startedAt} after={ELAPSED_AFTER_S} />}
    </>
  );
  return (
    <div ref={row} className="said flex min-w-0 items-center gap-2.5 text-13 text-ink-3">
      <span ref={dots} className="bubble typing" aria-hidden="true"><span /><span /><span /></span>
      {label && (onDetails
        ? <button type="button" title="Show details" onClick={onDetails} className="typing-label reach">{label}</button>
        : <span className="typing-label">{label}</span>)}
      <span role="status" className="sr-only">{status}</span>
    </div>
  );
}

interface Props {
  turn: string | null;
  mentions?: BotMention[];
  bot: string;
  process: Process | null;
  reply: string;
  /** What the bot writes now. */
  draft?: string;
  files?: readonly AttachmentRef[];
  progress?: Progress;
  startedAt?: number;
  outcome?: MessageView["outcome"];
  /** The turn began while its conversation was on screen. */
  joining?: boolean;
  anchor?: Ref<HTMLElement> | undefined;
  /** Draws a message that came into the chat during the turn; null when this device does not have it. */
  message?: (id: number) => ReactNode;
  /** What the owner sent since, which the server does not have yet. */
  unsent?: readonly ReactNode[] | undefined;
  onRetry?: () => void;
  onBilling?: () => void;
  onContinueNative?: () => void;
}

export const BotTurn = memo(function BotTurn({ turn, mentions, bot, process, reply, draft, files, progress, startedAt, outcome, joining = false, anchor, message, unsent, onRetry, onBilling, onContinueNative }: Props) {
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState(false);
  const watching = useRef(false);
  useEffect(() => {
    watching.current = true;
  }, []);
  const article = useJoining<HTMLElement>(joining, undefined, anchor);
  const joins = watching.current;
  const dots = useRef<Size | null>(null);

  const steps = process?.steps;
  const items = useMemo(() => timeline(steps ?? [], { reply, draft, files }), [steps, reply, draft, files]);
  const { before, messages } = foldedBefore(items);
  const lastWords = items.findLast((item) => item.kind === "words")?.key;
  const stopped = outcome?.kind === "stopped";
  const note = stopped && outcome.by === "message" && !items.length ? null : outcomeNote(outcome ?? null);
  const hasWork = turn !== null && process !== null && process.steps.some((step) => step.kind === "tool");
  const showDetails = useCallback(() => setOpen(true), []);
  const details = hasWork ? showDetails : undefined;
  const last = items.at(-1);
  const growing = last?.kind === "words" && last.growing === true;
  const wrote = useLinger(growing, LULL_MS);
  const typing = progress !== undefined && !progress.halted && !(growing ? progress.quiet : wrote);
  useLayoutEffect(() => {
    if (!typing) dots.current = null;
  }, [typing]);
  const rows = items.map((item) => {
    const folded = isFolded(item, before);
    if (folded && !all) return null;
    if (item.kind === "message") return message?.(item.id);
    if (item.kind === "file") return <Joining key={item.key} joining={joins} className="said"><Attachments items={[item.file]} /></Joining>;
    return (
      <Bubble key={item.key} growing={item.growing} joining={joins && !folded} dots={typing || unsent?.length ? undefined : dots} onDetails={!progress && item.key === lastWords ? details : undefined}>
        {item.text}
      </Bubble>
    );
  });
  if (!progress && !note && !hasWork && !items.length) return null;

  return (
    <article ref={article} className="turn">
      {messages > 0 && !all && (
        <button type="button" className="earlier-messages reach" onClick={() => setAll(true)}>Show {messages} earlier messages</button>
      )}
      <TurnMentions value={mentions}>{[...rows, ...unsent ?? []]}</TurnMentions>
      {progress?.halted && (
        <div role="status" className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 py-1 text-14 text-ink-2">
          <span className="flex min-w-0 items-center gap-1.75"><Icon icon={HALTED[progress.halted]} size={16} />{progress.status}</span>
          {onRetry && (progress.halted === "alone" ? <TryAgain onRetry={onRetry} label="Go on" tryingLabel="Going on…" /> : <TryAgain onRetry={onRetry} />)}
          {onBilling && <TextAction label="Go to Billing" onClick={onBilling} />}
        </div>
      )}
      {typing && <Typing {...progress} startedAt={startedAt} joining={joins} place={dots} onDetails={details} />}
      {note && stopped ? (
        <p className="turn-note flex items-center gap-2.5 text-ink-3">
          {note}
          {onRetry && <TryAgain onRetry={onRetry} label="Continue" tryingLabel="Continuing…" />}
        </p>
      ) : note && outcome?.recovery ? (
        <div role="status" className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 py-1 text-14 text-ink-2">
          <span>{note}</span>
          {onRetry && <TryAgain onRetry={onRetry} />}
        </div>
      ) : note && <p className={outcome?.kind === "native-required" ? "turn-note text-ink-3" : "turn-note text-bad"}>{note}</p>}
      {outcome?.nativeUnavailable && <p className="turn-note text-ink-3">This session requested an interaction that chat couldn’t handle.</p>}
      {onContinueNative && <Button size="sm" variant="secondary" onClick={onContinueNative}>Open native terminal</Button>}
      {!progress && !lastWords && details && <DetailsButton onClick={details} />}
      {hasWork && (
        <Dialog open={open} onOpenChange={setOpen} width={640} title={progress ? `What ${bot} is doing` : `What ${bot} did`} description={<WorkSummary process={process} reply={reply} startedAt={progress && startedAt} />}>
          <WorkSteps turn={turn} process={process} reply={reply} live={progress !== undefined} />
        </Dialog>
      )}
    </article>
  );
});

export function outcomeNote(outcome: MessageView["outcome"]): string | null {
  if (outcome?.recovery && outcome.kind !== "stopped") {
    const memory = outcome.kind === "error" && outcome.reason === "memory";
    if (outcome.recovery === "resumed") return memory ? "Memory ran low. Trying smaller steps." : "Resuming after an interruption.";
    return memory ? "Paused to free up memory." : "The task was interrupted.";
  }
  switch (outcome?.kind) {
    case undefined:
    case "done":
      return null;
    case "stopped":
      return outcome.by ? "Paused here to read your message." : "Stopped.";
    case "error":
      if (workspaceUnauthorized(outcome.message) || outcome.message === CODEX_SIGN_IN) return CODEX_SIGN_IN;
      return `Error: ${outcome.message}`;
    case "interrupted":
      return outcome.lost ? "Interrupted: the bot's computer lost this message before it finished. Send it again if it still matters." : "Interrupted: the bot restarted before it finished.";
    case "in-terminal":
      return "This conversation is open in a terminal on the bot's computer. Close it there, or start a new session.";
    case "native-required":
      return NATIVE_CONTINUATION;
    case "limited":
      return outcome.until === null ? "Usage limit reached." : `Usage limit reached. It resets ${momentWithin(outcome.until, Date.now())}.`;
  }
}
