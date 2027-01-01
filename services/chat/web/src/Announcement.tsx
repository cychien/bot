import { Cancel01Icon } from "@hugeicons/core-free-icons";
import { useState } from "react";
import type { AnnouncementView } from "../../../gateway/src/announcementView";
import { announcementImage } from "./useAnnouncement";
import { Button, IconButton } from "./ui/button";
import { cx } from "./ui/cx";
import { Dialog } from "./ui/dialog";
import { CLOSE_MS, useLinger } from "./ui/motion";

interface Props {
  news: AnnouncementView | null;
  onPutAway: () => void;
  /** Opens the page of all updates, where this one is the first. */
  onMore: () => void;
}

/** What was last told, so that it still has its words while it leaves. */
function useLast(news: AnnouncementView | null): AnnouncementView | null {
  const [last, setLast] = useState(news);
  if (news && news !== last) setLast(news);
  return news ?? last;
}

export function AnnouncementPicture({ name, className }: { name: string; className: string }) {
  return <img src={announcementImage(name)} alt="" draggable={false} className={cx("block aspect-video w-full object-cover outline-1 -outline-offset-1 outline-[rgb(28_28_28/0.08)]", className)} />;
}

export const ANNOUNCED = "m-0 text-pretty whitespace-pre-line text-ink-2 [overflow-wrap:anywhere]";

/** At the foot of the sidebar, above the Inbox. Nobody asked for it, so it fades in where it stays and moves nothing. */
export function AnnouncementCard({ news, onPutAway, onMore }: Props) {
  const last = useLast(news);
  const shown = useLinger(news !== null, CLOSE_MS);
  if (!shown || !last) return null;
  return (
    <section
      aria-label="What’s new"
      className={cx(
        "relative mx-2 mt-2 mb-1 shrink-0 rounded-field bg-white p-1.5 shadow-card transition-[opacity,scale] motion-reduce:transition-none",
        news ? "duration-200 starting:scale-[0.97] starting:opacity-0" : "pointer-events-none scale-[0.98] opacity-0 duration-150",
      )}
    >
      {last.image && <AnnouncementPicture name={last.image} className="rounded-sm [@media(max-height:600px)]:hidden" />}
      <div className="px-1.5 pt-1.5 pb-1">
        <h3 className={cx("m-0 text-13 leading-[1.4] font-semibold text-ink [overflow-wrap:anywhere]", last.image ? "[@media(max-height:600px)]:pr-5" : "pr-5")}>{last.title}</h3>
        <p className={cx(ANNOUNCED, "mt-0.5 text-12 leading-[1.5]")}>{last.body}</p>
      </div>
      <Button size="sm" className="mx-1.5 mt-1.5 mb-1.5" onClick={onMore}>Learn more</Button>
      <IconButton icon={Cancel01Icon} label="Dismiss" iconSize={12} strokeWidth={2} onClick={onPutAway} className={cx("absolute! top-2 right-2 pointer-coarse:size-7!", last.image && "rounded-full! bg-white/90! text-ink-2! hover:bg-white! hover:text-ink!")} />
    </section>
  );
}

/** From the bottom of a phone, which has no sidebar. */
export function AnnouncementSheet({ news, onPutAway, onMore, open }: Props & { open: boolean }) {
  const last = useLast(news);
  if (!last) return null;
  return (
    <Dialog
      open={open && news !== null}
      onOpenChange={(open) => !open && onPutAway()}
      title={last.title}
      footer={<Button variant="primary" size="lg" onClick={onMore}>Learn more</Button>}
    >
      {last.image && <AnnouncementPicture name={last.image} className="rounded-xl" />}
      <p className={cx(ANNOUNCED, "text-15")}>{last.body}</p>
    </Dialog>
  );
}
