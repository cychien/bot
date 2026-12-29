import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { type IncomingMessage, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { BuckyCall } from "../../chat/src/wire.ts";
import { handOver, putWithKey } from "../src/keys.ts";
import { Blank } from "../src/withkey.ts";

const KEY = "AKIAGARDENROSES";
const SECRET = 'roses/are+red "and" thorny';
const lent = { AWS_ACCESS_KEY_ID: KEY, AWS_SECRET_ACCESS_KEY: SECRET, AWS_REGION: "eu-1" };

function folder(t: TestContext): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "box-keys-")));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

async function blanked(values: Record<string, string>, pieces: string[]): Promise<string[]> {
  const blank = new Blank(values);
  const out: string[] = [];
  blank.on("data", (chunk: Buffer) => out.push(chunk.toString()));
  for (const piece of pieces) blank.write(piece);
  blank.end();
  await once(blank, "end");
  return out;
}

test("what a program prints shows the names of a key's variables in place of their values", async () => {
  const say = async (values: Record<string, string>, ...pieces: string[]) => (await blanked(values, pieces)).join("");
  assert.equal(await say(lent, `id ${KEY}, secret ${SECRET}, again ${KEY}\n`), "id [AWS_ACCESS_KEY_ID], secret [AWS_SECRET_ACCESS_KEY], again [AWS_ACCESS_KEY_ID]\n");
  assert.equal(await say(lent, `?key=${encodeURIComponent(SECRET)}&x=${JSON.stringify(SECRET)}`), '?key=[AWS_SECRET_ACCESS_KEY]&x="[AWS_SECRET_ACCESS_KEY]"');
  assert.equal(await say(lent, "nothing to hide in eu-1\n"), "nothing to hide in eu-1\n");
  for (let cut = 1; cut < KEY.length; cut++) assert.equal(await say(lent, `a ${KEY.slice(0, cut)}`, `${KEY.slice(cut)} b`), "a [AWS_ACCESS_KEY_ID] b");
  assert.equal(await say(lent, ...`${KEY}${KEY} ${SECRET}`), "[AWS_ACCESS_KEY_ID][AWS_ACCESS_KEY_ID] [AWS_SECRET_ACCESS_KEY]");
  assert.equal(await say(lent, "ends in AKIAGARD"), "ends in AKIAGARD");
  assert.equal(await say({ SHORT: "sk-garden-1", LONG: "sk-garden-1-of-roses" }, "sk-garden-1-of-roses sk-garden-1"), "[LONG] [SHORT]");
  assert.equal(await say({ FILE: "-----BEGIN KEY-----\nroses\n-----END KEY-----\n" }, "-----BEGIN KEY-----\nroses\n-----END KEY-----\n"), "[FILE]\n");
  assert.deepEqual(await blanked(lent, ["prompt> ", "AK", "IA!"]), ["prompt> ", "AKIA!"]);
});

