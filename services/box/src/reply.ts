import type { HarnessEvent } from "./harness/harness.ts";

export class TurnReply {
  private readonly answers = new Set<string>();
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
          if (part.answer || !event.messageId || part.messageId !== event.messageId) this.answers.add(part.text);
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
    const answers = new Set(this.answers);
    for (const part of this.pending) if (part.answer) answers.add(part.text);
    const earlier = [...answers].filter((answer) => !last.includes(answer));
    return earlier.length ? [...earlier, last].filter(Boolean).join("\n\n") : last;
  }
}
