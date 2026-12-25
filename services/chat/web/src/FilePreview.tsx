import {
  ArrowLeft01Icon, ArrowRight01Icon, BrowserIcon, Cancel01Icon, Doc01Icon, Download01Icon, File02Icon, GridTableIcon, Image01Icon,
  ArrowExpand01Icon, ArrowShrink01Icon, MusicNote01Icon, Pdf01Icon, PlayCircleIcon, Ppt01Icon, SourceCodeIcon, WorkflowSquare01Icon,
} from "@hugeicons/core-free-icons";
import { Component, createContext, lazy, Suspense, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { AttachmentRef } from "../../src/clientwire";
import { extension } from "../../src/fileTypes";
import { fileKind, isLarge, previewKind, type PreviewKind } from "./preview";
import { Arriving, Loading } from "./previewFile";
import { attachmentUrl, fileSize, previewable } from "./uploads";
import { Button, buttonClass, IconButton } from "./ui/button";
import { CopyButton } from "./ui/copy";
import { Icon } from "./ui/icon";

class PreviewBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <p role="alert" className="m-auto p-5 text-14 text-ink-2">Couldn’t show this preview. Try reopening the file.</p> : this.props.children;
  }
}

const Content = lazy(() => import("./PreviewContent"));
type FileSource = AttachmentRef | { name: string; url: string };
type Selection = { files: FileSource[]; index: number };
const CurrentFile = createContext<string | null>(null);
export const OpenPreview = createContext<((selection: Selection) => void) | null>(null);

function fileIcon(kind?: PreviewKind) {
  switch (kind) {
    case "audio": return MusicNote01Icon;
    case "video": return PlayCircleIcon;
    case "image": case "svg": return Image01Icon;
    case "diagram": return WorkflowSquare01Icon;
    case "html": case "react": return BrowserIcon;
    case "code": return SourceCodeIcon;
    case "table": case "sheet": return GridTableIcon;
    case "pdf": return Pdf01Icon;
    case "document": return Doc01Icon;
    case "slides": return Ppt01Icon;
    default: return File02Icon;
  }
}

export function Attachments({ items }: { items?: AttachmentRef[] }) {
  const open = useContext(OpenPreview);
  const current = useContext(CurrentFile);
  if (!items?.length) return null;
  const files = items.filter(file => previewKind(file));
  return (
    <div className="attachments">
      {items.map(file => {
        const url = attachmentUrl(file.key);
        const kind = previewKind(file);
        const thumb = previewable(file.mime) && !isLarge(file);
        const content = thumb ? <img src={url} alt={file.name} loading="lazy" /> : (
          <>
            <Icon icon={fileIcon(fileKind(file))} size={20} className="text-ink-2" />
            <span className="grid min-w-0 gap-0.5 text-left">
              <span className="file-name font-medium">{file.name}</span>
              <span className="file-size">{extension(file.name).toUpperCase() || "File"} · {fileSize(file.size)}</span>
            </span>
          </>
        );
        if (!kind || !open) return <a key={file.key} className="file" href={url} download={file.name} aria-label={`Download ${file.name}`}>{content}<Icon icon={Download01Icon} size={16} /></a>;
        return (
          <button key={file.key} type="button" className={thumb ? "thumb" : "file"} aria-label={`Preview ${file.name}`} title={file.name} aria-current={file.key === current || undefined}
            onClick={() => open({ files, index: files.indexOf(file) })}>
            {content}
          </button>
        );
      })}
    </div>
  );
}

export function FilePreviews({ children }: { children: ReactNode }) {
  const [selection, select] = useState<Selection | null>(null);
  const file = selection?.files[selection.index];
  return (
    <>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <OpenPreview value={select}>
          <CurrentFile value={file && "key" in file ? file.key : null}>{children}</CurrentFile>
        </OpenPreview>
      </div>
      {selection && <PreviewPanel selection={selection} select={select} />}
    </>
  );
}

