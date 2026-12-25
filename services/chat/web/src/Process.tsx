import { ArrowRight01Icon, HourglassIcon, PauseIcon, WifiDisconnected01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";
import type { Process as ProcessView, TranscriptStep } from "../../src/clientwire";
import { MessageText } from "./MessageText";
import { activeTime } from "./activeTime";
import { explain, transcriptOf } from "./api";
import type { Progress } from "./progress";
import { type Tool, activeLabel, activitySteps, activitySummary, parts, phrase, running } from "./toolGroups";
import { cx } from "./ui/cx";
import { Icon } from "./ui/icon";
import { Fold, SlideRows, Swap } from "./ui/motion";
import { TextAction } from "./ui/textAction";

type Loaded = { kind: "idle" } | { kind: "loading" } | { kind: "ready"; steps: TranscriptStep[] } | { kind: "failed"; error: string };

interface Props {
  turn: string;
  process: ProcessView | null;
  status?: string;
  halted?: Progress["halted"];
  startedAt?: number;
  hasReply: boolean;
  onRetry?: () => void;
  onBilling?: () => void;
}

function Elapsed({ startedAt, durationMs }: { startedAt?: number; durationMs?: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (startedAt === undefined) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  const ms = startedAt === undefined ? durationMs : now - startedAt;
  if (ms === undefined || ms < 1000) return null;
  return <span className="process-time shrink-0 text-13 text-ink-3 tabular-nums">{activeTime(Math.floor(ms / 1000))}</span>;
}

const HALTED = { paused: PauseIcon, busy: HourglassIcon, unreachable: WifiDisconnected01Icon, reconnecting: WifiDisconnected01Icon, offline: WifiDisconnected01Icon };

function WorkMark({ halted }: Pick<Props, "halted">) {
  if (halted) return <Icon icon={HALTED[halted]} size={14} className="shrink-0" />;
  return (
    <span className="work-mark" aria-hidden="true">
      {Array.from({ length: 9 }, (_, i) => <span key={i} />)}
    </span>
  );
}

const TRYING_MS = 3_000;

function TryAgain({ onRetry }: { onRetry: () => void }) {
  const [trying, setTrying] = useState(false);
  useEffect(() => {
    if (!trying) return;
    const timer = window.setTimeout(() => setTrying(false), TRYING_MS);
    return () => window.clearTimeout(timer);
  }, [trying]);
  return (
    <TextAction
      label={trying ? "Trying…" : "Try again"}
      disabled={trying}
      onClick={() => {
        setTrying(true);
        onRetry();
      }}
    />
  );
}

const LIVE_GROUPS = 3;
const FINISHED_GROUPS = 6;

export function Process({ turn, process, status, halted, startedAt, hasReply, onRetry, onBilling }: Props) {
  const live = status !== undefined;
  const [open, setOpen] = useState(live || !hasReply);
  const [limit, setLimit] = useState(live ? LIVE_GROUPS : FINISHED_GROUPS);
  const [wasLive, setWasLive] = useState(live);
  const [loaded, setLoaded] = useState<Loaded>({ kind: "idle" });
  const [all, setAll] = useState(false);
  if (live !== wasLive) {
    setWasLive(live);
    setLoaded({ kind: "idle" });
    setAll(false);
    if (!live && hasReply) setOpen(false);
  }

  function load() {
    if (loaded.kind === "loading" || (loaded.kind === "ready" && !live)) return;
    setLoaded({ kind: "loading" });
    transcriptOf(turn).then(
      (steps) => setLoaded({ kind: "ready", steps }),
      (error) => setLoaded({ kind: "failed", error: explain(error) }),
    );
  }

  function toggle() {
    setOpen(!open);
    if (!open) setLimit(live ? LIVE_GROUPS : FINISHED_GROUPS);
  }

  const { label, extra } = process ? activitySummary(process) : { label: "", extra: undefined };
  const active = live && !halted && !hasReply && process ? running(process.steps) : null;
  const current = active ? activeLabel(active) : status;
  const headline = (open ? status : current) ?? label;

  function steps(process: ProcessView) {
    const full = all && process.omitted > 0 && loaded.kind === "ready" ? activitySteps(process, loaded.steps) : null;
    const groups = parts(full ?? process.steps);
    const hidden = all ? 0 : Math.max(0, groups.length - limit);
    const earlier = hidden > 0 || (!full && process.omitted > 0);
    const details = loaded.kind === "ready" ? byId(loaded.steps) : null;
    return (
      <SlideRows className="process-steps">
        {earlier && (
          <button
            type="button"
            className="link process-more"
            disabled={loaded.kind === "loading"}
            onClick={() => {
              setAll(true);
              if (process.omitted) load();
            }}
          >
            Show earlier steps
          </button>
        )}
        {groups.slice(hidden).map((part, i) =>
          part.kind === "text" ? (
            <div key={hidden + i} className="process-update reply">
              <MessageText>{part.text}</MessageText>
            </div>
          ) : (
            <Tools
              key={`tools-${part.tools[0]?.id ?? hidden + i}`}
              tools={part.tools}
              activity={part.tools.at(-1) === active ? current : undefined}
              details={details}
              onOpen={load}
            />
          ),
        )}
        {loaded.kind === "loading" && <span role="status" className="text-13">Loading details…</span>}
        {loaded.kind === "ready" && !loaded.steps.length && <span role="status" className="text-13">Transcript details are no longer available.</span>}
        {loaded.kind === "failed" && (
          <span role="alert" className="text-13 text-bad">
            {loaded.error} <button type="button" className="link p-0 text-inherit underline" onClick={load}>Retry</button>
          </span>
        )}
      </SlideRows>
    );
  }

  return (
    <div className="process">
      <div className="flex items-center gap-2.5 leading-[1.5]">
        <button type="button" className="process-head" disabled={!process} aria-expanded={process ? open : undefined} onClick={toggle}>
          {live ? <WorkMark halted={halted} /> : <Icon icon={ArrowRight01Icon} size={15} className="process-chevron" />}
          <Swap text={headline} textClassName={live && !halted ? "shimmer" : undefined}>
            {headline}
            {!live && extra && <span className="@max-[520px]/chat:hidden"> · {extra}</span>}
          </Swap>
          <Elapsed startedAt={startedAt} durationMs={process?.durationMs} />
          {live && process && <Icon icon={ArrowRight01Icon} size={14} className="process-chevron" />}
        </button>
        {onRetry && <TryAgain onRetry={onRetry} />}
        {onBilling && <TextAction label="Go to Billing" onClick={onBilling} />}
      </div>
      {live && <span role="status" className="sr-only">{current}</span>}
      <Fold open={open && process !== null}>{() => process && steps(process)}</Fold>
    </div>
  );
}

function byId(steps: TranscriptStep[]) {
  const map = new Map<string, Extract<TranscriptStep, { kind: "tool" }>>();
  for (const s of steps) if (s.kind === "tool" && s.id) map.set(s.id, s);
  return map;
}

function Tools({ tools, activity, details, onOpen }: { tools: Tool[]; activity?: string; details: ReturnType<typeof byId> | null; onOpen: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="tools">
      <button type="button" className={cx("tools-head", activity && "active")} aria-expanded={open} onClick={() => {
        setOpen(!open);
        if (!open && tools.some((t) => t.id)) onOpen();
      }}>
        <span className="min-w-0">{activity ?? phrase(tools)}</span>
        <Icon icon={ArrowRight01Icon} size={13} className="process-chevron" />
      </button>
      <Fold open={open}>{() => <ol>
        {tools.map((t, i) => {
          const d = t.id ? details?.get(t.id) : undefined;
          const code = t.name === "Bash" || t.name === "Edit" || t.name === "Write";
          return (
            <li key={t.id ?? i}>
              <p className="tool-line">
                <strong>{t.name}</strong>{t.summary && t.summary !== d?.detail && <span className="muted"> {t.summary}</span>}
                {t.failed && <span className="warn"> failed</span>}
              </p>
              {d?.detail && <pre className={cx("tool-in", code && "tool-code")}>{d.detail}</pre>}
              {d?.output && <pre className={cx("tool-out", d.failed && "failed")}>{d.output}</pre>}
            </li>
          );
        })}
      </ol>}</Fold>
    </div>
  );
}
