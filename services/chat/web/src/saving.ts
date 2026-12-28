import { useSyncExternalStore } from "react";
import type { AttachmentRef } from "../../src/clientwire";
import { extension } from "../../src/fileTypes";
import { attachmentUrl } from "./uploads";

export type Saving =
  | { readonly phase: "arriving"; readonly percent: number; readonly controller: AbortController }
  /** Whole, but too late for the tap that asked for it, so it waits for another. */
  | { readonly phase: "ready"; readonly whole: File }
  | { readonly phase: "failed" };

/** How long after a tap the share sheet may still open by itself. iOS refuses it after 5 s. */
const ANSWERS_MS = 3_000;
/** iOS holds about twice a file's size in memory to share it. */
const SHARES_BYTES = 200 * 1024 ** 2;
const FOLDER = "saving";
/** By then iOS has long made its own copy. */
const COPIED_MS = 10 * 60_000;

/** By file, so that every place that shows it tells the same, and closing one of them loses nothing. */
const savings = new Map<string, Saving>();
const watchers = new Set<() => void>();

function put(key: string, saving?: Saving): void {
  if (saving) savings.set(key, saving);
  else savings.delete(key);
  for (const watcher of watchers) watcher();
}

function watch(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => watchers.delete(watcher);
}

export function savingOf(key: string): Saving | undefined {
  return savings.get(key);
}

export function useSaving(key: string): Saving | undefined {
  const now = () => savingOf(key);
  return useSyncExternalStore(watch, now, now);
}

export function anySaving(): boolean {
  return [...savings.values()].some(({ phase }) => phase !== "failed");
}

/** For an app on an iPhone's home screen, where a download link would open a page that has no way back. */
export async function save(file: AttachmentRef): Promise<void> {
  const saving = savingOf(file.key);
  if (saving?.phase === "ready") return handOver(file, saving.whole);
  if (saving?.phase === "arriving") {
    saving.controller.abort();
    return put(file.key);
  }
  const asked = performance.now();
  const controller = new AbortController();
  const arriving = (percent: number) => put(file.key, { phase: "arriving", percent, controller });
  arriving(0);
  try {
    const whole = await bring(file, controller.signal, arriving);
    controller.signal.throwIfAborted();
    if (performance.now() - asked > ANSWERS_MS) put(file.key, { phase: "ready", whole });
    else await handOver(file, whole);
  } catch {
    if (!controller.signal.aborted) put(file.key, { phase: "failed" });
  }
}

async function bring({ key, name, mime, size }: AttachmentRef, signal: AbortSignal, arriving: (percent: number) => void): Promise<File> {
  const response = await fetch(attachmentUrl(key), { signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  let got = 0;
  let percent = 0;
  const body = response.body!.pipeThrough(new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
    transform(chunk, out) {
      got += chunk.byteLength;
      const now = Math.floor((got / size) * 100);
      if (now > percent && !signal.aborted) arriving(percent = now);
      out.enqueue(chunk);
    },
  }));
  if (size > SHARES_BYTES && writesToDisk()) {
    const handle = await (await savingFolder()).getFileHandle(`${crypto.randomUUID()}.${extension(name)}`, { create: true });
    await body.pipeTo(await handle.createWritable(), { signal });
    return handle.getFile();
  }
  return new File([await new Response(body).blob()], name, { type: mime });
}

async function handOver({ key, name, size }: AttachmentRef, whole: File): Promise<void> {
  put(key);
  if (size > SHARES_BYTES) return look(name, whole);
  try {
    await navigator.share({ files: [whole] });
  } catch (error) {
    const why = (error as DOMException).name;
    if (why === "NotAllowedError") put(key, { phase: "ready", whole });
    else if (why !== "AbortError") put(key, { phase: "failed" });
  }
}

/** iOS shows a file that the page itself holds in a view that can be closed. */
function look(name: string, whole: File): void {
  keepPlaces();
  const link = Object.assign(document.createElement("a"), { href: URL.createObjectURL(whole), download: name });
  link.click();
  setTimeout(() => {
    URL.revokeObjectURL(link.href);
    void savingFolder().then((folder) => folder.removeEntry(whole.name)).catch(() => {});
  }, COPIED_MS);
}

/** iOS lays the page out in another size before it comes back to it, which moves what was scrolled. */
function keepPlaces(): void {
  const places = [...document.querySelectorAll("*")].filter((el) => el.scrollTop).map((el) => [el, el.scrollTop] as const);
  window.addEventListener("pageshow", () => requestAnimationFrame(() => {
    for (const [el, top] of places) el.scrollTop = top;
  }), { once: true });
}

/** Safari does from version 26 on. */
const writesToDisk = () => "FileSystemFileHandle" in globalThis && "createWritable" in FileSystemFileHandle.prototype;

async function savingFolder(): Promise<FileSystemDirectoryHandle> {
  return (await navigator.storage.getDirectory()).getDirectoryHandle(FOLDER, { create: true });
}

/** Frees what the app was closed too early to remove. */
export async function forgetSaved(): Promise<void> {
  await (await navigator.storage.getDirectory()).removeEntry(FOLDER, { recursive: true }).catch(() => {});
}
