// A program for a bot's terminal that stands in for an agent's own: a box, a menu to pick from, and a line to type in.
// What was typed goes to the file it is given, one JSON line each, as an agent keeps its transcript.
import { appendFileSync } from "node:fs";

const [, , transcript] = process.argv;
const { stdin, stdout } = process;
const CHOICES = ["Yes, go on", "Yes, and don't ask again", "No, tell me what to do instead"];
const dim = (text) => `\x1b[2m${text}\x1b[22m`;
const orange = (text) => `\x1b[38;5;173m${text}\x1b[39m`;

let typed = "";
let chosen = 0;
let isPicking = true;
let isPasting = false;
const said = [];

const width = (text) => [...text].reduce((sum, char) => sum + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Extended_Pictographic}/u.test(char) ? 2 : 1), 0);

function draw() {
  const columns = Math.min(stdout.columns, 90);
  const row = (text = "") => `${orange("│")} ${text}${" ".repeat(Math.max(0, columns - 4 - width(text.replace(/\x1b\[[\d;]*m/g, ""))))} ${orange("│")}`;
  const rule = "─".repeat(columns - 2);
  const lines = [
    orange(`╭${rule}╮`), row("\x1b[1m✻ Welcome to a stand-in\x1b[22m"), row(), row(dim(`${stdout.columns} columns, ${stdout.rows} rows`)), orange(`╰${rule}╯`), "",
    ...said.slice(-6).flatMap((text) => [`${dim(">")} ${text}`, `${orange("⏺")} You said ${JSON.stringify(text)}.`, ""]),
  ];
  if (isPicking) lines.push("Do you want to go on?", ...CHOICES.map((choice, at) => (at === chosen ? `\x1b[36m❯ ${at + 1}. ${choice}\x1b[39m` : `  ${at + 1}. ${choice}`)), "", dim("↑ ↓ to pick, Enter to confirm, Esc to leave it"));
  else lines.push(dim("─".repeat(columns)), `> ${typed}\x1b[7m \x1b[27m`, dim("─".repeat(columns)), dim("ctrl+c twice to leave"));
  stdout.write(`\x1b[?25l\x1b[H${lines.map((line) => `${line}\x1b[K`).join("\r\n")}\x1b[J`);
}

const keep = (role, text) => appendFileSync(transcript, `${JSON.stringify({ role, text, at: Date.now() })}\n`);

const KEYS = /\x1b\[[\d;]*[A-Za-z~]|\x1bO[A-Z]|[\x1b\r\x7f\x03]|[^\x1b\r\x7f\x03]+/g;

function hear(key) {
  if (key === "\x1b[200~" || key === "\x1b[201~") {
    isPasting = key === "\x1b[200~";
    return;
  }
  if (key === "\x03") {
    if (hear.isLeaving) return leave();
    hear.isLeaving = true;
    return;
  }
  hear.isLeaving = false;
  if (isPicking) {
    if (key === "\x1b[A" || key === "\x1bOA") chosen = (chosen + CHOICES.length - 1) % CHOICES.length;
    if (key === "\x1b[B" || key === "\x1bOB") chosen = (chosen + 1) % CHOICES.length;
    if (key === "\r") said.push(CHOICES[chosen]);
    if (key === "\r" || key === "\x1b") isPicking = false;
    return;
  }
  if (key === "\r" && isPasting) typed += " ";
  else if (key === "\r" && typed) {
    said.push(typed);
    keep("owner", typed);
    keep("bot", `You said ${JSON.stringify(typed)}.`);
    if (typed === "ask") isPicking = true;
    typed = "";
  } else if (key === "\x7f") typed = [...typed].slice(0, -1).join("");
  else if (!key.startsWith("\x1b") && key !== "\r") typed += key.replace(/\n+/g, " ");
}

function leave() {
  stdout.write("\x1b[?2004l\x1b[?25h\x1b[?1049l");
  process.exit();
}

stdout.write("\x1b[?1049h\x1b[?2004h");
stdin.setRawMode(true).setEncoding("utf8");
stdin.on("data", (bytes) => {
  for (const [key] of bytes.matchAll(KEYS)) hear(key);
  draw();
});
stdout.on("resize", draw);
process.on("SIGHUP", () => process.exit());
draw();
