import { SourceCodeIcon, ViewIcon } from "@hugeicons/core-free-icons";
import { lazy, useEffect, useState } from "react";
import type { AttachmentRef } from "../../src/clientwire";
import { extension } from "../../src/fileTypes";
import type { PreviewKind } from "./preview";
import RichText from "./RichText";
import { attachmentUrl } from "./uploads";
import { Button } from "./ui/button";
import { CopyButton } from "./ui/copy";
import { Spinner } from "./ui/spinner";

const Source = lazy(() => import("./SkillFileEditor"));
const Pdf = lazy(() => import("./PdfPreview"));
const Office = lazy(() => import("./OfficePreview"));
const Table = lazy(() => import("./TablePreview"));

interface Props {
  file: AttachmentRef;
  kind: PreviewKind;
  fail: (error: string) => void;
}

const centered = "m-auto flex min-h-0 w-full flex-1 items-center justify-center overflow-auto bg-canvas p-4";
const reading = "min-h-0 flex-1 overflow-auto overscroll-contain p-5 md:p-8";

export default function PreviewContent({ file, kind, fail }: Props) {
  const url = attachmentUrl(file.key);
  const media = { src: url + "?preview", controls: true, "aria-label": file.name, onError: () => fail("Couldn’t play this file. The format or codec may be unsupported.") };
  switch (kind) {
    case "video":
      return <div className={centered}><video {...media} playsInline className="max-h-full w-full rounded-lg bg-black" /></div>;
    case "audio":
      return <div className={centered}><audio {...media} className="w-full max-w-120" /></div>;
    case "image":
      return <div className={centered}><img src={url} alt={file.name} className="max-h-full max-w-full object-contain" onError={() => fail("Couldn’t display this image.")} /></div>;
    case "pdf":
      return <Pdf url={url + "?preview"} fail={fail} />;
    case "office":
      return <Office file={file} fail={fail} />;
    default:
      return <TextPreview file={file} kind={kind} fail={fail} />;
  }
}

function TextPreview({ file, kind, fail }: Props) {
  const [text, setText] = useState<string>();
  const [source, showSource] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const response = await fetch(attachmentUrl(file.key), { signal: controller.signal });
      if (!response.ok) throw new Error();
      const value = new TextDecoder("utf-8", { fatal: true }).decode(await response.arrayBuffer());
      if (value.includes("\0")) throw new Error();
      setText(value);
    }
    void load().catch(() => {
      if (!controller.signal.aborted) fail("Couldn’t read this file as UTF-8 text.");
    });
    return () => controller.abort();
  }, [file, fail]);

  if (text === undefined) return <div className="m-auto"><Spinner size={24} /></div>;
  if (!text.trim()) return <p className="m-auto text-14 text-ink-3">This file is empty.</p>;
  const plain = kind === "code" || kind === "text";
  const large = (kind === "markdown" || kind === "react" || kind === "diagram") && text.length > 250_000;
  const raw = source || plain || large;
  return (
    <>
      <div className="flex shrink-0 items-center gap-2 border-0 border-b border-solid border-line bg-surface px-4 py-1.5">
        {!plain && !large && <Button size="sm" variant="ghost" icon={source ? ViewIcon : SourceCodeIcon} onClick={() => showSource(!source)}>{source ? "Show preview" : "View source"}</Button>}
        {large && <span className="text-12 text-ink-2">Showing source for this large file</span>}
        <div className="ml-auto"><CopyButton value={text} label="Copy text" /></div>
      </div>
      {kind === "text" ? (
        <div className={reading}><div className="whitespace-pre-wrap leading-relaxed wrap-anywhere">{text}</div></div>
      ) : raw ? (
        <Source file={{ path: file.name, text }} readOnly />
      ) : kind === "markdown" ? (
        <div className={reading}><article className="reply"><RichText card>{text}</RichText></article></div>
      ) : kind === "table" ? (
        <Table text={text} separator={extension(file.name) === "tsv" || file.mime === "text/tab-separated-values" ? "\t" : ","} />
      ) : <Rendered text={text} kind={kind} name={file.name} />}
    </>
  );
}

function Rendered({ text, kind, name }: { text: string; kind: PreviewKind; name: string }) {
  const [content, setContent] = useState<string>();
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    async function render() {
      if (kind === "diagram") {
        const { renderMermaidSVG } = await import("beautiful-mermaid");
        return renderMermaidSVG(text);
      }
      if (kind === "react") {
        const { componentPage } = await import("./componentPage");
        return componentPage(text);
      }
      return text;
    }
    void render().then(result => active && setContent(result), () => active && setError(true));
    return () => { active = false; };
  }, [text, kind]);

  if (error) return <p role="alert" className="m-auto p-5 text-14 text-ink-2">Couldn’t render this file. View the source to read it.</p>;
  if (!content) return <div className="m-auto"><Spinner size={24} /></div>;
  if (kind === "svg" || kind === "diagram") {
    return (
      <div className={centered}>
        <img alt={name} className="max-h-full max-w-full object-contain" onError={() => setError(true)} src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}`} />
      </div>
    );
  }
  const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";
  return (
    <iframe title={name} sandbox="allow-scripts" referrerPolicy="no-referrer" className="min-h-0 w-full flex-1 border-0"
      srcDoc={`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="referrer" content="no-referrer">${content}`} />
  );
}
