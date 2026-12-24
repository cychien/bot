// Ready for a sleep: every harness started, and enough free memory that the sleep keeps all that is in use.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { getHeapStatistics } from "node:v8";
import { type Ballast, type Memory, dropSpare, dropUnused, endConnections, getReady, giveBack, makeRoom, memoryOf, readBack } from "../src/rest.ts";

const never = new AbortController().signal;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A machine lent `available` MB, whose platform gives 4 GB once less than 512 MB is left, `lateMs` after it falls short.
 * `files` MB of it hold files, `mapped` MB of them those of running programs. The kernel drops them once nothing else is
 * free. */
function machine({ available = 750, used = 870, files = 0, mapped = 0, lateMs = 0, gives = 4000 } = {}) {
  let ballast = 0;
  let lent = 0;
  let shortSince: number | null = null;
  const seen = { taken: 0, dropped: 0 };
  const memory = async (): Promise<Memory> => {
    const left = available + lent - ballast;
    if (left < 512) shortSince ??= Date.now();
    if (shortSince !== null && lent === 0 && Date.now() - shortSince >= lateMs) lent = gives;
    files = Math.min(files, Math.max(0, available + lent - ballast));
    mapped = Math.min(mapped, files);
    return { free: available + lent - ballast - files, available: available + lent - ballast, used: used + files + ballast, files, mapped };
  };
  const take = async (): Promise<Ballast> => {
    seen.taken++;
    return { add: async () => void (ballast += 16), drop: async () => { seen.dropped++; ballast = 0; } };
  };
  return { memory, take, seen, held: () => ballast };
}

describe("connections", () => {
  const line = (pid: number, from: string, to: string, lastsnd: number, lastrcv: number) =>
    `0      0      ${from}    ${to} users:(("node-MainThread",pid=${pid},fd=21)) cubic wscale:13,7 rto:208 rtt:6.612/10.834 busy:44ms lastsnd:${lastsnd} lastrcv:${lastrcv} lastack:${lastrcv} pacing_rate 33584872bps minrtt:1.305\n`;
  const [FROM, TO, FROM6, TO6] = ["172.16.8.206:58228", "172.66.0.218:443", "[2605:4c40::2]:40312", "[2606:4700::1111]:443"];

  test("of one process end before a sleep, and those of no other", async () => {
    const ended: string[][] = [];
    const listed = line(2585, FROM, TO, 1_780, 1_728) + line(25850, FROM, TO, 1_780, 1_728) + line(2585, FROM6, TO6, 1_900, 1_010);
    await endConnections(2585, never, async () => listed, async (...connection) => void ended.push(connection));
    assert.deepEqual(ended, [[FROM, TO], [FROM6, TO6]]);
  });

  test("end once their last answer is in, not before", async () => {
    const seen = [line(1, FROM, TO, 276, 276), line(1, FROM, TO, 904, 4), line(1, FROM, TO, 1_900, 1_000)];
    let looks = 0;
    let endedAt = 0;
    await endConnections(1, never, async () => seen[looks++]!, async () => void (endedAt = looks));
    assert.deepEqual([looks, endedAt], [3, 3]);
  });

  test("stay while something still comes in, which holds the sleep only for a while", async () => {
    const from = Date.now();
    let looks = 0;
    await endConnections(1, never, async () => (looks++, line(1, FROM, TO, 9_000, 3)), async () => assert.fail("ended a download"));
    assert(Date.now() - from < 4_000);
    assert(looks < 20, `${looks} looks`);
  });

  test("hold up no work that comes meanwhile", async () => {
    const from = Date.now();
    await endConnections(1, AbortSignal.timeout(100), async () => line(1, FROM, TO, 9_000, 3), async () => assert.fail("ended one"));
    assert(Date.now() - from < 900);
  });

  test("stay once work comes, and where the machine cannot list them", async () => {
    const keep = async () => assert.fail("ended one");
    await endConnections(1, AbortSignal.abort(), async () => line(1, FROM, TO, 1_780, 1_728), keep);
    await endConnections(1, never, async () => "", keep);
    await endConnections(process.pid, never);
  });
});

describe("memory", () => {
  const meminfo = "MemTotal:        8154112 kB\nMemFree:          696320 kB\nMemAvailable:     768000 kB\nCached:           378000 kB\nActive(file):     307200 kB\nInactive(file):   102400 kB\nMapped:           204800 kB\n";
  const vmstat = "nr_free_pages 174080\nballoon_inflate 1700000\nballoon_deflate 16000\nballoon_migrate 0\n";

  test("counts what the balloon lent out as neither free nor used, and files apart from those of programs", () => {
    assert.deepEqual(memoryOf(meminfo, vmstat), { free: 680, available: 750, used: 8154112 / 1024 - 1684000 / 256 - 680, files: 400, mapped: 200 });
  });

  test("is unknown on a machine with no balloon", () => {
    assert.equal(memoryOf(meminfo, "nr_free_pages 174080\n"), null);
    assert.equal(memoryOf(meminfo, "balloon_inflate 0\nballoon_deflate 0\n"), null);
    assert.equal(memoryOf("", vmstat), null);
  });
});

