import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionItem, SessionPage } from "../../src/clientwire";
import { sessionPage } from "./api";

interface Pages extends SessionPage {
  search: string;
}

/** A bot's sessions from the server, a page at a time. The last list stays up while another loads; `revision` reads the
 * first page again when it changes. */
export function useSessionPages(bot: string, list: "history" | "runs", search: string, revision?: unknown) {
  const [pages, setPages] = useState<Pages | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);

  const read = useCallback(async (before: string | null) => {
    const id = ++request.current;
    setLoading(true);
    setFailed(false);
    try {
      const page = await sessionPage(bot, list, before, search);
      if (id !== request.current) return;
      setPages((shown) => ({ search, next: page.next, items: before && shown ? joined(shown.items, page.items) : page.items }));
    } catch {
      if (id === request.current) setFailed(true);
    }
    if (id === request.current) setLoading(false);
  }, [bot, list, search]);

  useEffect(() => {
    void read(null);
    return () => { request.current++; };
  }, [read, revision]);

  const next = pages?.search === search ? pages.next : null;
  return {
    items: pages?.items ?? null,
    next,
    loading,
    failed,
    retry: () => void read(next),
    more: () => { if (next && !loading) void read(next); },
  };
}

function joined(shown: SessionItem[], more: SessionItem[]): SessionItem[] {
  const known = new Set(shown.map(({ tab }) => tab.id));
  return [...shown, ...more.filter(({ tab }) => !known.has(tab.id))];
}
