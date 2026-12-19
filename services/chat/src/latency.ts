import type { AccountId } from "../../gateway/src/identity";
import type { LatencyRecord } from "../../telemetry/src/contract";
import type { BrowserTiming } from "./clientwire";
import type { Turn } from "./model";
import type { BoxTiming, HarnessId, ModelChoice } from "./wire";

export interface DispatchTiming extends ModelChoice {
  harness: HarnessId;
  attachments: boolean;
  sent: number;
  accepted?: number;
  started?: number;
  replayed?: boolean;
}

interface TurnSample extends LatencyRecord {
  attrs: LatencyRecord["attrs"] & {
    sample: string;
    harness: HarnessId;
    effort: string | null;
    process: BoxTiming["process"] | "unknown";
    replayed: boolean;
    attachments: boolean;
  };
}

interface Sender {
  socket: WebSocket;
  sample?: TurnSample;
}

export class TurnLatency {
  private readonly senders = new Map<string, Sender>();

  sent(turn: string, socket: WebSocket) {
    this.senders.set(turn, { socket });
    if (this.senders.size > 128) this.senders.delete(this.senders.keys().next().value!);
  }

  finished(account: AccountId, machine: string, turn: Turn, box: BoxTiming | undefined, now: number): LatencyRecord | null {
    const t = turn.timing;
    if (!t || !turn.id.startsWith("c:")) return null;
    const elapsed = (at: number | undefined) => at === undefined ? null : Math.max(0, at - turn.queuedAt);
    const sample: TurnSample = {
      account, machine, bot: turn.project, ts: turn.queuedAt, event: "chat.turn",
      model: t.model, success: turn.outcome?.kind === "done", durationMs: Math.max(0, now - turn.queuedAt),
      attrs: {
        sample: crypto.randomUUID(), harness: t.harness, effort: t.effort, attachments: t.attachments,
        process: box?.process ?? "unknown", replayed: !!t.replayed, outcome: turn.outcome?.kind ?? "unknown",
        sent_ms: elapsed(t.sent), accepted_ms: elapsed(t.accepted), started_ms: elapsed(t.started),
        box_intake_ms: box?.intakeMs ?? null, box_started_ms: box?.startedMs ?? null,
        box_first_text_ms: box?.firstTextMs ?? null, box_first_tool_ms: box?.firstToolMs ?? null,
        box_complete_ms: box?.completeMs ?? null, input_tokens: turn.usage?.inputTokens ?? null,
        cache_read_tokens: turn.usage?.cacheReadTokens ?? null, output_tokens: turn.usage?.outputTokens ?? null,
      },
    };
    const sender = this.senders.get(turn.id);
    if (sender) sender.sample = sample;
    return sample;
  }

  browser(socket: WebSocket, clientId: string, timing: BrowserTiming, now: number): LatencyRecord | null {
    const turn = "c:" + clientId;
    const sender = this.senders.get(turn);
    if (!sender?.sample || sender.socket !== socket) return null;
    this.senders.delete(turn);
    const sample = sender.sample;
    const { sample: id, harness, effort, process, replayed, attachments } = sample.attrs;
    if (now - sample.ts - sample.durationMs > 30_000 || timing.complete < sample.durationMs - 100) return null;
    return {
      ...sample, event: "chat.browser", durationMs: timing.complete,
      attrs: {
        sample: id, harness, effort, process, replayed, attachments, ack_ms: timing.ack,
        accepted_ms: timing.accepted, started_ms: timing.started,
        first_text_ms: timing.first_text, first_tool_ms: timing.first_tool,
      },
    };
  }
}
