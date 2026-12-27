import assert from "node:assert/strict";
import { test } from "node:test";
import { groupRoom, machineRoom, memoryGroups, MemoryGuard, type Room } from "../src/memory.ts";
import { anonymousByRoot } from "../src/processes.ts";

test("a balloon can still give memory back, a small MemFree alone says nothing", () => {
  const info = "MemTotal: 8388608 kB\nMemFree: 512 kB\nMemAvailable: 204800 kB\n";
  assert.deepEqual(machineRoom(info, "balloon_inflate 40488960\nballoon_deflate 39964672"), { totalMiB: 8192, availableMiB: 2248 });
  assert.deepEqual(machineRoom(info, ""), { totalMiB: 8192, availableMiB: 200 });
  assert.equal(machineRoom("MemTotal: 8388608 kB", ""), null);
});

test("only the box's cgroup and its visible ancestors can limit its memory", () => {
  const mount = (root: string) => `39 38 0:21 ${root} /sys/fs/cgroup rw - cgroup2 cgroup2 rw`;
  assert.deepEqual(memoryGroups("0::/sprite-workload\n", mount("/sprite-system")), []);
  assert.deepEqual(memoryGroups("0::/guests/bot/chat", mount("/guests")), ["/sys/fs/cgroup/bot/chat", "/sys/fs/cgroup/bot", "/sys/fs/cgroup"]);
  assert.deepEqual(memoryGroups("0::/guests-extra", mount("/guests")), []);
  assert.deepEqual(memoryGroups("0::/", mount("/")), ["/sys/fs/cgroup"]);
  assert.deepEqual(memoryGroups("0::/../another", mount("/")), []);
  assert.deepEqual(memoryGroups("2:memory:/", mount("/")), []);
});

test("reclaimable files count as room and unavailable readings cannot trigger a cut", () => {
  const stat = "anon 123\ninactive_file 536870912\n";
  assert.deepEqual(groupRoom("2147483648\n", "2013265920\n", stat), { totalMiB: 2048, availableMiB: 640 });
  assert.equal(groupRoom("max", "30200", stat), null);
  assert.equal(groupRoom("100", "", stat), null);
  assert.equal(groupRoom("100", "98", ""), null);
});

test("each harness accounts for its own workers including child process groups, leaving other services alone", () => {
  const row = (pid: number, parent: number, group: number, mib: number) =>
    `Pid:\t${pid}\nPPid:\t${parent}\nNSpgid:\t${group}\nRssAnon:\t${mib * 1024} kB\nRssFile: 1000000 kB`;
  const totals = anonymousByRoot([20, 30], [
    row(24, 23, 23, 60), row(20, 10, 20, 100), row(23, 21, 23, 50), row(21, 20, 20, 40),
    row(30, 10, 30, 200), row(10, 1, 10, 100), row(31, 1, 31, 3000), row(40, 41, 40, 1), row(41, 40, 40, 1), "",
  ]);
  assert.deepEqual([...totals], [[20, { mib: 250, groups: [23] }], [30, { mib: 200, groups: [] }]]);
});

function machine() {
  let room: Room | null = null;
  const interrupted: [string, readonly number[]][] = [];
  const readings: boolean[] = [];
  const tasks = new Map([[3, { mib: 600, groups: [] as number[] }], [5, { mib: 2400, groups: [7] }]]);
  const guard = new MemoryGuard({
    conserve: (low) => readings.push(low),
    runningTurns: () => new Map([[3, "short"], [5, "build"]]),
    interruptForMemory: (turn, groups) => !!interrupted.push([turn, groups]),
  }, async () => room, async () => tasks);
  const check = (availableMiB: number, totalMiB = 8192) => {
    room = { totalMiB, availableMiB };
    return guard.check();
  };
  return { check, guard, tasks, interrupted, readings };
}

test("idle processes go first and a brief spike leaves even a heavy task running", async () => {
  const { check, interrupted, readings } = machine();
  for (const available of [1500, 960, 1100, 260, 1800]) await check(available);
  assert.deepEqual(readings, [false, true, true, true, false]);
  assert.deepEqual(interrupted, []);
});

test("8 and 16 GiB machines reserve the same last 512 MiB and cut the largest turn once", async () => {
  for (const total of [8192, 16384]) {
    const { check, interrupted } = machine();
    for (const available of [960, 600, 512, 511]) await check(available, total);
    assert.deepEqual(interrupted, []);
    for (const available of [480, 380, 370]) await check(available, total);
    assert.deepEqual(interrupted, [["build", [7]]]);
  }
});

test("a smaller computer has a smaller reserve, and a large unrelated service cannot sacrifice a small chat", async () => {
  const { check, tasks, interrupted } = machine();
  await check(410, 4096);
  await check(380, 4096);
  assert.deepEqual(interrupted, []);
  tasks.clear();
  tasks.set(3, { mib: 140, groups: [] });
  await check(200, 4096);
  await check(180, 4096);
  assert.deepEqual(interrupted, []);
});

test("room is checked again after measuring the work and shutdown cancels a pending decision", async () => {
  for (const stop of [false, true]) {
    let availableMiB = 360;
    const guard = new MemoryGuard({
      conserve() {},
      runningTurns: () => new Map([[3, "test"]]),
      interruptForMemory: () => assert.fail("stale reading"),
    }, async () => ({ totalMiB: 8192, availableMiB }), async () => {
      if (stop) guard.close();
      else availableMiB = 2600;
      return new Map([[3, { mib: 1024, groups: [] }]]);
    });
    await guard.check();
    await guard.check();
  }
});
