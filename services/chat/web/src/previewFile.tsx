import { useEffect, useEffectEvent, useState } from "react";
import type { AttachmentRef } from "../../src/clientwire";
import { readWhole } from "./preview";
import { attachmentUrl, fileSize } from "./uploads";
import { Spinner } from "./ui/spinner";

export interface PreviewProps {
  file: AttachmentRef;
  fail: (error: string) => void;
}

/** Has the browser fetch a file that will be read whole, so that it is there when its preview has opened. */
export function warm(file: AttachmentRef): void {
  if (readWhole(file)) void fetch(attachmentUrl(file.key)).then((response) => response.arrayBuffer()).catch(() => {});
}

/** What `read` makes of the file's bytes, once it has. `read` must keep its identity between renders. */
export function useFile<T>(file: AttachmentRef, read: (bytes: Uint8Array<ArrayBuffer>) => T | Promise<T>, onError: () => void): T | undefined {
  const [value, setValue] = useState<T>();
  const failed = useEffectEvent(onError);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const response = await fetch(attachmentUrl(file.key), { signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const result = await read(new Uint8Array(await response.arrayBuffer()));
      if (!controller.signal.aborted) setValue(() => result);
    }
    void load().catch(() => {
      if (!controller.signal.aborted) failed();
    });
    return () => controller.abort();
  }, [file, read]);
  return value;
}

/** A file that takes a while to arrive from the bot's computer. */
export function Arriving({ sent, size }: { sent: number; size: number }) {
  const part = sent / size;
  return (
    <div className="m-auto w-65 p-6 text-center">
      <p className="m-0 text-14 text-ink-2">Opening the file…</p>
      <div role="progressbar" aria-label="Received" aria-valuenow={Math.round(part * 100)} className="mt-4 h-1 overflow-hidden rounded-full bg-subtle">
        <div className="h-full origin-left rounded-full bg-hat transition-transform duration-1000 ease-linear motion-reduce:transition-none" style={{ transform: `scaleX(${part})` }} />
      </div>
      <p className="mt-2.5 mb-0 text-12 text-ink-3 tabular-nums">{fileSize(sent)} of {fileSize(size)}</p>
    </div>
  );
}

/** Shown only when a file takes long enough for the wait to be felt. */
export function Loading({ children }: { children?: string | false }) {
  return (
    <div role="status" aria-label="Loading preview" className="m-auto flex animate-[fade-in_180ms_250ms_both] items-center gap-3 p-6 text-14 text-ink-2">
      <Spinner size={20} />
      {children}
    </div>
  );
}
