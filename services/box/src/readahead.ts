// What a harness reads from the disk a piece at a time, brought into memory in one go. The machine's disk is on the
// network, and after a sleep most files are no longer in memory: each piece a harness asks for then takes 2 to 14 ms.
// Codex goes through its databases every time it starts, which took it up to 35 seconds that way.
import { open, stat } from "node:fs/promises";

/** One leaves half of the disk's speed unused, and four would leave no thread for anything else. */
const READERS = 2;
const CHUNK = 1024 * 1024;
const MOST = 128 * CHUNK;
/** Of a larger file, a harness that runs needs little. Only one that starts goes through it. */
const LARGE = 8 * CHUNK;

type Paths = readonly string[] | Promise<readonly string[]>;

const sized = async (paths: Paths) =>
  Promise.all((await paths).map(async (path) => ({ path, size: await stat(path).then((s) => s.size, () => 0) })));

export async function largeOf(paths: Paths): Promise<string[]> {
  return (await sized(paths)).filter(({ size }) => size > LARGE).map(({ path }) => path);
}

/** For a harness that starts, or one that already `runs`. */
export async function readAhead(paths: Paths, runs = false): Promise<void> {
  const files = (await sized(paths)).filter(({ size }) => !runs || size <= LARGE).sort((a, b) => a.size - b.size);
  await Promise.all(Array.from({ length: READERS }, async () => {
    const chunk = Buffer.allocUnsafe(CHUNK);
    for (let next; (next = files.shift()); ) await readThrough(next.path, chunk).catch(() => {});
  }));
}

async function readThrough(path: string, chunk: Buffer): Promise<void> {
  const file = await open(path);
  try {
    for (let left = MOST; left > 0; ) {
      const { bytesRead } = await file.read(chunk, 0, CHUNK, null);
      if (bytesRead === 0) return;
      left -= bytesRead;
    }
  } finally {
    await file.close();
  }
}
