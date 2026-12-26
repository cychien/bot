import { ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useState } from "react";
import type { Process, TranscriptStep } from "../../src/clientwire";
import { MessageText } from "./MessageText";
import { activeTime } from "./activeTime";
import { explain, transcriptOf } from "./api";
import { type Tool, activeLabel, activitySteps, activitySummary, parts, phrase, running, workSteps } from "./toolGroups";
import { cx } from "./ui/cx";
import { Icon } from "./ui/icon";
import { Fold, SlideRows } from "./ui/motion";

type Loaded = { kind: "idle" } | { kind: "loading" } | { kind: "ready"; steps: TranscriptStep[] } | { kind: "failed"; error: string };

export function Elapsed({ startedAt, after = 1 }: { startedAt: number; after?: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.floor((now - startedAt) / 1000);
  return seconds < after ? null : <span className="tabular-nums">{activeTime(seconds)}</span>;
}

export function WorkSummary({ process, reply, startedAt }: { process: Process; reply: string; startedAt?: number }) {
  const { label, extra } = activitySummary({ ...process, steps: workSteps(process.steps, reply) });
  const { durationMs = 0 } = process;
  return (
    <>
      {[label, extra].filter(Boolean).join(" · ")}
      {startedAt !== undefined ? <> · <Elapsed startedAt={startedAt} after={0} /></> : durationMs >= 1000 && ` · ${activeTime(Math.floor(durationMs / 1000))}`}
    </>
  );
}

const SHOWN_GROUPS = 12;

export function WorkSteps({ turn, process, reply, live }: { turn: string; process: Process; reply: string; live: boolean }) {
  const [limit, setLimit] = useState(SHOWN_GROUPS);
  const [wasLive, setWasLive] = useState(live);
  const [loaded, setLoaded] = useState<Loaded>({ kind: "idle" });
  if (live !== wasLive) {
    setWasLive(live);
    setLoaded({ kind: "idle" });
  }

  function load() {
    if (loaded.kind === "loading" || (loaded.kind === "ready" && !live)) return;
    setLoaded({ kind: "loading" });
    transcriptOf(turn).then(
      (steps) => setLoaded({ kind: "ready", steps }),
      (error) => setLoaded({ kind: "failed", error: explain(error) }),
    );
  }

  const work = { ...process, steps: workSteps(process.steps, reply) };
  const all = limit === Infinity;
  const full = all && work.omitted > 0 && loaded.kind === "ready" ? activitySteps(work, loaded.steps) : null;
  const groups = parts(full ?? work.steps);
  const hidden = Math.max(0, groups.length - limit);
  const active = live ? running(work.steps) : null;
  const details = useMemo(() => (loaded.kind === "ready" ? byId(loaded.steps) : null), [loaded]);
  return (
    <SlideRows className="process-steps">
      {(hidden > 0 || (!full && work.omitted > 0)) && (
        <button
          type="button"
          className="link process-more"
          disabled={loaded.kind === "loading"}
          onClick={() => {
            setLimit(Infinity);
            if (work.omitted) load();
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
            activity={active && part.tools.at(-1) === active ? activeLabel(active) : undefined}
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