describe("room for a sleep", () => {
  test("takes memory until the platform lends more, then gives it all back", async () => {
    const m = machine({ lateMs: 60 });
    await makeRoom(never, m.memory, m.take);
    const after = await m.memory();
    assert.ok(after.free > after.used, `${after.free} MB free for ${after.used} MB in use`);
    assert.deepEqual({ ...m.seen, held: m.held() }, { taken: 1, dropped: 1, held: 0 });
  });

  test("never leaves the machine short: it stops taking once the platform is due to notice", async () => {
    const m = machine({ lateMs: 60 });
    let least = Infinity;
    await makeRoom(never, async () => { const now = await m.memory(); least = Math.min(least, now.available); return now; }, m.take);
    assert.ok(least > 400, `${least} MB were left`);
  });

  test("leaves in memory what programs use, and the files of none that are few", async () => {
    const m = machine({ files: 340, mapped: 220, lateMs: 60 });
    await makeRoom(never, m.memory, m.take);
    const { files, free, used } = await m.memory();
    assert.equal(files, 340);
    assert.ok(free > used);
  });

  test("takes nothing where there is room already, or no balloon", async () => {
    const roomy = machine({ available: 2700 });
    await makeRoom(never, roomy.memory, roomy.take);
    assert.equal(roomy.seen.taken, 0);
    const bare = machine();
    await makeRoom(never, async () => null, bare.take);
    assert.equal(bare.seen.taken, 0);
  });

  test("gives the memory back at once when work comes", async () => {
    const m = machine({ lateMs: 60_000 });
    const work = new AbortController();
    const made = makeRoom(work.signal, m.memory, m.take);
    await pause(60);
    assert.ok(m.held() > 0);
    work.abort();
    await made;
    assert.equal(m.held(), 0);
  });

});

describe("files of no running program", () => {
  const cleared = async (files: number, mapped: number) => {
    let clears = 0;
    await dropSpare(machine({ files, mapped }).memory, async () => void clears++);
    return clears;
  };

  test("go where they are many, as after work on a large project", async () => {
    assert.equal(await cleared(900, 200), 1);
  });

  test("stay where they are few, however much the programs use of theirs", async () => {
    assert.equal(await cleared(320, 200), 0);
    assert.equal(await cleared(700, 600), 0);
  });

  test("stay on a machine with no balloon", async () => {
    await dropSpare(async () => null, async () => assert.fail("cleared"));
  });
});

describe("ready for a sleep", () => {
  function recorded(starting = (): boolean => false) {
    const done: string[] = [];
    const steps = {
      giveBack: async () => void done.push("give back"),
      programFiles: async () => ["/bin/harness"],
      drop: async (files: readonly string[]) => void done.push("drop " + files.join(" ")),
      dropSpare: async () => void done.push("drop spare"),
      readBack: async (reads: readonly string[]) => void done.push("read back " + reads.join(" ")),
      makeRoom: async () => void done.push("room"),
    };
    const harnesses = { starting, reads: async () => ["/home/state.sqlite", "/home/logs.sqlite"], bulky: async () => ["/home/logs.sqlite"] };
    return { ready: (signal: AbortSignal) => getReady(harnesses, signal, steps), done, steps };
  }

  test("waits for a harness that is still starting, then keeps what the next turn needs and no more before it makes room", async () => {
    let starting = true;
    const { ready, done } = recorded(() => starting);
    const got = ready(never);
    await pause(60);
    assert.deepEqual(done, []);
    starting = false;
    await got;
    assert.deepEqual(done, ["give back", "drop /bin/harness /home/logs.sqlite", "drop spare", "read back /home/state.sqlite /home/logs.sqlite", "room"]);
  });

  test("does nothing more once work comes", async () => {
    const work = new AbortController();
    const { ready, done } = recorded(() => true);
    const got = ready(work.signal);
    work.abort();
    await got;
    assert.deepEqual(done, []);
  });

  test("stops between two steps when work comes", async () => {
    const work = new AbortController();
    const { ready, done, steps } = recorded();
    steps.dropSpare = async () => { done.push("drop spare"); work.abort(); };
    await ready(work.signal);
    assert.deepEqual(done.at(-1), "drop spare");
  });

  test("lets the machine sleep as it is where a step fails", async () => {
    const { ready, done, steps } = recorded();
    steps.drop = async () => { throw new Error("no dd here"); };
    await ready(never);
    assert.deepEqual(done, ["give back"]);
  });

  test("keeps no memory for garbage", async () => {
    const work = Array.from({ length: 400_000 }, (_, i) => ({ i, text: `line ${i}` }));
    const busy = getHeapStatistics().total_heap_size;
    work.length = 0;
    await giveBack();
    assert.ok(getHeapStatistics().total_heap_size < busy / 2);
  });

  test("reads back the certificates with the small files the harnesses read", async () => {
    const certificates = mkdtempSync(join(tmpdir(), "box-certs-"));
    for (const name of ["a.pem", "b.pem"]) writeFileSync(join(certificates, name), "a certificate");
    const got: unknown[] = [];
    const read = async (paths: readonly string[] | Promise<readonly string[]>, runs?: boolean) => void got.push((await paths).toSorted(), runs);
    await readBack(["/home/state.sqlite"], certificates, read);
    await readBack(["/home/state.sqlite"], join(certificates, "gone"), read);
    assert.deepEqual(got, [["/home/state.sqlite", join(certificates, "a.pem"), join(certificates, "b.pem")].toSorted(), true, ["/home/state.sqlite"], true]);
  });

  test("changes no file it drops from memory, and does without those that are gone", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "box-rest-")), "program");
    writeFileSync(file, "still here");
    await dropUnused([file, join(tmpdir(), "gone")]);
    assert.equal(readFileSync(file, "utf8"), "still here");
  });
});
