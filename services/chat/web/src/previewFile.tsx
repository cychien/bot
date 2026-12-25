import { useEffect, useEffectEvent, useState } from "react";
import type { AttachmentRef } from "../../src/clientwire";
import { attachmentUrl } from "./uploads";
import { Spinner } from "./ui/spinner";

export interface PreviewProps {
  file: AttachmentRef;
  fail: (error: string) => void;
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

/** Shown only when a file takes long enough for the wait to be felt. */
export function Loading({ children }: { children?: string | false }) {
  return (
    <div role="status" aria-label="Loading preview" className="m-auto flex animate-[fade-in_180ms_250ms_both] items-center gap-3 p-6 text-14 text-ink-2">
      <Spinner size={20} />
      {children}
    </div>
  );
}