/** A machine's gateway, and `with-key` as the bot's shells find it. */
async function machine(t: TestContext, answer: () => { status?: number; body: unknown } = () => ({ body: { env: lent } })) {
  const home = folder(t);
  putWithKey(home);
  const asked: Pick<IncomingMessage, "method" | "url" | "headers">[] = [];
  const gateway = createServer((req, res) => {
    asked.push(req);
    const { status = 200, body } = answer();
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const env: NodeJS.ProcessEnv = {
    PATH: `${join(home, ".local", "bin")}:/usr/bin:/bin`, HOME: home, BOT_TOKEN: "bridge", BUCKY_SESSION: "s-1",
    BOT_GATEWAY_URL: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`,
  };
  const start = (line: string, more: NodeJS.ProcessEnv = {}) => spawn("/bin/sh", ["-c", line], { env: { ...env, ...more }, cwd: home });
  const ended = async (child: ChildProcess) => {
    const said = { out: "", err: "" };
    child.stdout!.on("data", (chunk) => (said.out += chunk));
    child.stderr!.on("data", (chunk) => (said.err += chunk));
    const [code, signal] = await once(child, "close");
    return { code, signal, ...said };
  };
  return { home, asked, start, ended, run: (line: string, more?: NodeJS.ProcessEnv) => ended(start(line, more)) };
}

test("with-key lends a key to one command and passes everything else through", async t => {
  const { asked, start, ended, run } = await machine(t);
  const shown = await run(`with-key aws sh -c 'test "$AWS_SECRET_ACCESS_KEY" = "$WANT" && echo "has $AWS_ACCESS_KEY_ID in $AWS_REGION as $1"; echo "$AWS_SECRET_ACCESS_KEY" >&2; exit 7' - "a  b"; echo "$?, then \${AWS_ACCESS_KEY_ID-nothing}"`, { WANT: SECRET });
  assert.deepEqual(shown, { code: 0, signal: null, out: "has [AWS_ACCESS_KEY_ID] in eu-1 as a  b\n7, then nothing\n", err: "[AWS_SECRET_ACCESS_KEY]\n" });
  assert.deepEqual(asked.map(({ method, url, headers }) => [method, url, headers.authorization, headers["x-bot-session"]]), [["GET", "/v1/machine/keys/aws", "Bearer bridge", "s-1"]]);

  const piped = start("with-key aws tr a-z A-Z");
  piped.stdin.end("from stdin");
  assert.equal((await ended(piped)).out, "FROM STDIN");
  assert.equal((await run("with-key aws yes | head -1")).out, "y\n");
  assert.equal((await run("with-key aws sh -c 'kill -TERM $$'; echo $?")).out, "143\n");

  const child = start("exec with-key aws sh -c 'trap \"echo stopped; exit 3\" TERM; echo ready; while :; do sleep 0.05; done'");
  const end = ended(child);
  await once(child.stdout, "data");
  child.kill("SIGTERM");
  assert.deepEqual(await end, { code: 3, signal: null, out: "ready\nstopped\n", err: "" });
});

test("with-key says why nothing ran", async t => {
  let answer: { status?: number; body: unknown } = { body: { error: "The owner paused aws." } };
  const { run } = await machine(t, () => answer);
  const says = async (line: string, more?: NodeJS.ProcessEnv) => {
    const { code, out, err } = await run(line, more);
    assert.equal(out, "");
    return [code, err];
  };
  assert.deepEqual(await says("with-key aws echo ran"), [125, "with-key: The owner paused aws.\n"]);
  answer = { status: 403, body: { error: "Ask the owner first." } };
  assert.deepEqual(await says("with-key aws echo ran"), [125, "with-key: Ask the owner first.\n"]);
  answer = { status: 502, body: "down" };
  assert.deepEqual(await says("with-key aws echo ran"), [125, "with-key: Bucky could not lend aws (502), so nothing ran. Try again in a minute.\n"]);
  assert.deepEqual(await says("with-key aws echo ran", { BOT_GATEWAY_URL: "http://127.0.0.1:9" }), [125, "with-key: Bucky could not be reached, so nothing ran. Try again in a minute.\n"]);
  assert.deepEqual(await says("with-key aws echo ran", { BOT_TOKEN: "" }), [125, "with-key: This shell is not one of the bot's.\n"]);
  assert.deepEqual(await says("with-key aws"), [125, "with-key: Usage: with-key <id> <command> [arguments]\n"]);
  answer = { body: { env: lent } };
  assert.deepEqual(await says("with-key aws no-such-program"), [127, "with-key: no-such-program: command not found\n"]);
});

test("a key that the bot made goes from its file to the owner's Connections and nowhere else", async t => {
  const home = folder(t);
  const root = join(home, "work");
  mkdirSync(root);
  const sent: BuckyCall[] = [];
  let ok = true;
  const ask = (args: Record<string, unknown>) =>
    handOver({ id: "c-1", turn: "t-1", tool: "request_connector", args: { id: "aws", provider: "env", ...args } }, home, root, async (call) => {
      sent.push(call);
      return { ok, text: ok ? "Saved." : "Nothing was saved." };
    });
  const file = join(root, "key.json");
  const write = () => writeFileSync(file, JSON.stringify(lent));

  assert.deepEqual(await ask({}), { ok: true, text: "Saved." });
  assert.deepEqual(sent.pop()!.args, { id: "aws", provider: "env" });

  for (const named of [file, "key.json", "~/work/key.json"]) {
    write();
    assert.deepEqual(await ask({ file: named }), { ok: true, text: "Saved. The file is gone." });
    assert.deepEqual(sent.pop()!.args, { id: "aws", provider: "env", secret: JSON.stringify(lent) });
    assert.equal(existsSync(file), false);
  }

  write();
  ok = false;
  assert.deepEqual(await ask({ file }), { ok: false, text: "Nothing was saved." });
  assert.equal(readFileSync(file, "utf8"), JSON.stringify(lent));
  sent.length = 0;

  assert.deepEqual(await ask({ file: "gone.json" }), { ok: false, text: `There is no file ${join(root, "gone.json")}.` });
  assert.deepEqual(await ask({ file: root }), { ok: false, text: `There is no file ${root}.` });
  assert.deepEqual(await ask({ file: 7 }), { ok: false, text: "Give the path of the file that holds the key in file." });
  writeFileSync(file, "x".repeat(65 * 1024));
  assert.deepEqual(await ask({ file }), { ok: false, text: `${file} is too large to be a key.` });
  const told = await ask({ secret: KEY });
  assert.match(told.text, /^Nothing was saved\. Never put a key in a call\./);
  assert.doesNotMatch(told.text, new RegExp(KEY));
  assert.deepEqual(sent, []);
});
