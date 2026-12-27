// What runs on the machine, read from Linux as it writes it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { anonymousMemory, attachedGroups, endChildGroups, endProgramsIn, type Program, programFiles, programOf, programsIn, restartable } from "../src/processes.ts";

test("Stop closes only attached child groups, and a memory cut can end detached workers of the same harness", { skip: !existsSync("/proc/self/status"), timeout: 10_000 }, async t => {
  const harness = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    for (const stdio of ["inherit", "ignore"]) {
      const worker = spawn("sleep", ["12"], { detached: true, stdio });
      worker.on("exit", (_, signal) => console.log("ended " + worker.pid + " " + signal));
      console.log(stdio + " " + worker.pid);
    }
  `], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const other = spawn("sleep", ["12"], { detached: true });
  t.after(() => {
    harness.kill();
    other.kill();
  });
  let log = "";
  harness.stdout.on("data", chunk => { log += chunk; });
  while (!log.includes("ignore ")) await once(harness.stdout, "data");
  const attached = Number(/inherit (\d+)/.exec(log)?.[1]);
  const detached = Number(/ignore (\d+)/.exec(log)?.[1]);
  const root = harness.pid!;
  const tree = (await anonymousMemory([root])).get(root)!;
  assert.deepEqual(new Set(tree.groups), new Set([attached, detached]));
  assert.deepEqual(attachedGroups(root), [attached]);
  endChildGroups(root, [other.pid!, ...attachedGroups(root)]);
  while (!log.includes("ended ")) await once(harness.stdout, "data");
  assert.ok(log.includes(`ended ${attached} SIGTERM`));
  assert.equal(process.kill(detached, 0), true);
  const exit = once(harness, "close");
  endChildGroups(root, [other.pid!, ...tree.groups], "SIGKILL");
  await exit;
  assert.ok(log.includes(`ended ${detached} SIGKILL`));
  assert.equal(process.kill(other.pid!, 0), true);
});

describe("a restart of the machine", () => {
  const system: Program[] = [{ pid: 1, parent: 0, user: 0, startedAt: 54 }, { pid: 29, parent: 1, user: 997, startedAt: 124 }];
  const launcher: Program = { pid: 39, parent: 0, user: 1001, startedAt: 131 };
  const box: Program = { pid: 50, parent: 39, user: 1001, startedAt: 9000 };
  const harness: Program = { pid: 61, parent: 50, user: 1001, startedAt: 9100 };
  const own = [...system, launcher, box, harness];
  const may = (all: Program[], harnesses = [harness.pid]) => restartable(all, box.pid, harnesses);

  test("ends nothing for good where only the box, what started it, its harnesses and the system run", () => {
    assert.equal(may(own), true);
    assert.equal(may([...system, { ...box, parent: 1 }, harness]), true);
  });

  test("would end what the bot left running, whoever runs it now", () => {
    assert.equal(may([...own, { pid: 70, parent: 1, user: 1001, startedAt: 9500 }]), false, "a server it started");
    assert.equal(may([...own, { pid: 70, parent: 61, user: 1001, startedAt: 9500 }]), false, "one its harness still holds");
    assert.equal(may([...own, { pid: 70, parent: 1, user: 105, startedAt: 9500 }]), false, "a database it installed");
    assert.equal(may([...own, { pid: 20, parent: 0, user: 1001, startedAt: 90 }]), false, "one of the same user, however old");
    assert.equal(may(own, []), false);
  });

  test("is refused where the box cannot see itself", () => {
    assert.equal(may([]), false);
  });
});

test("a program is told from the kernel's threads and from one that has ended, whatever its name holds", () => {
  const status = (state: string, flags: number) => `70 (node (a) S 3) ${state} 39 70 70 0 -1 ${flags} 100 0 0 0 10 5 0 0 20 0 7 0 9500 1000000 300`;
  assert.deepEqual(programOf(status("S", 4194560), 1001), { pid: 70, parent: 39, user: 1001, startedAt: 9500 });
  assert.equal(programOf(status("Z", 4194560), 1001), null);
  assert.equal(programOf(status("I", 0x200000 | 64), 0), null);
});

test("the files of the programs that run are told once each", { skip: !existsSync("/proc/self/exe") }, async () => {
  assert.equal((await programFiles()).filter((file) => file === process.execPath).length, 1);
});

test("a program belongs to a folder it runs in, unless it runs another elsewhere in the workspace", () => {
  const place = (pid: number, parent: number, cwd: string) => ({ pid, parent, cwd });
  const shell = [place(10, 1, "/w/fix"), place(11, 10, "/w/fix/apps/web")];
  const tmux = [place(20, 1, "/w/fix"), place(21, 20, "/w/fix"), place(22, 20, "/w"), place(23, 22, "/w/fix-2")];
  const chrome = [place(30, 1, "/w/fix"), place(31, 30, "/proc/7/fdinfo (deleted)"), place(32, 30, "/tmp/profile"), place(33, 30, "")];
  assert.deepEqual(programsIn("/w/fix", "/w", [...shell, ...tmux, ...chrome, place(40, 1, "/w/fix-2")]), [10, 11, 21, 30]);
});

test("the programs of a folder end, one that ignores the request too, and those of a folder named alike or that also serve it go on", { skip: !existsSync("/proc/self/cwd") }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "programs-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = async (folder: string, script: string) => {
    mkdirSync(join(root, folder), { recursive: true });
    const child = spawn("bash", ["-c", `${script} echo up; while :; do sleep 0.05; done`], { cwd: join(root, folder), stdio: ["ignore", "pipe", "ignore"] });
    t.after(() => child.kill("SIGKILL"));
    await once(child.stdout, "data");
    return child;
  };
  const [server, deaf, other] = await Promise.all([run("fix/apps/web", ""), run("fix", "trap '' TERM;"), run("fix-2", "")]);
  const shared = await run("fix", "(cd ../fix-2 && exec sleep 5) & sleep 0.1;");
  await endProgramsIn(join(root, "fix"), root);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual([server, deaf, other, shared].map((child) => child.signalCode), ["SIGTERM", "SIGKILL", null, null]);
});
