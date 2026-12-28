import { ArrowLeft01Icon, ArrowRight01Icon, Cancel01Icon, Download01Icon } from "@hugeicons/core-free-icons";
import { Component, lazy, type ReactNode, Suspense, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import type { AttachmentRef } from "../../src/clientwire";
import { Film } from "./Film";
import { Photo } from "./Photo";
import { type OnStand, Picture } from "./Picture";
import { fileKind, type PreviewKind, previewKind } from "./preview";
import { Arriving, Loading, warm } from "./previewFile";
import { PreviewMotion } from "./previewMotion";
import { Arrived, SaveLink, SaveMark } from "./SaveLink";
import type { Saving } from "./saving";
import { type Still, stillOf } from "./still";
import { attachmentUrl, fileSize } from "./uploads";
import { useDragAway } from "./useDragAway";
import { Button, buttonClass, IconButton } from "./ui/button";
import { CopyButton } from "./ui/copy";
import { Icon } from "./ui/icon";
import { isTouch } from "./ui/media";

class PreviewBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <p role="alert" className="m-auto p-5 text-14 text-ink-2">Couldn’t show this preview. Try reopening the file.</p> : this.props.children;
  }
}

const loadContent = () => import("./PreviewContent");
const Content = lazy(loadContent);

export type FileSource = AttachmentRef | { name: string; url: string };

interface ViewerProps {
  files: readonly FileSource[];
  start: number;
  /** Where the chat shows the file, or the link that names it. */
  placeOf: (file: FileSource) => HTMLElement | null;
  onClose: () => void;
}

const isOutside = (target: EventTarget) => (target as Element).matches(".viewer:not([data-dark]) :is(.viewer-back, .viewer-bar, [data-empty])");
const OWN_KEYS = "video, audio, input, textarea, select, [contenteditable]";

/** A file over the whole page. It grows out of its place in the chat, and shrinks back into it. */
export function Viewer({ files, start, placeOf, onClose }: ViewerProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [motion] = useState(() => new PreviewMotion());
  const [{ index, by }, show] = useState<{ index: number; by?: number }>({ index: start });
  // What is in a dialog has no size to grow to until the dialog is open.
  const [open, setOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [bare, setBare] = useState(false);
  const source = files[index]!;
  const kind = previewKind(source);
  const place = useEffectEvent(() => placeOf(source));

  useLayoutEffect(() => {
    const origin = place();
    if (document.activeElement?.matches(":disabled")) dialog.current!.focus({ preventScroll: true });
    if (!origin?.matches("[data-file]")) return;
    origin.toggleAttribute("data-away", true);
    return () => origin.removeAttribute("data-away");
  }, [source]);

  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    el.focus({ preventScroll: true });
    setOpen(true);
    void loadContent();
    return () => {
      const origin = place();
      const card = origin?.querySelector<HTMLElement>("button") ?? origin;
      el.close();
      // `close` may have focused the card itself, with the ring that a finger should not get.
      if (isTouch()) card?.blur();
      card?.focus({ preventScroll: true, ...(isTouch() && { focusVisible: false }) });
    };
  }, []);

  function step(way: number) {
    if (!leaving && files[index + way]) show({ index: index + way, by: way });
  }

  async function close() {
    if (leaving) return;
    setLeaving(true);
    const origin = placeOf(source);
    if (by !== undefined) origin?.scrollIntoView({ block: "nearest" });
    await motion.leave(origin, stillOf(origin)?.frame);
    onClose();
  }

  // A selection that ends beside a page is a click there too.
  const pressedOutside = useRef(false);
  const dragging = useDragAway(dialog, motion, { onAway: () => void close(), onStep: step });

  return (
    <dialog ref={dialog} tabIndex={-1} className="viewer" data-leaving={leaving || undefined} data-bare={bare || undefined} data-dark={(isTouch() && (kind === "image" || kind === "video")) || undefined} aria-label={`Preview ${source.name}`} {...dragging}
      onCancel={event => { event.preventDefault(); void close(); }}
      onClose={event => { if (!event.currentTarget.open) onClose(); }}
      onMouseDown={event => { pressedOutside.current = isOutside(event.target); }}
      onClick={event => { if (pressedOutside.current && isOutside(event.target)) void close(); }}
      onKeyDown={event => {
        if (event.defaultPrevented || document.fullscreenElement || (event.target as Element).closest(OWN_KEYS)) return;
        if (event.key === "ArrowLeft") step(-1);
        if (event.key === "ArrowRight") step(1);
      }}>
      <div className="viewer-back" />
      {open && <FileView key={"key" in source ? source.key : source.url} source={source} by={by} motion={motion} placeOf={placeOf} onTap={() => setBare(now => !now)} onClose={() => void close()}
        steps={files.length > 1 && (
          <div className="flex shrink-0 items-center text-13 text-ink-3 tabular-nums">
            <IconButton label="Previous file" icon={ArrowLeft01Icon} disabled={index === 0} onClick={() => step(-1)} className="viewer-step" />
            {index + 1} / {files.length}
            <IconButton label="Next file" icon={ArrowRight01Icon} disabled={index === files.length - 1} onClick={() => step(1)} className="viewer-step" />
          </div>
        )} />}
    </dialog>
  );
}

