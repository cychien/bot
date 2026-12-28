import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttachmentRef } from "../../src/clientwire";
import { save, savingOf } from "../src/saving";

const MB = 1024 ** 2;
let files = 0;
const newFile = (size = 4): AttachmentRef => ({ key: `file-${++files}`, name: "報告 v2.png", mime: "image/png", size });
const phaseOf = (file: AttachmentRef) => savingOf(file.key)?.phase;
const refusal = (name: string) => Promise.reject(new DOMException("no", name));

const share = vi.fn<(data: { files: File[] }) => Promise<void>>();
let clock = 0;
/** Lets the file arrive, `after` ms from the tap. */
let arrive: (after: number, status?: number) => void;

beforeEach(() => {
  share.mockReset().mockResolvedValue();
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.stubGlobal("navigator", { share });
  vi.stubGlobal("fetch", (_url: string, { signal }: { signal: AbortSignal }) => new Promise<Response>((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
    arrive = (after, status = 200) => {
      clock += after;
      resolve(new Response("data", { status }));
    };
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("save", () => {
  it("opens the share sheet with the file under its own name", async () => {
    const file = newFile();
    const saved = save(file);
    expect(savingOf(file.key)).toMatchObject({ phase: "arriving", percent: 0 });
    arrive(900);
    await saved;
    const [shared] = share.mock.calls[0]![0].files;
    expect([shared!.name, shared!.type, await shared!.text()]).toEqual(["報告 v2.png", "image/png", "data"]);
    expect(phaseOf(file)).toBeUndefined();
  });

  it("waits for another tap when the file took too long for the first", async () => {
    const file = newFile();
    const saved = save(file);
    arrive(8_000);
    await saved;
    expect(share).not.toHaveBeenCalled();
    expect(phaseOf(file)).toBe("ready");
    await save(file);
    expect(share).toHaveBeenCalledTimes(1);
    expect(phaseOf(file)).toBeUndefined();
  });

  it("waits for another tap when iOS no longer takes the first", async () => {
    share.mockImplementationOnce(() => refusal("NotAllowedError"));
    const file = newFile();
    const saved = save(file);
    arrive(100);
    await saved;
    expect(phaseOf(file)).toBe("ready");
  });

  it("is over when the owner puts the share sheet away", async () => {
    share.mockImplementationOnce(() => refusal("AbortError"));
    const file = newFile();
    const saved = save(file);
    arrive(100);
    await saved;
    expect(phaseOf(file)).toBeUndefined();
  });

  it("stops with a tap while the file arrives, and can begin again", async () => {
    const file = newFile();
    const stopped = save(file);
    await save(file);
    await stopped;
    expect(phaseOf(file)).toBeUndefined();
    const saved = save(file);
    arrive(100);
    await saved;
    expect(share).toHaveBeenCalledTimes(1);
  });

  it("offers to try again after a file did not arrive", async () => {
    const file = newFile();
    const failed = save(file);
    arrive(100, 404);
    await failed;
    expect(phaseOf(file)).toBe("failed");
    const saved = save(file);
    arrive(100);
    await saved;
    expect(share).toHaveBeenCalledTimes(1);
  });

  it("brings a large file by way of the disk, and has iOS show it instead of sharing it", async () => {
    const written: Uint8Array[] = [];
    const onDisk = new File(["data"], "id.png");
    const link = { click: vi.fn(), href: "", download: "" };
    class Handle {
      createWritable = async () => new WritableStream<Uint8Array>({ write: (chunk) => { written.push(chunk); } });
      getFile = async () => onDisk;
    }
    Object.assign(Handle.prototype, { createWritable: true });
    vi.stubGlobal("FileSystemFileHandle", Handle);
    const chat = { scrollTop: 640 };
    const page = new EventTarget();
    vi.stubGlobal("document", { createElement: () => link, querySelectorAll: () => [chat] });
    vi.stubGlobal("window", page);
    vi.stubGlobal("requestAnimationFrame", (run: () => void) => run());
    vi.stubGlobal("navigator", { share, storage: { getDirectory: async () => ({ getDirectoryHandle: async () => ({ getFileHandle: async () => new Handle() }) }) } });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:it");
    vi.useFakeTimers();
    const file = newFile(300 * MB);
    const saved = save(file);
    arrive(100);
    await saved;
    vi.useRealTimers();
    expect(new TextDecoder().decode(written[0])).toBe("data");
    expect(link).toMatchObject({ href: "blob:it", download: "報告 v2.png" });
    expect(link.click).toHaveBeenCalledTimes(1);
    expect(share).not.toHaveBeenCalled();
    chat.scrollTop = 12;
    page.dispatchEvent(new Event("pageshow"));
    expect(chat.scrollTop).toBe(640);
  });
});
