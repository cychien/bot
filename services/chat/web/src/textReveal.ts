export const FADE_MS = 360;
export const STAGGER_MS = 180;
const WORD_MS = 26;

const words = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;

export function wordStarts(text: string, from: number): number[] {
  if (!words || from >= text.length) return [];
  const segments = words.segment(text);
  const starts: number[] = [];
  let at = Math.max(0, from);
  while (at < text.length) {
    const part = segments.containing(at);
    if (!part) break;
    if (part.index >= from && (part.isWordLike || (!starts.length && part.segment.trim()))) starts.push(part.index);
    at = part.index + part.segment.length;
  }
  return starts;
}

export class TextReveal {
  private text = "";
  private starts = new Map<number, number>();

  schedule(text: string, offsets: number[], now: number) {
    const starts = new Map<number, number>();
    if (text.startsWith(this.text)) {
      let next = now;
      const fresh: number[] = [];
      for (const offset of offsets) {
        if (offset >= this.text.length) fresh.push(offset);
        const start = this.starts.get(offset);
        if (start !== undefined && start + FADE_MS > now) {
          starts.set(offset, start);
          next = Math.max(next, start + WORD_MS);
        }
      }
      const deadline = now + STAGGER_MS;
      const first = Math.min(next, deadline);
      const gap = Math.min(WORD_MS, (deadline - first) / Math.max(1, fresh.length - 1));
      fresh.forEach((offset, i) => starts.set(offset, first + i * gap));
    }
    this.text = text;
    this.starts = starts;
    return starts;
  }
}