type Sending = { sent: number; size: number };

const MISSED_LIMIT = 5;

/** Waits for the bot's computer to send a file, asking again while it is on its way. */
async function arrive(url: string, signal: AbortSignal, onSending: (sending: Sending) => void): Promise<AttachmentRef | { error: string }> {
  let moving = false;
  for (let missed = 0; ;) {
    try {
      const response = await fetch(`${url}&ref${moving ? "&again" : ""}`, { signal });
      const result: AttachmentRef | { error: string } | { sending: Sending } = await response.json();
      if (!("sending" in result)) return result;
      moving = true;
      missed = 0;
      onSending(result.sending);
    } catch (error) {
      if (signal.aborted || !moving || ++missed === MISSED_LIMIT) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
}

interface FileViewProps {
  source: FileSource;
  /** How many files on from the one before it, unless it is the one that was opened. */
  by: number | undefined;
  motion: PreviewMotion;
  placeOf: ViewerProps["placeOf"];
  steps: ReactNode;
  onTap: () => void;
  onClose: () => void;
}

function FileView({ source, by, motion, placeOf, steps, onTap, onClose }: FileViewProps) {
  const [file, setFile] = useState<AttachmentRef | null>("key" in source ? source : null);
  const [error, fail] = useState("");
  const [attempt, retry] = useState(0);
  const [text, setText] = useState("");
  const [sending, setSending] = useState<Sending | null>(null);
  const [standing, setStanding] = useState(false);
  const [still] = useState((): Still | null => stillOf(placeOf(source)));

  useEffect(() => {
    if ("key" in source || file) return;
    const controller = new AbortController();
    void arrive(source.url, controller.signal, setSending).then(
      (result) => {
        if (controller.signal.aborted) return;
        if ("error" in result) fail(result.error);
        else setFile(result);
      },
      () => { if (!controller.signal.aborted) fail("Couldn’t reach the bot’s computer."); },
    );
    return () => controller.abort();
  }, [source, file, attempt]);

  useEffect(() => { if (file) warm(file); }, [file]);

  // A stored file is deleted in the end, which no player or reader can tell from a damaged one.
  function failed(why: string) {
    fetch(attachmentUrl(file!.key), { headers: { range: "bytes=0-0" } }).then(
      ({ status }) => fail(status === 404 ? "This file is no longer available. Attach it again or ask the bot for a new copy." : why),
      () => fail(why),
    );
  }

  const kind = previewKind(file ?? source);
  const follows = error !== "" || attempt > 0 || (file !== null && !("key" in source));
  const stand: OnStand = surface => {
    setStanding(false);
    return motion.enter(surface, { origin: placeOf(source), follows, by }, () => setStanding(true));
  };
  const loading = <Loading>{!file && "Opening from the bot’s computer…"}</Loading>;

  function content() {
    if (error) {
      return (
        <div className="m-auto max-w-96 p-8 text-center">
          <p role="alert" className="mt-0 text-14 text-ink-2">{error}</p>
          <Button onClick={() => { fail(""); setSending(null); retry(attempt + 1); }}>Try again</Button>
        </div>
      );
    }
    if (!file) return sending ? <Arriving {...sending} /> : loading;
    if (!kind) {
      return (
        <div className="m-auto max-w-96 p-8 text-center">
          <p className="mt-0 text-14 text-ink-2">{fileKind(file) ? "This file is too large to preview." : "No preview available for this file."}</p>
          <SaveLink file={file} className={buttonClass()}>{saving => <SaveWords saving={saving} size={file.size} />}</SaveLink>
        </div>
      );
    }
    return standing ? <PreviewBoundary><Suspense fallback={loading}><Content file={file} kind={kind} fail={failed} onText={setText} /></Suspense></PreviewBoundary> : null;
  }

  function surface() {
    if (file && !error && kind === "image") {
      const picture = { src: attachmentUrl(file.key), name: file.name, size: still?.size, onStand: stand, onError: () => failed("Couldn’t display this image.") };
      return isTouch() ? <Photo {...picture} standing={standing} onTap={onTap} onAway={onClose} /> : <Picture {...picture} />;
    }
    if (file && !error && kind === "video") return <Film src={attachmentUrl(file.key)} name={file.name} still={still} standing={standing} autoPlay={by === undefined} onStand={stand} onError={() => failed("Couldn’t play this file. The format or codec may be unsupported.")} />;
    const size = error || !file || !kind || kind === "audio" ? "note" : READ.has(kind) ? "page" : "wide";
    return <Paper key={size} size={size} onStand={stand}>{content()}</Paper>;
  }

  return (
    <>
      {surface()}
      <header data-drag className="viewer-bar">
        <h2 className="m-0 min-w-0 truncate text-14 font-medium" title={source.name}>{source.name}</h2>
        {file && <span className="shrink-0 text-13 text-ink-3 max-md:hidden">{fileSize(file.size)}</span>}
        <div className="ml-auto flex shrink-0 items-center gap-1 pointer-coarse:gap-1.5">
          {steps}
          {text && <CopyButton size="md" value={text} label="Copy text" />}
          {file && (
            <SaveLink file={file} className="reach m-0 grid h-6.5 min-w-6.5 shrink-0 cursor-pointer place-items-center rounded-sm border-0 bg-transparent p-0 font-sans text-ink-3 outline-none hover:bg-hover hover:text-ink focus-visible:shadow-focus pointer-coarse:h-9 pointer-coarse:min-w-9 pointer-coarse:rounded-full pointer-coarse:[&>svg]:size-6">
              {saving => <SaveMark saving={saving} />}
            </SaveLink>
          )}
          <IconButton icon={Cancel01Icon} label="Close preview" onClick={onClose} />
        </div>
      </header>
    </>
  );
}

function SaveWords({ saving, size }: { saving: Saving | undefined; size: number }) {
  if (saving?.phase === "ready") return "Save";
  if (saving?.phase === "failed") return "Try again";
  if (saving) return <><Arrived percent={saving.percent} size={18} />Downloading {saving.percent}%</>;
  return <><Icon icon={Download01Icon} />Download ({fileSize(size)})</>;
}

const READ = new Set<PreviewKind>(["pdf", "document", "markdown", "text"]);

/** The sheet that a file opens on, a small one for a few words about it. */
function Paper({ size, onStand, children }: { size: "note" | "page" | "wide"; onStand: OnStand; children: ReactNode }) {
  const paper = useRef<HTMLDivElement>(null);
  const stand = useEffectEvent(onStand);
  useLayoutEffect(() => stand(paper.current!), []);
  return <div ref={paper} data-surface className={`viewer-paper viewer-${size}`}>{children}</div>;
}