function PreviewPanel({ selection, select }: { selection: Selection; select: (value: Selection | null) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [expanded, expand] = useState(false);
  const [compact, setCompact] = useState(false);
  const { files, index } = selection;
  const source = files[index]!;
  const move = (by: number) => select({ files, index: index + by });

  useLayoutEffect(() => {
    const room = dialog.current!.parentElement!;
    const measure = () => setCompact(room.clientWidth < 880);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(room);
    return () => observer.disconnect();
  }, []);
  const fullscreen = expanded || compact;
  useLayoutEffect(() => {
    const el = dialog.current!;
    if (fullscreen) el.showModal();
    else el.show();
    el.focus({ preventScroll: true });
    return () => el.close();
  }, [fullscreen]);

  return (
    <dialog ref={dialog} className="preview-panel" aria-label={`Preview ${source.name}`}
      onCancel={event => { event.preventDefault(); select(null); }}
      onKeyDown={event => {
        if (event.defaultPrevented || document.fullscreenElement) return;
        if (event.key === "Escape") {
          event.preventDefault();
          select(null);
        } else if (event.target === dialog.current) {
          if (event.key === "ArrowLeft" && index > 0) move(-1);
          if (event.key === "ArrowRight" && index + 1 < files.length) move(1);
        }
      }}>
      <FileView key={"key" in source ? source.key : source.url} source={source} position={files.length > 1 && (
        <div className="flex shrink-0 items-center text-12 text-ink-3 tabular-nums">
          <IconButton label="Previous file" icon={ArrowLeft01Icon} disabled={index === 0} onClick={() => move(-1)} />
          {index + 1} / {files.length}
          <IconButton label="Next file" icon={ArrowRight01Icon} disabled={index === files.length - 1} onClick={() => move(1)} />
        </div>
      )} actions={
        <>
          {!compact && <IconButton icon={expanded ? ArrowShrink01Icon : ArrowExpand01Icon} label={expanded ? "Show chat" : "Expand preview"} onClick={() => expand(!expanded)} />}
          <IconButton icon={Cancel01Icon} label="Close preview" onClick={() => select(null)} />
        </>
      } />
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

function FileView({ source, position, actions }: { source: FileSource; position: ReactNode; actions: ReactNode }) {
  const [file, setFile] = useState<AttachmentRef | null>("key" in source ? source : null);
  const [error, fail] = useState("");
  const [attempt, retry] = useState(0);
  const [text, setText] = useState("");
  const [sending, setSending] = useState<Sending | null>(null);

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

  // A stored file is deleted in the end, which no player or reader can tell from a damaged one.
  function failed(why: string) {
    fetch(attachmentUrl(file!.key), { headers: { range: "bytes=0-0" } }).then(
      ({ status }) => fail(status === 404 ? "This file isn’t kept any more. Ask the bot to send it again." : why),
      () => fail(why),
    );
  }

  const kind = previewKind(file ?? source);
  const looks = fileKind(file ?? source);
  const loading = <Loading>{!file && "Opening from the bot’s computer…"}</Loading>;
  return (
    <>
      <header className="flex h-11 shrink-0 items-center gap-1 border-0 border-b border-solid border-line pr-2 pl-4 pointer-coarse:h-13">
        <Icon icon={fileIcon(looks)} size={18} className="mr-1.5 text-ink-2" />
        <h2 className="m-0 mr-auto min-w-0 truncate text-14 font-medium" title={source.name}>{source.name}</h2>
        {position}
        {text && <CopyButton size="md" value={text} label="Copy text" />}
        {file && (
          <a href={attachmentUrl(file.key)} download={file.name} aria-label="Download original" title={`Download original (${fileSize(file.size)})`}
            className="reach grid size-6.5 shrink-0 place-items-center rounded-sm text-ink-3 outline-none hover:bg-subtle hover:text-ink focus-visible:shadow-focus pointer-coarse:size-9 pointer-coarse:rounded-full pointer-coarse:[&>svg]:size-6">
            <Icon icon={Download01Icon} />
          </a>
        )}
        {actions}
      </header>
      {error ? (
        <div className="m-auto max-w-96 p-6 text-center">
          <p role="alert" className="mt-0 text-14 text-ink-2">{error}</p>
          <Button onClick={() => { fail(""); setSending(null); retry(attempt + 1); }}>Try again</Button>
        </div>
      ) : !file ? (
        sending ? <Arriving {...sending} /> : loading
      ) : kind ? (
        <PreviewBoundary>
          <Suspense fallback={loading}><Content file={file} kind={kind} fail={failed} onText={setText} /></Suspense>
        </PreviewBoundary>
      ) : (
        <div className="m-auto max-w-96 p-6 text-center">
          <p className="mt-0 text-14 text-ink-2">{looks ? "This file is too large to preview." : "No preview available for this file."}</p>
          <a href={attachmentUrl(file.key)} download={file.name} className={buttonClass()}><Icon icon={Download01Icon} />Download ({fileSize(file.size)})</a>
        </div>
      )}
    </>
  );
}
