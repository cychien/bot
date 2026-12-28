import { PlayIcon } from "@hugeicons/core-free-icons";
import { createContext, type ReactNode, type RefCallback, useContext, useEffect, useRef, useState } from "react";
import type { AttachmentRef, MessageAttachment } from "../../src/clientwire";
import { fileIcon, fileTint } from "./fileLook";
import { type FileSource, Viewer } from "./FileViewer";
import { fileKind, isLarge, previewKind } from "./preview";
import { SaveLink, SaveMark } from "./SaveLink";
import { attachmentUrl, fileSize, previewable } from "./uploads";
import { cx } from "./ui/cx";
import { Icon } from "./ui/icon";

type Open = (file: FileSource, from: HTMLElement) => void;

export const OpenPreview = createContext<Open | null>(null);

/** The file that each `[data-file]` in the chat shows. */
const shown = new WeakMap<Element, AttachmentRef>();

export function Attachments({ items }: { items?: MessageAttachment[] }) {
  const open = useContext(OpenPreview);
  if (!items?.length) return null;
  return (
    <div className="attachments">
      {items.map(file => <FileCard key={file.key} file={file} open={!file.expired && previewKind(file) ? open : null} />)}
    </div>
  );
}

/** A file in the chat: a picture or a film as itself, any other as a card that opens it or saves it. */
function FileCard({ file, open }: { file: MessageAttachment; open: Open | null }) {
  const url = attachmentUrl(file.key);
  const kind = fileKind(file);
  const place: { ref: RefCallback<HTMLElement>; "data-file": true } = { ref: el => { if (el) shown.set(el, file); }, "data-file": true };
  const about = { type: "button" as const, title: file.name, "aria-label": `Preview ${file.name}` };
  if (open && previewable(file.mime) && !isLarge(file)) return <button {...about} {...place} onClick={event => open(file, event.currentTarget)} className="thumb"><img src={url} alt={file.name} loading="lazy" /></button>;
  if (open && kind === "video") return <button {...about} {...place} onClick={event => open(file, event.currentTarget)} className="thumb"><Poster url={url} /></button>;
  const content = (
    <>
      <span className={cx("grid size-10 shrink-0 place-items-center rounded-field", fileTint(kind))}><Icon icon={fileIcon(kind)} size={21} /></span>
      <span className="grid min-w-0 text-left">
        <span className="file-name font-medium">{file.name}</span>
        <span className="file-size">{file.expired ? "File expired" : fileSize(file.size)}</span>
      </span>
    </>
  );
  if (file.expired) return <div className="file"><span className="file-body mr-3">{content}</span></div>;
  if (!open) return <SaveLink file={file} className="file">{saving => <><span className="file-body">{content}</span><span className="file-save"><SaveMark saving={saving} /></span></>}</SaveLink>;
  return (
    <div {...place} className="file">
      <button {...about} onClick={event => open(file, event.currentTarget.parentElement!)} className="file-body">{content}</button>
      <SaveLink file={file} className="file-save">{saving => <SaveMark saving={saving} />}</SaveLink>
    </div>
  );
}

/** Past the very first frame, which is often black. */
const POSTER_AT_S = 0.1;

function Poster({ url }: { url: string }) {
  const film = useRef<HTMLVideoElement>(null);
  const [seconds, setSeconds] = useState<number | null>(null);
  // A film the browser has already may load before it is on the page, where React does not hear of it.
  useEffect(() => setSeconds(film.current!.readyState > 0 ? film.current!.duration : null), []);
  return (
    <span className="poster">
      <video ref={film} src={`${url}#t=${POSTER_AT_S}`} preload="metadata" muted playsInline tabIndex={-1} onDurationChange={(event) => setSeconds(event.currentTarget.duration)} />
      <span className="poster-play"><Icon icon={PlayIcon} size={22} /></span>
      {seconds !== null && Number.isFinite(seconds) && <span className="poster-time">{clock(seconds)}</span>}
    </span>
  );
}

function clock(seconds: number): string {
  const whole = Math.round(seconds);
  const [h, m, s] = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, String(whole % 60).padStart(2, "0")];
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** Opens the files of the chat within it, each out of its own place there, and leads from one to the next. */
export function FilePreviews({ children }: { children: ReactNode }) {
  const chat = useRef<HTMLDivElement>(null);
  const [opened, setOpened] = useState<{ files: FileSource[]; index: number; link: HTMLElement | null } | null>(null);
  // A preview still asks for its place as it goes away together with the chat.
  const places = () => [...(chat.current?.querySelectorAll<HTMLElement>("[data-file]") ?? [])];
  const [open] = useState((): Open => (file, from) => {
    const index = places().indexOf(from);
    setOpened(index < 0 ? { files: [file], index: 0, link: from } : { files: places().map(place => shown.get(place)!), index, link: null });
  });
  return (
    <>
      <div ref={chat} className="flex min-h-0 min-w-0 flex-1 flex-col"><OpenPreview value={open}>{children}</OpenPreview></div>
      {opened && (
        <Viewer files={opened.files} start={opened.index} onClose={() => setOpened(null)}
          placeOf={file => opened.link ?? places().find(place => shown.get(place)!.key === ("key" in file && file.key)) ?? null} />
      )}
    </>
  );
}
