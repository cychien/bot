import { Download01Icon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";
import type { AttachmentRef } from "../../src/clientwire";
import { type Saving, save, useSaving } from "./saving";
import { attachmentUrl } from "./uploads";
import { Icon } from "./ui/icon";
import { isHomeScreenApp } from "./ui/media";
import { useLasting } from "./ui/motion";

const DOES: Record<Saving["phase"], string> = { arriving: "Stop downloading", ready: "Save", failed: "Try again to download" };

export function SaveLink({ file, className, children }: { file: AttachmentRef; className: string; children: (saving?: Saving) => ReactNode }) {
  const saving = useSaving(file.key);
  if (!isHomeScreenApp()) return <a href={attachmentUrl(file.key)} download={file.name} aria-label={`Download ${file.name}`} title="Download" className={className}>{children()}</a>;
  return <button type="button" onClick={() => void save(file)} aria-label={`${saving ? DOES[saving.phase] : "Download"} ${file.name}`} className={className}>{children(saving)}</button>;
}

export function SaveMark({ saving }: { saving: Saving | undefined }) {
  const slow = useLasting(saving?.phase === "arriving", 250);
  if (saving?.phase === "ready" || saving?.phase === "failed") {
    return <span className="grid h-8 animate-fade-in place-items-center rounded-full bg-ink px-3.5 text-14 font-medium text-white">{saving.phase === "ready" ? "Save" : "Retry"}</span>;
  }
  return saving && slow ? <Arrived percent={saving.percent} /> : <Icon icon={Download01Icon} size={18} />;
}

export function Arrived({ percent, size = 24 }: { percent: number; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" aria-hidden="true" className="shrink-0 animate-fade-in">
      <circle cx="12" cy="12" r="10" opacity="0.2" />
      <circle cx="12" cy="12" r="10" pathLength="100" strokeDasharray="100" strokeDashoffset={100 - percent} strokeLinecap="round" transform="rotate(-90 12 12)" className="transition-[stroke-dashoffset] duration-300 ease-linear" />
      <rect x="8.5" y="8.5" width="7" height="7" rx="1.5" fill="currentColor" stroke="none" />
    </svg>
  );
}
