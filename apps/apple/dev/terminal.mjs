// A bot's terminal for the Apple apps, dialled as a real machine does it (services/box/src/terminal.ts).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TERMINAL_REDRAW } from "../../../services/chat/src/wire.ts";

const PTY = fileURLToPath(new URL("../../../services/box/src/pty.py", import.meta.url));
const PROGRAM = fileURLToPath(new URL("tui.mjs", import.meta.url));
const kept = mkdtempSync(join(tmpdir(), "bucky-terminal-"));

export class Terminals {
  open = new Map();

  constructor(bot) {
    this.bot = bot;
  }

  attach({ session, ticket, writerEpoch, cols, rows }) {
    if (this.open.get(session.id)?.ticket === ticket) return;
    const transcript = join(kept, ticket);
    writeFileSync(transcript, "");
    const child = spawn("python3", ["-I", PTY, String(cols), String(rows), "--", process.execPath, PROGRAM, transcript], { env: { ...process.env, TERM: "xterm-256color" }, stdio: ["pipe", "pipe", "inherit", "pipe"] });
    const held = { ticket, child, transcript, harness: session.harness ?? "claude" };
    this.open.set(session.id, held);
    const socket = new WebSocket(`${this.bot.origin.replace(/^http/, "ws")}/v1/box/terminal/${ticket}`, { headers: { authorization: `Bearer ${this.bot.token}` } });
    socket.binaryType = "arraybuffer";
    const early = [];
    child.stdout.on("data", (bytes) => (socket.readyState === WebSocket.OPEN ? socket.send(bytes) : early.push(bytes)));
    let size = { cols, rows };
    const resize = (rows) => child.stdio[3].write(`${size.cols} ${rows}\n`);
    socket.onopen = () => {
      for (const bytes of early.splice(0)) socket.send(bytes);
      this.bot.send({ t: "view", session: session.id, writerEpoch, view: "terminal", reason: null });
    };
    socket.onmessage = ({ data }) => {
      if (typeof data !== "string") return child.stdin.write(Buffer.from(data));
      if (data === TERMINAL_REDRAW) {
        resize(size.rows - 1);
        return setTimeout(() => resize(size.rows), 150);
      }
      size = JSON.parse(data);
      resize(size.rows);
    };
    child.on("close", () => socket.close(1000, "ended"));
    process.once("exit", () => child.kill());
  }

  detach({ session, writerEpoch }) {
    const held = this.open.get(session);
    this.open.delete(session);
    held?.child.kill("SIGHUP");
    const messages = held ? readFileSync(held.transcript, "utf8").split("\n").filter(Boolean).map((line) => ({ id: randomUUID(), ...JSON.parse(line) })) : [];
    this.bot.durable({ t: "backfill", session, harness: held?.harness ?? "claude", writerEpoch, after: null, cursor: messages.at(-1)?.id ?? null, more: false, messages });
  }
}
