import type { HarnessEvent } from "./harness/harness.ts";

const words = new Intl.Segmenter("und", { granularity: "word" });

function repeats(text: string, answer: string): boolean {
  if (text === answer) return true;
  let start = text.indexOf(answer);
  if (start < 0) return false;
  const segments = words.segment(text);
  while (start >= 0) {
    const word = segments.containing(start)!;
    const end = start + answer.length;
    if (word.index === start && (end === text.length || segments.containing(end)?.index === end)) return true;
    start = text.indexOf(answer, word.index + word.segment.length);
  }
  return false;
}

function jsonDocument(text: string): boolean {
  if (!/^\s*[\[{]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export class TurnReply {
  private readonly answers = new Map<string, boolean>();
  private latest = "";
  private readonly pending: { text: string; messageId?: string; answer?: boolean }[] = [];

  hear(event: HarnessEvent): void {
    if (event.t === "delta") this.latest = event.text;
    if (event.t !== "progress") return;
    const withTool = event.steps.some((step) => step.kind === "tool");
    for (const step of event.steps) {
      if (step.kind === "tool") {
        // Claude may split text and a tool call from one assistant message over two frames.
        for (const part of this.pending) {
          if (!part.answer && event.messageId && part.messageId === event.messageId) continue;
          if (part.answer || !this.answers.has(part.text)) this.answers.set(part.text, !!part.answer);
        }
        this.pending.length = 0;
        this.latest = "";
      }
      if (step.kind !== "text") continue;
      this.latest = step.text;
      const text = step.text.trim();
      if (!text || step.answer === false || (withTool && !step.answer)) continue;
      this.pending.push({ text, messageId: event.messageId, answer: step.answer });
    }
  }

  whole(closing: string, cut: boolean): string {
    const last = cut && !closing.trim() ? this.latest : closing;
    const structured = this.answers.size > 0 && !cut && jsonDocument(last);
    const answers = new Set<string>();
    for (const [text, explicit] of this.answers) if (explicit || !structured) answers.add(text);
    for (const part of this.pending) if (part.answer) answers.add(part.text);
    const earlier = [...answers].filter((answer) => !repeats(last, answer));
    return earlier.length ? [...earlier, last].filter(Boolean).join("\n\n") : last;
  }
}
