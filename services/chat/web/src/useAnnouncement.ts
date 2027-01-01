import { useCallback, useEffect, useRef, useState } from "react";
import type { AnnouncementView } from "../../../gateway/src/announcementView";
import { announcement, putAnnouncementAway } from "./api";

/** How soon a page that comes back to the front asks again. */
const ASK_AGAIN_MS = 5 * 60_000;

export const announcementImage = (name: string) => `/v1/client/announcement/images/${name}`;

/** What there is to tell the owner, once its picture can be drawn with it. */
export function useAnnouncement(on: boolean) {
  const [news, setNews] = useState<AnnouncementView | null>(null);
  const askedAt = useRef(-Infinity);
  const away = useRef<number | null>(null);

  useEffect(() => {
    if (!on) return;
    let gone = false;
    const ask = async () => {
      if (document.hidden || Date.now() - askedAt.current < ASK_AGAIN_MS) return;
      askedAt.current = Date.now();
      try {
        const { announcement: found } = await announcement();
        if (found?.image) {
          const picture = new Image();
          picture.src = announcementImage(found.image);
          await picture.decode().catch(() => undefined);
        }
        if (!gone) setNews(found && found.id !== away.current ? found : null);
      } catch {
        askedAt.current = -Infinity;
      }
    };
    void ask();
    document.addEventListener("visibilitychange", ask);
    return () => {
      gone = true;
      askedAt.current = -Infinity;
      document.removeEventListener("visibilitychange", ask);
    };
  }, [on]);

  const putAway = useCallback(() => {
    if (!news) return;
    away.current = news.id;
    setNews(null);
    void putAnnouncementAway(news.id).catch(() => undefined);
  }, [news]);

  return { news, putAway };
}
