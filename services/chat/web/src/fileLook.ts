import {
  BrowserIcon, Doc01Icon, File02Icon, GridTableIcon, Image01Icon, MusicNote01Icon, Pdf01Icon, PlayCircleIcon, Ppt01Icon, SourceCodeIcon, WorkflowSquare01Icon,
} from "@hugeicons/core-free-icons";
import type { PreviewKind } from "./preview";

export function fileIcon(kind?: PreviewKind) {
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

const BLUE = "bg-file-blue-soft text-file-blue";
const GREEN = "bg-file-green-soft text-file-green";
const PURPLE = "bg-file-purple-soft text-file-purple";

const TINTS: Partial<Record<PreviewKind, string>> = {
  html: BLUE, react: BLUE, code: BLUE, document: BLUE, markdown: BLUE,
  table: GREEN, sheet: GREEN,
  pdf: "bg-file-red-soft text-file-red",
  slides: "bg-file-orange-soft text-file-orange",
  audio: PURPLE, video: PURPLE, diagram: PURPLE,
};

export const fileTint = (kind?: PreviewKind) => (kind && TINTS[kind]) ?? "bg-subtle text-ink-2";
