// `with-key <id> <command...>`: runs one command with a key that the owner keeps for programs. The gateway lends the key
// for that command alone, and what it prints shows the names of the variables in place of their values.
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { Transform, type TransformCallback } from "node:stream";

/** Shorter values, such as a region, are words that also stand for themselves. */
const BLANKED_FROM = 8;
const OWN_FAILURE = 125;
const NOT_FOUND = 127;
const NOT_RUNNABLE = 126;
const LEND_MS = 20_000;

/** A value as it is, in a URL, and in JSON. */
const forms = (value: string) => [...new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])];

/** Puts names in place of the values they stand for, also where a value comes in two pieces. */
export class Blank extends Transform {
  private readonly secrets: { bytes: Buffer; name: Buffer }[];
  private held = Buffer.alloc(0);

  constructor(values: Record<string, string>) {
    super();
    this.secrets = Object.entries(values)
      .filter(([, value]) => value.trim().length >= BLANKED_FROM)
      .flatMap(([name, value]) => forms(value.trim()).map((form) => ({ bytes: Buffer.from(form), name: Buffer.from(`[${name}]`) })))
      .sort((a, b) => b.bytes.length - a.bytes.length);
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    const text = this.held.length ? Buffer.concat([this.held, chunk]) : chunk;
    const { out, from } = this.blank(text);
    const keep = this.begun(text.subarray(from));
    out.push(text.subarray(from, text.length - keep));
    this.held = Buffer.from(text.subarray(text.length - keep));
    done(null, Buffer.concat(out));
  }

  override _flush(done: TransformCallback): void {
    done(null, this.held);
  }

  private blank(text: Buffer): { out: Buffer[]; from: number } {
    const out: Buffer[] = [];
    let from = 0;
    for (;;) {
      let next: { at: number; bytes: Buffer; name: Buffer } | null = null;
      for (const secret of this.secrets) {
        const at = text.indexOf(secret.bytes, from);
        if (at !== -1 && (!next || at < next.at)) next = { at, ...secret };
      }
      if (!next) return { out, from };
      out.push(text.subarray(from, next.at), next.name);
      from = next.at + next.bytes.length;
    }
  }

  /** How many of the last bytes can be the start of a value that goes on in the next piece. */
  private begun(text: Buffer): number {
    let most = 0;
    for (const { bytes } of this.secrets) {
      for (let n = Math.min(bytes.length - 1, text.length); n > most; n--) {
        if (text.subarray(text.length - n).equals(bytes.subarray(0, n))) most = n;
      }
    }
    return most;
  }
}

async function lend(id: string): Promise<Record<string, string>> {
  const { BOT_GATEWAY_URL: gateway, BOT_TOKEN: token, BUCKY_SESSION: session } = process.env;
  if (!gateway || !token) throw new Error("This shell is not one of the bot's.");
  const answer = await fetch(`${gateway}/v1/machine/keys/${encodeURIComponent(id)}`, {
    headers: { authorization: `Bearer ${token}`, ...(session && { "x-bot-session": session }) },
    signal: AbortSignal.timeout(LEND_MS),
  }).catch(() => {
    throw new Error("Bucky could not be reached, so nothing ran. Try again in a minute.");
  });
  const { env, error } = (await answer.json().catch(() => ({}))) as { env?: Record<string, string>; error?: string };
  if (!answer.ok || !env) throw new Error(error ?? `Bucky could not lend ${id} (${answer.status}), so nothing ran. Try again in a minute.`);
  return env;
}

async function main([id, command, ...args]: string[]): Promise<number> {
  if (!id || !command) throw new Error("Usage: with-key <id> <command> [arguments]");
  const lent = await lend(id);
  const child = spawn(command, args, { env: { ...process.env, ...lent }, stdio: ["inherit", "pipe", "pipe"] });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
  for (const out of ["stdout", "stderr"] as const) {
    process[out].on("error", () => child.kill("SIGPIPE"));
    child[out].pipe(new Blank(lent)).pipe(process[out]);
  }
  return new Promise((resolve) => {
    child.on("error", ({ code, message }: NodeJS.ErrnoException) => {
      console.error(`with-key: ${command}: ${code === "ENOENT" ? "command not found" : message}`);
      resolve(code === "ENOENT" ? NOT_FOUND : NOT_RUNNABLE);
    });
    child.on("close", (code, signal) => resolve(code ?? 128 + constants.signals[signal!]));
  });
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error: Error) => {
    console.error(`with-key: ${error.message}`);
    process.exitCode = OWN_FAILURE;
  });
}
