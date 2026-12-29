import { lazy, useEffect, useEffectEvent, useRef, useState } from "react";
import { extension } from "../../src/fileTypes";
import { Picture } from "./Picture";
import { BLANK, type PreviewKind } from "./preview";
import { Loading, type PreviewProps, useFile } from "./previewFile";
import RichText from "./RichText";
import { attachmentUrl } from "./uploads";

const Code = lazy(() => import("./SkillFileEditor"));
const Pdf = lazy(() => import("./PdfPreview"));
const Document = lazy(() => import("./DocumentPreview"));
const Slides = lazy(() => import("./SlidesPreview"));
const Sheet = lazy(() => import("./SheetPreview"));
const Table = lazy(() => import("./TablePreview"));

interface Props extends PreviewProps {
  kind: PreviewKind;
  /** Given the file's words, when it is one to read rather than to look at. */
  onText: (text: string) => void;
}

const reading = "min-h-0 flex-1 overflow-auto overscroll-contain select-text px-5 py-6 sm:px-10 sm:py-9";

export default function PreviewContent({ file, kind, fail, onText }: Props) {
  switch (kind) {
    case "audio":
      return (
        <div className="m-auto w-full p-5">
          <audio src={`${attachmentUrl(file.key)}?preview`} controls aria-label={file.name} onError={() => fail("Couldn’t play this file. The format or codec may be unsupported.")} className="block w-full" />
        </div>
      );
    case "pdf":
      return <Pdf file={file} fail={fail} />;
    case "document":
      return <Document file={file} fail={fail} />;
    case "slides":
      return <Slides file={file} fail={fail} />;
    case "sheet":
      return <Sheet file={file} fail={fail} />;
    default:
      return <TextPreview file={file} kind={kind} fail={fail} onText={onText} />;
  }
}

function decode(bytes: Uint8Array): string {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (text.includes("\0")) throw new Error("Not text");
  return text;
}

const SLOW_TO_RENDER = 250_000;

function TextPreview({ file, kind, fail, onText }: Props) {
  const text = useFile(file, decode, () => fail("Couldn’t read this file as UTF-8 text."));
  const [broken, setBroken] = useState(false);
  const large = (kind === "markdown" || kind === "react" || kind === "diagram") && (text?.length ?? 0) > SLOW_TO_RENDER;
  const code = kind === "code" || large || broken;
  const readable = code || kind === "markdown" || kind === "text";
  const read = useEffectEvent(onText);
  useEffect(() => {
    if (text?.trim() && readable) read(text);
  }, [text, readable]);

  if (text === undefined) return <Loading />;
  if (!text.trim()) return <p className="m-auto text-14 text-ink-3">This file is empty.</p>;
  if (code) {
    return (
      <>
        {kind !== "code" && <p role="status" className="m-0 border-0 border-b border-solid border-line bg-surface px-4 py-2 text-13 text-ink-2">{large ? "This file is too large to render, so here is its text." : "This file can’t run in a preview, so here is its code."}</p>}
        <Code file={{ path: file.name, text }} readOnly />
      </>
    );
  }
  switch (kind) {
    case "text":
      return <div className={reading}><div className="mx-auto max-w-180 text-15 leading-relaxed whitespace-pre-wrap wrap-anywhere">{text}</div></div>;
    case "markdown":
      return <div className={reading}><article className="reply"><RichText card file>{text}</RichText></article></div>;
    case "table":
      return <Table text={text} separator={extension(file.name) === "tsv" || file.mime === "text/tab-separated-values" ? "\t" : ","} />;
    case "svg":
      return <Picture src={svgUrl(text)} name={file.name} drawing onError={() => setBroken(true)} />;
    case "diagram":
      return <Diagram text={text} name={file.name} onBroken={() => setBroken(true)} />;
    default:
      return <Running text={text} react={kind === "react"} name={file.name} onBroken={() => setBroken(true)} />;
  }
}

const svgUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

/** The outcome of slow or lazily loaded work on `text`. */
function useRendered(render: () => Promise<string>, text: string, onBroken: () => void): string | undefined {
  const [result, setResult] = useState<string>();
  const start = useEffectEvent(render);
  const failed = useEffectEvent(onBroken);
  useEffect(() => {
    let active = true;
    start().then(value => active && setResult(value), () => active && failed());
    return () => { active = false; };
  }, [text]);
  return result;
}

function Diagram({ text, name, onBroken }: { text: string; name: string; onBroken: () => void }) {
  const svg = useRendered(async () => (await import("beautiful-mermaid")).renderMermaidSVG(text, { transparent: true }), text, onBroken);
  return svg ? <Picture src={svgUrl(svg)} name={name} drawing onError={onBroken} /> : <Loading />;
}

const POLICY = "default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";

function Running({ text, react, name, onBroken }: { text: string; react: boolean; name: string; onBroken: () => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  const page = useRendered(async () => react ? (await import("./componentPage")).componentPage(text) : text, text, onBroken);
  const blank = useEffectEvent(onBroken);
  useEffect(() => {
    if (!react) return;
    const listen = (event: MessageEvent) => {
      if (event.source === frame.current?.contentWindow && event.data === BLANK) blank();
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, [react]);

  return page === undefined ? <Loading /> : (
    <iframe ref={frame} title={name} sandbox="allow-scripts" referrerPolicy="no-referrer" onLoad={() => setReady(true)}
      className={`min-h-0 w-full flex-1 border-0 bg-white transition-opacity ${ready ? "" : "opacity-0"}`}
      srcDoc={`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${POLICY}"><meta name="referrer" content="no-referrer">${page}`} />
  );
}
