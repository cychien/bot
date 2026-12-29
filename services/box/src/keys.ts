// Keys on the bot's own computer: `with-key` for its shells, and the way of one that the bot made itself to the owner's
// Connections, on which no conversation sees it.
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { BuckyAnswer, BuckyCall } from "../../chat/src/wire.ts";

const FILE_LIMIT = 64 * 1024;
const PROGRAM = join(import.meta.dirname, "withkey.ts");

/** Puts `with-key` on the PATH of the bot's shells, as this version of the box has it and run by its own node. */
export function putWithKey(home: string): void {
  const bin = join(home, ".local", "bin");
  const path = join(bin, "with-key");
  try {
    mkdirSync(bin, { recursive: true });
    writeFileSync(path + ".next", `#!/bin/sh\nexec '${process.execPath}' '${PROGRAM}' "$@"\n`);
    chmodSync(path + ".next", 0o755);
    renameSync(path + ".next", path);
  } catch (error) {
    console.error("box: could not put with-key in the shell:", (error as Error).message);
  }
}

const refused = (text: string): BuckyAnswer => ({ ok: false, text });

/** Sends a request for a connection with the key that its `file` holds, which goes once the key is kept. */
export async function handOver(call: BuckyCall, home: string, root: string, send: (call: BuckyCall) => Promise<BuckyAnswer>): Promise<BuckyAnswer> {
  const { file, ...args } = (call.args ?? {}) as Record<string, unknown>;
  if (args.secret !== undefined) return refused("Nothing was saved. Never put a key in a call. Write it to a file without printing it, and give its path in file.");
  if (file === undefined) return send(call);
  if (typeof file !== "string" || !file) return refused("Give the path of the file that holds the key in file.");
  const path = resolve(root, file.replace(/^~(?=\/)/, home));
  const found = await stat(path).catch(() => null);
  if (!found?.isFile()) return refused(`There is no file ${path}.`);
  if (found.size > FILE_LIMIT) return refused(`${path} is too large to be a key.`);
  const answer = await send({ ...call, args: { ...args, secret: await readFile(path, "utf8") } });
  if (!answer.ok) return answer;
  const gone = await rm(path).then(() => true, () => false);
  return { ...answer, text: `${answer.text} ${gone ? "The file is gone." : `Delete ${path} now, as Bucky could not.`}` };
}
