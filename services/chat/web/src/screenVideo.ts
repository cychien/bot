// The H.264 a bot's machine sends (services/box/src/desktop/video.c), decoded for noVNC to draw. noVNC can do so too, but
// takes each slice for a picture, and these pictures have several, encoded side by side. It also asks the browser with a
// tiny picture first, which Chrome's hardware decoder on a Mac refuses. Here the first real picture is the test.

/** What noVNC hands a decoder: what arrived, and where the pictures go. */
interface Arrived {
  /** Whether `bytes` are not there yet, and then goes back over the `back` ones already read. */
  rQwait(what: string, bytes: number, back?: number): boolean;
  rQshift32(): number;
  rQshiftBytes(length: number): Uint8Array<ArrayBuffer>;
}
interface Canvas {
  /** Draws the picture in its turn, once it is ready. */
  videoFrame(x: number, y: number, width: number, height: number, picture: Picture): void;
}
interface Picture {
  ready: boolean;
  frame: VideoFrame | null;
  promise: Promise<void>;
}

const H264 = 50;
const FRESH = 1;
const HEAD_BYTES = 8;

/** Some decoders in hardware take no such stream. One that failed is not asked again. */
let hardware = true;
let works = true;

export const decodesVideo = () => works && "VideoDecoder" in window;

/** noVNC keeps its decoders by the number of what they decode, and takes no other from outside. */
export function showWith(rfb: object, video: ScreenVideo): void {
  (rfb as { _decoders: Record<number, unknown> })._decoders[H264] = video;
}

export class ScreenVideo {
  private decoder: VideoDecoder | null = null;
  private codec = "";
  private last: EncodedVideoChunk | null = null;
  private drawn: ((frame: VideoFrame) => void) | null = null;
  private count = 0;

  /** `failed` is told once when nothing here decodes the stream. */
  constructor(private readonly failed: () => void) {}

  decodeRect(x: number, y: number, width: number, height: number, arrived: Arrived, canvas: Canvas): boolean {
    if (arrived.rQwait("video", HEAD_BYTES)) return false;
    const length = arrived.rQshift32();
    const fresh = (arrived.rQshift32() & FRESH) !== 0;
    if (arrived.rQwait("video", length, HEAD_BYTES)) return false;
    const data = arrived.rQshiftBytes(length);
    if (fresh) this.codec = codecOf(data);
    // noVNC reads on only once this one is drawn.
    canvas.videoFrame(x, y, width, height, this.next());
    this.last = new EncodedVideoChunk({ type: fresh ? "key" : "delta", timestamp: this.count++, data });
    this.decode(this.last);
    return true;
  }

  close(): void {
    this.end();
    this.last = null;
  }

  private decode(chunk: EncodedVideoChunk): void {
    try {
      if (chunk.type === "key") this.begin();
      this.decoder!.decode(chunk);
    } catch {
      this.refused();
    }
  }

  private begin(): void {
    this.end();
    const decoder = new VideoDecoder({ output: (frame) => this.drawn?.(frame), error: () => this.decoder === decoder && this.refused() });
    this.decoder = decoder;
    decoder.configure({ codec: this.codec, optimizeForLatency: true, hardwareAcceleration: hardware ? "no-preference" : "prefer-software" });
  }

  private refused(): void {
    if (!this.last) return;
    const again = hardware && this.last.type === "key";
    if (hardware) hardware = false;
    else works = false;
    if (again) return this.decode(this.last);
    this.close();
    this.failed();
  }

  private end(): void {
    if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    this.decoder = null;
  }

  private next(): Picture {
    const picture: Picture = { ready: false, frame: null, promise: Promise.resolve() };
    picture.promise = new Promise((ready) => {
      this.drawn = (frame) => {
        this.drawn = null;
        picture.frame = frame;
        picture.ready = true;
        ready();
      };
    });
    return picture;
  }
}

/** A fresh picture starts with what its stream needs, whose first bytes say which H.264 it is. */
function codecOf(data: Uint8Array): string {
  const at = data.findIndex((byte, i) => byte === 1 && data[i - 1] === 0 && data[i - 2] === 0 && (data[i + 1]! & 0x1f) === 7);
  return `avc1.${Array.from(data.subarray(at + 2, at + 5), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
