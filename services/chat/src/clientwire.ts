// The client's WebSocket protocol, JSON both ways. The PWA (web/) imports these types, so a frame changed here fails
// the other side's typecheck.

export interface BotView {
  id: string;
  name: string;
}

export type ClientFrame = { t: "hello"; since: number | null };

export type ServerFrame = { t: "snapshot"; seq: number; bots: BotView[] };

export function parseClientFrame(data: string): ClientFrame | null {
  let f: unknown;
  try {
    f = JSON.parse(data);
  } catch {
    return null;
  }
  if (!f || typeof f !== "object") return null;
  const frame = f as Record<string, unknown>;
  if (frame.t === "hello") return { t: "hello", since: typeof frame.since === "number" ? frame.since : null };
  return null;
}
