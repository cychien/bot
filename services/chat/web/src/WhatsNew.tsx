import { useEffect, useState } from "react";
import type { AnnouncementView } from "../../../gateway/src/announcementView";
import { ANNOUNCED, AnnouncementPicture } from "./Announcement";
import { announcements } from "./api";
import { MessageText } from "./MessageText";
import { cx } from "./ui/cx";
import { Page } from "./ui/page";
import { Problem } from "./ui/panel";
import { Spinner } from "./ui/spinner";

const day = (at: number) => new Date(at).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });

/** Every update there was, the newest first. */
export function WhatsNew({ offline, onBack }: { offline: boolean; onBack: () => void }) {
  const [all, setAll] = useState<AnnouncementView[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (offline) return;
    let live = true;
    announcements().then(
      (found) => {
        if (!live) return;
        setAll(found.announcements);
        setProblem(null);
      },
      (error: Error) => live && setProblem(error.message),
    );
    return () => {
      live = false;
    };
  }, [offline]);

  return (
    <Page title="What’s new" onBack={onBack}>
      {problem && !all && <Problem>{problem}</Problem>}
      {!all && !problem && <div className="grid place-items-center py-10"><Spinner size={20} /></div>}
      {all?.length === 0 && <p className="m-0 text-ink-3">Updates to Bucky will show here.</p>}
      {all?.map((one) => <Update key={one.id} update={one} />)}
    </Page>
  );
}

function Update({ update: { title, body, details, image, publishedAt } }: { update: AnnouncementView }) {
  return (
    <article className="border-0 border-t border-solid border-line py-8 first-of-type:border-t-0 first-of-type:pt-0 md:grid md:grid-cols-[10rem_minmax(0,1fr)] md:py-10">
      <p className="m-0 mb-1.5 text-13 text-ink-3 md:mb-0 md:pt-1">
        {publishedAt === null ? "Draft" : <time dateTime={new Date(publishedAt).toISOString()}>{day(publishedAt)}</time>}
      </p>
      <div className="min-w-0">
        <h3 className="m-0 text-17 leading-[1.35] font-semibold tracking-[-0.01em] text-balance [overflow-wrap:anywhere]">{title}</h3>
        <p className={cx(ANNOUNCED, "mt-1.5 text-15 leading-[1.6]")}>{body}</p>
        {image && <AnnouncementPicture name={image} className="mt-4 rounded-xl" />}
        {details && <div className="jr-markdown mt-4 text-15"><MessageText>{details}</MessageText></div>}
      </div>
    </article>
  );
}
