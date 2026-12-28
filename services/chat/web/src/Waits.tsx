import { HourglassIcon } from "@hugeicons/core-free-icons";
import { useState } from "react";
import type { TabWait } from "../../src/clientwire";
import { moment, momentWithin } from "./ago";
import { ApiError, COULD_NOT_SAVE, removeAutomation } from "./api";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { Icon } from "./ui/icon";
import { List, Problem, Row } from "./ui/panel";

const ends = ({ on, until }: TabWait) => (on === "once" ? moment(until, Date.now()) : `Until ${momentWithin(until, Date.now())}`);

/** Above the composer: what this chat goes on for by itself, and a way to stop that. */
export function WaitLine({ bot, waits, offline }: { bot: string; waits: readonly TabWait[]; offline: boolean }) {
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [first, ...more] = waits;

  async function stop(id: string) {
    setProblem(null);
    setStopping(id);
    try {
      await removeAutomation(bot, id);
      if (!more.length) setOpen(false);
    } catch (error) {
      setProblem(error instanceof ApiError ? error.message : COULD_NOT_SAVE);
    } finally {
      setStopping(null);
    }
  }

  return (
    <>
      {first && (
        <div className="thread mx-auto mt-2 -mb-0.5 flex h-5 min-w-0 items-center px-3.5 text-12 text-ink-3 pointer-coarse:text-13">
          <button
            type="button"
            onClick={() => {
              setProblem(null);
              setOpen(true);
            }}
            className="reach -mx-1 flex min-w-0 cursor-pointer items-center gap-1.5 rounded-sm border-0 bg-transparent px-1 py-0 font-sans text-inherit outline-none [--reach:10px] hover:text-ink-2 focus-visible:shadow-focus"
          >
            <Icon icon={HourglassIcon} size={14} />
            <span className="flex min-w-0 whitespace-pre">
              <span className="truncate">Waiting: {first.title}</span>
              {more.length ? <span className="shrink-0">{` and ${more.length} more`}</span> : <span className="shrink-0 @max-[540px]/chat:hidden">{` · ${ends(first)}`}</span>}
            </span>
          </button>
        </div>
      )}
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Waiting"
        description="The chat goes on by itself when one of these comes or its time is up."
        footer={<Button variant="ghost" onClick={() => setOpen(false)}>Close</Button>}
      >
        {problem && <Problem>{problem}</Problem>}
        <List>
          {waits.map((wait) => (
            <Row
              key={wait.id}
              title={wait.title}
              detail={ends(wait)}
              actions={<Button size="sm" loading={stopping === wait.id} disabled={offline || stopping !== null} aria-label={`Stop waiting: ${wait.title}`} onClick={() => void stop(wait.id)}>Stop</Button>}
            />
          ))}
        </List>
      </Dialog>
    </>
  );
}
