// The terminal view on the box: the transcript readers against lines shaped like the real ones, and Terminals with a
// real PTY, a real journal, and a WebSocket server standing in for the Terminal the Desk opened.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { WebSocketServer, type WebSocket as ServerSocket } from "ws";
import { type BackfillMessage, type BoxFrame, type HarnessId, TERMINAL_REDRAW } from "../../chat/src/wire.ts";
import type { BoxConfig } from "../src/config.ts";
import type { Harness } from "../src/harness/harness.ts";
import { harnesses } from "../src/harness/index.ts";
import { CARRY_ON } from "../src/home.ts";
import { claudeMessages, claudeModel, claudeProjectDir, codexMessages, codexModel, saidSince } from "../src/harness/transcripts.ts";
import { Journal } from "../src/journal.ts";
import type { Backfill } from "../src/link.ts";
import { MODEL_POLL_MS, Terminals } from "../src/terminal.ts";

const S1 = "11111111-1111-4111-8111-111111111111";
const TICKET = "tt_abcdefghijklmnopqrstuv";
const at = (s: number) => new Date(Date.UTC(2093, 0, 1, 0, 0, s)).toISOString();

describe("reading a harness's transcript", () => {
  test("the model lines name last: Claude Code's /model answer by its name, or a reply by its id; Codex's turn context", () => {
    const line = (o: Record<string, unknown>) => JSON.stringify(o) + "\n";
    const set = (named: string) => line({ type: "user", message: { role: "user", content: `<local-command-stdout>Set model to \`${named}\` and saved as your default for new sessions</local-command-stdout>` } });
    const reply = (model: string) => line({ type: "assistant", message: { role: "assistant", model, content: [{ type: "text", text: "hi" }] } });
    assert.equal(claudeModel(reply("claude-opus-5-5")), "claude-opus-5-5");
    assert.equal(claudeModel(reply("claude-opus-5-5") + set("Sonnet 5.5")), "Sonnet 5.5");
    assert.equal(claudeModel(set("Sonnet 5.5 (default)")), "Sonnet 5.5");
    assert.equal(claudeModel(set("Sonnet 5.5") + reply("claude-fable-5-2")), "claude-fable-5-2");
    assert.equal(claudeModel(reply("<synthetic>") + line({ type: "user", message: { role: "user", content: "/model" } })), null);
    const context = (model: string) => line({ type: "turn_context", payload: { cwd: "/p", model } });
    assert.equal(codexModel(context("gpt-6.2-astra") + context("gpt-6.3-astra")), "gpt-6.3-astra");
    assert.equal(codexModel(line({ type: "response_item", payload: { type: "message" } })), null);
  });

  test("Claude Code's: the chain back from the newest line, the owner's last text block, the bot's text, no tool results or meta lines", () => {
    const line = (o: Record<string, unknown>) => JSON.stringify(o);
    const text = [
      line({ type: "session-owner" }),
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: at(1), message: { role: "user", content: [{ type: "text", text: "Since your last reply…" }, { type: "text", text: "my cat is Miso" }] } }),
      line({ type: "assistant", uuid: "a1", parentUuid: "u1", timestamp: at(2), message: { role: "assistant", content: [{ type: "thinking", thinking: "x" }, { type: "tool_use", id: "t", name: "Bash", input: {} }] } }),
      line({ type: "user", uuid: "r1", parentUuid: "a1", timestamp: at(3), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] } }),
      line({ type: "assistant", uuid: "a2", parentUuid: "r1", timestamp: at(4), message: { role: "assistant", content: [{ type: "text", text: "Noted." }] } }),
      line({ type: "assistant", uuid: "a3", parentUuid: "a2", timestamp: at(5), message: { role: "assistant", content: [{ type: "text", text: "Miso it is." }] } }),
      line({ type: "user", uuid: "x1", parentUuid: "a3", timestamp: at(6), message: { role: "user", content: "a branch the owner rewound" } }),
      line({ type: "user", uuid: "m1", parentUuid: "a3", isMeta: true, timestamp: at(7), message: { role: "user", content: "Caveat: local commands" } }),
      line({ type: "user", uuid: "c1", parentUuid: "m1", timestamp: at(8), message: { role: "user", content: "<command-name>/model</command-name>" } }),
      line({ type: "user", uuid: "u2", parentUuid: "c1", timestamp: at(9), message: { role: "user", content: "and the dog?" } }),
      line({ type: "api-request-route", credential: "never read" }),
      line({ type: "assistant", uuid: "a4", parentUuid: "u2", timestamp: at(10), message: { role: "assistant", content: [{ type: "text", text: "Udon." }] } }),
      "not json",
    ].join("\n");
    assert.deepEqual(claudeMessages(text), [
      { id: "u1", role: "owner", text: "my cat is Miso", at: Date.parse(at(1)) },
      { id: "a3", role: "bot", text: "Noted.\n\nMiso it is.", at: Date.parse(at(5)) },
      { id: "u2", role: "owner", text: "and the dog?", at: Date.parse(at(9)) },
      { id: "a4", role: "bot", text: "Udon.", at: Date.parse(at(10)) },
    ]);
    assert.equal(claudeProjectDir("/home/sprite/.claude", "/home/sprite/.work/brew"), "/home/sprite/.claude/projects/-home-sprite--work-brew");
  });

  test("what the box said with a message that a turn was cut for is not the owner's words", () => {
    const claude = (content: unknown) => claudeMessages(JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, timestamp: at(1), message: { role: "user", content } })).map((m) => m.text);
    const text = (words: string) => ({ type: "text", text: words });
    assert.deepEqual(claude(`in English\n${CARRY_ON}`), ["in English"]);
    assert.deepEqual(claude([text("in English"), text(CARRY_ON)]), ["in English"]);
    assert.deepEqual(claude(CARRY_ON), []);
    const codex = { timestamp: at(1), type: "response_item", payload: { type: "message", id: "u1", role: "user", content: [CARRY_ON, "in English"].map((words) => ({ type: "input_text", text: words })) } };
    assert.deepEqual(codexMessages(JSON.stringify(codex)).map((m) => m.text), ["in English"]);
  });

  test("Claude Code's follows the session: its own worktree tool moves the file to another folder, and leaving moves it back", () => {
    const home = mkdtempSync(join(tmpdir(), "claude-home-"));
    try {
      const claude = harnesses({ project: { name: "brew", dir: "/home/sprite/work" }, claude: "claude", codex: "codex" } as BoxConfig, undefined, undefined, { HOME: home }).get("claude")!;
      const write = (cwd: string, text: string, when: number) => {
        const dir = claudeProjectDir(join(home, ".claude"), cwd);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${S1}.jsonl`), JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, timestamp: at(1), message: { role: "user", content: text } }));
        utimesSync(join(dir, `${S1}.jsonl`), when, when);
      };
      const said = () => claude.transcript(S1).map((m) => m.text);
      assert.deepEqual(said(), []);
      write("/home/sprite/work/shop/.claude/worktrees/spring-sale", "said in the worktree", 100);
      assert.deepEqual(said(), ["said in the worktree"]);
      write("/home/sprite/work", "said after it came back", 200);
      assert.deepEqual(said(), ["said after it came back"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a Codex rollout: its user and assistant messages, without the instructions and environment Codex adds", () => {
    const item = (id: string, role: string, type: string, ...texts: string[]) =>
      JSON.stringify({ timestamp: at(texts.length), type: "response_item", payload: { type: "message", id, role, content: texts.map((text) => ({ type, text })) } });
    const text = [
      JSON.stringify({ type: "session_meta", payload: { id: "thread" } }),
      item("d1", "developer", "input_text", "You are Codex"),
      item("i1", "user", "input_text", "# AGENTS.md instructions\n…", "<environment_context>…"),
      item("u1", "user", "input_text", "You are picking up a conversation…", "what is my cat called?"),
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "what is my cat called?" } }),
      item("a1", "assistant", "output_text", "Miso"),
    ].join("\n");
    assert.deepEqual(codexMessages(text), [
      { id: "u1", role: "owner", text: "what is my cat called?", at: Date.parse(at(2)) },
      { id: "a1", role: "bot", text: "Miso", at: Date.parse(at(1)) },
    ]);
  });

  test("what was said since the terminal opened: after its start message, or by time when that message is gone", () => {
    const m = (id: string, t: number): BackfillMessage => ({ id, role: "bot", text: id, at: t });
    const all = [m("a", 1), m("b", 2), m("c", 3)];
    assert.deepEqual(saidSince(all, "a", 0).map((x) => x.id), ["b", "c"]);
    assert.deepEqual(saidSince(all, null, 0).map((x) => x.id), ["a", "b", "c"]);
    assert.deepEqual(saidSince(all, "gone", 2).map((x) => x.id), ["b", "c"]);
  });
});

describe("Terminals", () => {
  let root: string;
  let server: WebSocketServer;
  let dialed: { path: string; auth: string | undefined; socket: ServerSocket; got: (Buffer | string)[] }[];
  let journal: Journal;
  let said: BackfillMessage[];
  let emitted: Backfill[];
  let views: { view: string; reason: string | null; writerEpoch: number }[];
  let claims: string[];
  let released: string[];
  let refuseWith: string | null;
  let switches: string[];

  const harness = (id: HarnessId, tui?: string[]): Harness => ({
    id,
    catalog: async () => null,
    open: () => {
      throw new Error("not in these specs");
    },
    terminal: (spec) => ({
      argv: tui ?? ["sh", "-c", `printf 'resumed ${spec.native}\\r\\n'; stty size; while read line; do printf 'you said %s\\r\\n' "$line"; stty size; done`],
      env: { PATH: process.env.PATH ?? "" },
      cwd: root,
    }),
    transcript: () => said,
    transcriptFile: () => join(root, "transcript.jsonl"),
    modelIn: claudeModel,
    reads: async () => [],
  });

  function terminals(emit: (frame: Backfill) => number | null = (f) => (emitted.push(f), emitted.length), tui?: string[]): Terminals {
    const config = { desk: new URL(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/v1/box/connect`), botToken: "bot-token-1" } as BoxConfig;
    return new Terminals({
      config,
      journal,
      host: {
        claim: async (session) => (claims.push(session), refuseWith),
        release: (session) => void released.push(session),
      },
      harnesses: new Map([["claude", harness("claude", tui)]]),
      out: { emit, view: (f) => void views.push({ view: f.view, reason: f.reason, writerEpoch: f.writerEpoch }), switched: (f) => void switches.push(f.model) },
      context: () => ({ owner: null, machine: null }),
    });
  }

  const attach = { t: "attach" as const, session: { id: S1, fresh: false }, ticket: TICKET, writerEpoch: 3, cols: 100, rows: 30 };

  async function until(check: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 400 && !check(); i++) await new Promise((ok) => setTimeout(ok, 10));
    assert.ok(check(), `waited for ${what}`);
  }

  const shown = () => dialed[0]!.got.filter((g) => typeof g !== "string").map((g) => g.toString()).join("");

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "terminal-"));
    journal = Journal.open(join(root, "journal.jsonl"));
    journal.record({ k: "session", session: S1, at: 1 });
    said = [{ id: "a1", role: "owner", text: "before", at: 1 }, { id: "b1", role: "bot", text: "before too", at: 2 }];
    emitted = [];
    views = [];
    claims = [];
    released = [];
    refuseWith = null;
    switches = [];
    dialed = [];
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    server.on("connection", (socket, request) => {
      const d = { path: request.url ?? "", auth: request.headers.authorization, socket, got: [] as (Buffer | string)[] };
      socket.on("message", (data, binary) => d.got.push(binary ? (data as Buffer) : data.toString()));
      dialed.push(d);
    });
    await new Promise((ok) => server.once("listening", ok));
  });

  afterEach(async () => {
    await new Promise((ok) => server.close(ok));
    journal.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("runs the harness's TUI in a PTY on the ticket, and writes back what was said in it once the terminal ends", async () => {
    const t = terminals();
    await t.attach(attach);
    await until(() => dialed.length === 1 && shown().includes("30 100"), "the TUI on the ticket");
    assert.equal(dialed[0]!.path, `/v1/box/terminal/${TICKET}`);
    assert.equal(dialed[0]!.auth, "Bearer bot-token-1");
    assert.ok(shown().includes(`resumed ${S1}`));
    assert.deepEqual(claims, [S1]);
    await until(() => views.length === 1, "view terminal");
    assert.deepEqual(views, [{ view: "terminal", reason: null, writerEpoch: 3 }]);
    assert.equal(t.busy(), true);

    await t.attach(attach);
    assert.equal(dialed.length, 1);

    dialed[0]!.socket.send(JSON.stringify({ cols: 120, rows: 40 }));
    dialed[0]!.socket.send(Buffer.from("hello\r"));
    await until(() => shown().includes("you said hello") && shown().includes("40 120"), "the typed line and the new size");

    said = [...said, { id: "t1", role: "owner", text: "hello", at: 3 }, { id: "t2", role: "bot", text: "hi from the terminal", at: 4 }];
    dialed[0]!.socket.close(1000, "closed");
    await t.detach({ t: "detach", session: S1, writerEpoch: 3 });
    assert.deepEqual(emitted, [{
      t: "backfill", session: S1, harness: "claude", writerEpoch: 3, after: null, cursor: "t2", more: false,
      messages: [{ id: "t1", role: "owner", text: "hello", at: 3 }, { id: "t2", role: "bot", text: "hi from the terminal", at: 4 }],
    }]);
    assert.equal(journal.terminal(S1)!.state, "detached");
    assert.deepEqual(released, []);

    t.acked(1);
    assert.deepEqual(released, [S1]);
    assert.deepEqual(views.at(-1), { view: "chat", reason: null, writerEpoch: 3 });
    assert.equal(journal.terminal(S1)!.state, "done");
    assert.equal(t.busy(), false);
    await t.attach(attach);
    assert.equal(dialed.length, 1);
  });

  test("redraws the TUI for a device that joins, though its size did not change: one row short for a moment, then its size again", async () => {
    const sizes = "const o = process.stdout; o.on('resize', () => o.write(`${o.rows} ${o.columns}\\r\\n`)); o.write(`${o.rows} ${o.columns}\\r\\n`); process.stdin.resume();";
    const t = terminals(undefined, [process.execPath, "-e", sizes]);
    const drawn = () => shown().match(/\d+ \d+/g) ?? [];
    await t.attach(attach);
    await until(() => dialed.length === 1 && drawn().length === 1, "the TUI on the ticket");
    dialed[0]!.socket.send(JSON.stringify({ cols: 100, rows: 30 }));
    await new Promise((ok) => setTimeout(ok, 300));
    assert.deepEqual(drawn(), ["30 100"]);

    dialed[0]!.socket.send(TERMINAL_REDRAW);
    await until(() => drawn().length === 3, "a redraw");
    assert.deepEqual(drawn(), ["30 100", "29 100", "30 100"]);

    dialed[0]!.socket.close(1000, "closed");
    await t.detach({ t: "detach", session: S1, writerEpoch: 3 });
  });

  test("starts a separate TUI without resuming or importing a native conversation", async () => {
    const t = terminals();
    const separate = { ...attach, session: { id: "new-session", fresh: true }, standalone: true as const };
    await Promise.all([t.attach(separate), t.attach(separate)]);
    await until(() => dialed.length === 1 && shown().includes("resumed null"), "a separate TUI");
    assert.deepEqual(claims, [separate.session.id]);
    const socket = dialed[0]!.socket;
    socket.send(Buffer.from("first input\r"));
    await until(() => shown().includes("you said first input"), "native input");
    await t.detach({ t: "detach", session: separate.session.id, writerEpoch: separate.writerEpoch });
    assert.deepEqual(emitted.map((f) => f.messages), [[]]);
    t.acked(1);
    assert.deepEqual(released, [separate.session.id]);
    assert.equal(t.busy(), false);
  });

  test("tells the Desk each model the owner switches to in the TUI, read from what its transcript gained since it opened", async () => {
    const transcript = join(root, "transcript.jsonl");
    const line = (o: Record<string, unknown>) => JSON.stringify(o) + "\n";
    const reply = (model: string) => line({ type: "assistant", message: { role: "assistant", model, content: [{ type: "text", text: "hi" }] } });
    const set = (named: string) => line({ type: "user", message: { role: "user", content: `<local-command-stdout>Set model to \`${named}\` and saved as your default for new sessions</local-command-stdout>` } });
    writeFileSync(transcript, reply("claude-opus-5-5"));
    const t = terminals();
    await t.attach(attach);
    await until(() => dialed.length === 1 && shown().includes("30 100"), "the TUI on the ticket");
    await new Promise((ok) => setTimeout(ok, MODEL_POLL_MS * 1.5));
    assert.deepEqual(switches, []);

    appendFileSync(transcript, set("Sonnet 5.5"));
    await until(() => switches.length === 1, "the /model pick");
    const half = reply("claude-fable-5-2");
    appendFileSync(transcript, half.slice(0, 20));
    await new Promise((ok) => setTimeout(ok, MODEL_POLL_MS * 1.5));
    appendFileSync(transcript, half.slice(20) + reply("claude-fable-5-2"));
    await until(() => switches.length === 2, "the reply on the new model");
    await new Promise((ok) => setTimeout(ok, MODEL_POLL_MS * 1.5));
    assert.deepEqual(switches, ["Sonnet 5.5", "claude-fable-5-2"]);

    dialed[0]!.socket.close(1000, "closed");
    await t.detach({ t: "detach", session: S1, writerEpoch: 3 });
  });

  test("keeps the TUI through a dropped socket and dials the ticket again, and an attach after a restart keeps where the terminal started", async () => {
    const t = terminals();
    await t.attach(attach);
    await until(() => dialed.length === 1 && shown().includes("30 100"), "the TUI on the ticket");
    const first = journal.terminal(S1)!;
    assert.equal(first.start, "b1");

    dialed[0]!.socket.terminate();
    await until(() => dialed.length === 2, "a second dial");
    assert.equal(dialed[1]!.path, `/v1/box/terminal/${TICKET}`);
    dialed[1]!.socket.send(Buffer.from("again\r"));
    const after = () => dialed[1]!.got.filter((g) => typeof g !== "string").map((g) => g.toString()).join("");
    await until(() => after().includes("you said again"), "the same TUI answering on the new socket");
    assert.ok(!after().includes("resumed"));

    said = [...said, { id: "t1", role: "owner", text: "again", at: 3 }];
    const restarted = terminals();
    await restarted.attach(attach);
    await until(() => dialed.length === 3, "the restarted box's dial");
    assert.deepEqual(journal.terminal(S1), { ...first, state: "attached" });
    await restarted.shutdown();
    await t.shutdown();
  });

  test("opens nothing when the supervisor will not give the session up, or the machine never ran it", async () => {
    refuseWith = "A reply is still on its way. Open the terminal once it is done.";
    await terminals().attach(attach);
    await terminals().attach({ ...attach, session: { id: "unknown", fresh: false } });
    await terminals().attach({ ...attach, session: { id: S1, fresh: false, harness: "codex" } });
    assert.deepEqual(views.map((v) => v.reason), [
      "A reply is still on its way. Open the terminal once it is done.",
      "No native session is available for this conversation. Start a new session and open it in the terminal.",
      "This conversation runs on Codex, which this machine does not have.",
    ]);
    assert.equal(dialed.length, 0);
    assert.equal(journal.terminal(S1), null);
  });

  test("pages a long terminal 100 messages at a time, each after the last one's ack, pages again from the Desk's cursor, and resumes after a restart", async () => {
    const emit = (f: Backfill) => {
      const seq = journal.nextSeq();
      journal.record({ k: "frame", frame: { ...f, seq } as Extract<BoxFrame, { seq: number }> });
      emitted.push(f);
      return seq;
    };
    const t = terminals(emit);
    await t.attach(attach);
    await until(() => views.length === 1, "view terminal");
    said = [...said, ...Array.from({ length: 250 }, (_, i): BackfillMessage => ({ id: `n${i}`, role: i % 2 ? "bot" : "owner", text: `m${i}`, at: 10 + i }))];
    dialed[0]!.socket.close();
    await t.detach({ t: "detach", session: S1, writerEpoch: 3 });
    const shape = () => emitted.map((p) => [p.after, p.cursor, p.more, p.messages.length]);
    assert.deepEqual(shape(), [[null, "n99", true, 100]]);
    t.acked(journal.nextSeq() - 1);
    journal.record({ k: "acked", seq: journal.nextSeq() - 1 });
    assert.deepEqual(shape(), [[null, "n99", true, 100], ["n99", "n199", true, 100]]);

    t.resend({ t: "resend", session: S1, writerEpoch: 3, after: "n149" });
    assert.deepEqual(shape().at(-1), ["n149", "n249", false, 100]);

    const restarted = terminals(emit);
    restarted.opened();
    assert.equal(emitted.length, 3);
    journal.record({ k: "acked", seq: journal.nextSeq() - 1 });
    restarted.acked(journal.nextSeq() - 1);
    assert.equal(journal.terminal(S1)!.state, "done");
    assert.deepEqual(views.at(-1), { view: "chat", reason: null, writerEpoch: 3 });
  });

  test("answers a detach for a terminal this machine never opened with one empty last page, and ignores an older epoch's", async () => {
    const t = terminals();
    await t.detach({ t: "detach", session: S1, writerEpoch: 5 });
    assert.deepEqual(emitted, [{ t: "backfill", session: S1, harness: "claude", writerEpoch: 5, after: null, cursor: null, more: false, messages: [] }]);
    await t.attach({ ...attach, writerEpoch: 7 });
    await until(() => views.length === 1, "view terminal");
    await t.detach({ t: "detach", session: S1, writerEpoch: 6 });
    assert.equal(emitted.length, 1);
    await t.shutdown();
  });
});
