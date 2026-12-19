import { ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Process as ProcessView, ProcessStep, TranscriptStep } from "../../src/clientwire";
import { explain, transcriptOf } from "./api";
import { Spinner } from "./ui/spinner";
import { type Tool, parts, phrase, running } from "./toolGroups";
import { Icon } from "./ui/icon";

/** Parts shown before "Show N more" on a long process. */
const FIRST_SHOWN = 6;

type Loaded = { kind: "idle" } | { kind: "loading" } | { kind: "ready"; steps: TranscriptStep[] } | { kind: "failed"; error: string };

/** How a turn got to its reply, the way Claude Code shows it: the bot's words between steps, and each run of tool calls
 * as one line that opens to every call's input and output. `live` turns load their transcript again on each open. */
export function Process({ turn, process, live = false }: { turn: string; process: ProcessView; live?: boolean }) {
  const [loaded, setLoaded] = useState<Loaded>({ kind: "idle" });
  const [all, setAll] = useState(false);

  function load() {
    if (loaded.kind === "loading" || (loaded.kind === "ready" && !live)) return;
    setLoaded({ kind: "loading" });
    transcriptOf(turn).then(
      (steps) => setLoaded({ kind: "ready", steps }),
      (error) => setLoaded({ kind: "failed", error: explain(error) }),
    );
  }

  const full = all && loaded.kind === "ready" && process.omitted > 0;
  const steps: ProcessStep[] = full ? (loaded as { steps: TranscriptStep[] }).steps : process.steps;
  const every = parts(steps);
  const hidden = all ? 0 : Math.max(0, every.length - FIRST_SHOWN);
  const shown = every.slice(hidden);
  const details = loaded.kind === "ready" ? byId(loaded.steps) : null;

  return (
    <div className="process">
      {(hidden > 0 || (!all && process.omitted > 0)) && (
        <button
          className="link process-more"
          onClick={() => {
            setAll(true);
            if (process.omitted > 0) load();
          }}
        >
          Show {hidden + process.omitted} earlier {hidden + process.omitted === 1 ? "step" : "steps"}
        </button>
      )}
      {shown.map((part, i) =>
        part.kind === "text" ? (
          <div key={i} className="process-text">
            <Markdown remarkPlugins={[remarkGfm]}>{part.text}</Markdown>
          </div>
        ) : (
          <Tools key={i} tools={part.tools} live={live} details={details} loaded={loaded} onOpen={load} />
        ),
      )}
    </div>
  );
}

function byId(steps: TranscriptStep[]): Map<string, Extract<TranscriptStep, { kind: "tool" }>> {
  const map = new Map<string, Extract<TranscriptStep, { kind: "tool" }>>();
  for (const s of steps) if (s.kind === "tool" && s.id) map.set(s.id, s);
  return map;
}

function Tools({ tools, live, details, loaded, onOpen }: { tools: Tool[]; live: boolean; details: ReturnType<typeof byId> | null; loaded: Loaded; onOpen: () => void }) {
  const now = live ? running(tools) : null;
  const failed = tools.filter((t) => t.failed).length;
  return (
    <details className="tools group" onToggle={(e) => (e.currentTarget as HTMLDetailsElement).open && onOpen()}>
      <summary>
        {now ? <Spinner /> : <Icon icon={ArrowRight01Icon} size={14} className="transition-transform group-open:rotate-90" />}
        <span className="min-w-0">
          {now ? (
            <>
              <span className="text-ink-2">{now.name}</span> {now.summary}
            </>
          ) : (
            phrase(tools)
          )}
          {failed > 0 && <span className="text-bad"> · {failed} failed</span>}
        </span>
      </summary>
      <ol>
        {tools.map((t, i) => {
          const d = t.id ? details?.get(t.id) : undefined;
          return (
            <li key={t.id ?? i}>
              <p className="tool-line">
                <strong>{t.name}</strong> <span className="muted">{t.summary}</span>
                {t.failed && <span className="warn"> failed</span>}
              </p>
              {d?.detail && <pre className="tool-in">{d.detail}</pre>}
              {d?.output && <pre className={`tool-out${d.failed ? " failed" : ""}`}>{d.output}</pre>}
            </li>
          );
        })}
      </ol>
      {loaded.kind === "loading" && <p className="muted tool-note">Loading…</p>}
      {loaded.kind === "failed" && <p className="warn tool-note">{loaded.error}</p>}
    </details>
  );
}
