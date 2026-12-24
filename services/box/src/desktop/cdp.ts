// One conversation with a running Chrome over its debugging port.
const ANSWER_MS = 5_000;

interface Message {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message: string };
}

export class Cdp {
  /** Hears what Chrome tells without being asked. */
  heard: (method: string, params: never) => void = () => {};
  ended: () => void = () => {};
  private readonly socket: WebSocket;
  private readonly asked = new Map<number, { answer: (result: never) => void; fail: (error: Error) => void }>();
  private last = 0;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.onmessage = ({ data }) => this.take(JSON.parse(String(data)) as Message);
    socket.onclose = () => {
      for (const { fail } of this.asked.values()) fail(new Error("Chrome ended"));
      this.asked.clear();
      this.ended();
    };
  }

  /** Null while Chrome does not run. */
  static async connect(port: number, withinMs = ANSWER_MS): Promise<Cdp | null> {
    try {
      const about = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(withinMs) });
      const socket = new WebSocket(((await about.json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl);
      await new Promise((ready, fail) => ([socket.onopen, socket.onerror] = [ready, fail]));
      return new Cdp(socket);
    } catch {
      return null;
    }
  }

  call<T = unknown>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    const id = ++this.last;
    return new Promise<T>((answer, fail) => {
      const late = setTimeout(() => this.asked.delete(id) && fail(new Error(`Chrome did not answer ${method}`)), ANSWER_MS);
      const settle = <A>(tell: (value: A) => void) => (value: A) => {
        clearTimeout(late);
        tell(value);
      };
      this.asked.set(id, { answer: settle(answer), fail: settle(fail) });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  close(): void {
    this.socket.close();
  }

  private take({ id, method, params, result, error }: Message): void {
    if (id === undefined) return this.heard(method!, params as never);
    const asked = this.asked.get(id);
    this.asked.delete(id);
    if (error) asked?.fail(new Error(error.message));
    else asked?.answer(result as never);
  }
}
