import { useEffect, useRef, useState } from "react";
import type { Change, Settings } from "../../src/config";
import { ApiError, COULD_NOT_SAVE, botInfo, changeInfo } from "./api";

/** A bot's settings, read again whenever `seq` moves, and how to change them. */
export function useBotSettings(bot: string, seq: number | undefined, known: Settings | null = null) {
  const [info, setInfo] = useState(known);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const received = useRef(0);

  useEffect(() => {
    let live = true;
    const before = received.current;
    botInfo(bot).then(
      (next) => live && receive(next, before),
      (error: Error) => live && received.current === before && setProblem(error.message),
    );
    return () => {
      live = false;
    };
  }, [bot, seq]);

  function receive(next: Settings, before = received.current) {
    // Connector changes can share a revision with a settings read already in flight.
    const stale = before !== received.current;
    received.current++;
    setInfo(current => current && (current.rev > next.rev || (stale && current.rev === next.rev)) ? current : next);
  }

  async function apply(change: Change): Promise<string | null> {
    if (!info) return COULD_NOT_SAVE;
    setBusy(true);
    setProblem(null);
    try {
      receive(await changeInfo(bot, info.rev, change));
      return null;
    } catch (error) {
      return error instanceof ApiError ? error.message : COULD_NOT_SAVE;
    } finally {
      setBusy(false);
    }
  }

  return { info, problem, busy, receive, apply, setProblem };
}
