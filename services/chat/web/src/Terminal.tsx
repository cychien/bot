import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState } from "react";
import { HARNESS_NAMES, TERMINAL_READY, TERMINAL_WAIT, type HarnessId } from "../../src/wire";
import { holdTerminal, releaseTerminal, useHoldsTerminal } from "./terminalHold";
import { terminalFont } from "./terminalSize";

/** Dark in either color scheme: the agents' TUIs draw for a dark terminal. */
const THEME = { background: "#1c1917", foreground: "#f5f5f4", cursor: "#2dd4bf", cursorAccent: "#1c1917", selectionBackground: "#115e59" };

/** Waits between dials of a terminal whose socket dropped; the last one repeats. */
const REDIAL_BACKOFF_MS = [500, 1_000, 3_000, 10_000];

const LABEL = {
  connecting: (agent: string) => `Opening ${agent}…`,
  open: (agent: string) => `${agent} in a terminal`,
  reconnecting: () => "Reconnecting…",
  ended: () => "The terminal ended.",
  elsewhere: () => "On another device",
};

/** The conversation in its harness's own TUI, over the Terminal the Desk opened for `ticket`. Only the browser tab
 * holding the terminal dials it; another device shows where it is open and can take it over. Leaving the view ends the
 * terminal, and what was said in it comes back into the chat. */
export function TerminalView({ ticket, harness, standalone, onBack }: { ticket: string; harness: HarnessId; standalone: boolean; onBack: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  const holds = useHoldsTerminal(ticket);
  const [state, setState] = useState<"connecting" | "open" | "reconnecting" | "ended">("connecting");

  useEffect(() => {
    if (!holds) return;
    setState("connecting");
    const term = new XTerm({
      fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
      fontSize: terminalFont(),
      cursorBlink: true,
      scrollback: 5000,
      theme: THEME,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host.current!);
    fit.fit();
    const url = `${location.origin.replace(/^http/, "ws")}/v1/client/terminal/${ticket}`;
    let ws: WebSocket | null = null;
    let disposed = false;
    let failures = 0;
    let ready = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const size = () => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ cols: term.cols, rows: term.rows }));
    };
    const send = (bytes: Uint8Array<ArrayBuffer>) => {
      if (ready && ws?.readyState === WebSocket.OPEN) ws.send(bytes);
    };
    const connect = () => {
      const socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      ws = socket;
      ready = false;
      socket.onopen = () => {
        failures = 0;
        size();
      };
      socket.onmessage = (e) => {
        if (disposed || ws !== socket) return;
        if (e.data === TERMINAL_READY) {
          ready = true;
          setState("open");
          term.focus();
        } else if (e.data === TERMINAL_WAIT) {
          ready = false;
          setState("reconnecting");
        } else if (typeof e.data !== "string") term.write(new Uint8Array(e.data as ArrayBuffer));
      };
      socket.onclose = (e) => {
        if (disposed || ws !== socket) return;
        ready = false;
        if (e.code === 1000 && e.reason === "replaced") return releaseTerminal(ticket);
        if (e.code === 1000) return setState("ended");
        setState("reconnecting");
        retry = setTimeout(connect, REDIAL_BACKOFF_MS[Math.min(failures++, REDIAL_BACKOFF_MS.length - 1)]);
      };
    };
    connect();
    const encoder = new TextEncoder();
    const typed = term.onData((data) => send(encoder.encode(data)));
    const raw = term.onBinary((data) => send(Uint8Array.from(data, (c) => c.charCodeAt(0))));
    const resized = term.onResize(size);
    const observer = new ResizeObserver(() => fit.fit());
    observer.observe(host.current!);
    return () => {
      observer.disconnect();
      typed.dispose();
      raw.dispose();
      resized.dispose();
      term.dispose();
      disposed = true;
      clearTimeout(retry);
      const last = ws;
      // A view drawn again at once (React's development double effect) dials first, and the Terminal keeps the newer.
      setTimeout(() => last?.close(1000, "left"), 1000);
    };
  }, [ticket, holds]);

  const shown = holds ? state : "elsewhere";
  const agent = HARNESS_NAMES[harness];
  return (
    <div className="terminal-view">
      <div className="terminal-bar">
        <span className={`terminal-state ${shown}`}>{shown === "open" && standalone ? `Separate ${agent} session · shares workspace files with Chat` : LABEL[shown](agent)}</span>
        <button className="quiet" onClick={onBack}>
          Back to chat
        </button>
      </div>
      <div className="terminal-screen">
        {holds ? (
          <div className="terminal-host" ref={host} />
        ) : (
          <div className="terminal-away">
            <p>{agent} is open on another device.</p>
            <button className="primary" onClick={() => holdTerminal(ticket)}>
              Use here
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
