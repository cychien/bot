import type { BrowserTiming, ClientFrame, ServerFrame } from "../../src/clientwire";

type Phase = keyof BrowserTiming;
type Timing = { start: number; elapsed: Partial<BrowserTiming> };

export class TurnTimings {
  private readonly pending = new Map<string, Timing>();

  start(clientId: string) {
    this.pending.set("c:" + clientId, { start: performance.now(), elapsed: {} });
    if (this.pending.size > 64) this.pending.delete(this.pending.keys().next().value!);
  }

  reset() {
    this.pending.clear();
  }

  frame(frame: ServerFrame): Extract<ClientFrame, { t: "timing" }> | undefined {
    if (!this.pending.size) return;
    if (frame.t === "refused") this.pending.delete("c:" + frame.clientId);
    if (frame.t === "sent") this.mark("c:" + frame.clientId, "ack");
    if (frame.t === "event" && frame.kind === "turn") {
      const { id, state } = frame.turn;
      if (state === "accepted" || state === "started") this.mark(id, state);
    }
    if (frame.t === "delta" && frame.text) this.mark(frame.turn, "first_text");
    if (frame.t === "step" && frame.steps.some((s) => s.kind === "tool")) this.mark(frame.turn, "first_tool");
    if (frame.t === "event" && frame.kind === "message") {
      const { turn, role, text } = frame.message;
      if (turn && role === "bot") {
        const now = performance.now();
        if (text) this.mark(turn, "first_text", now);
        this.mark(turn, "complete", now);
        const values = this.pending.get(turn)?.elapsed;
        this.pending.delete(turn);
        if (!values) return;
        const { ack, accepted, started, first_text = null, first_tool = null, complete } = values;
        if (ack === undefined || accepted === undefined || started === undefined || complete === undefined) return;
        return { t: "timing", clientId: turn.slice(2), timing: { ack, accepted, started, first_text, first_tool, complete } };
      }
    }
  }

  private mark(turn: string, phase: Phase, now = performance.now()) {
    const timing = this.pending.get(turn);
    if (!timing || timing.elapsed[phase] !== undefined) return;
    timing.elapsed[phase] = Math.round(now - timing.start);
    const name = "bucky.turn." + phase;
    if (!performance.getEntriesByName || !performance.measure) return;
    if (performance.getEntriesByName(name, "measure").length >= 200) performance.clearMeasures(name);
    performance.measure(name, { start: timing.start, end: now });
  }
}
