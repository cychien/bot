// The keep-awake lease: held while the box has work, renewed before it ends, released once idle.
import assert from "node:assert/strict";
import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import { AwakeLease, leaseAction } from "../src/awake.ts";

const MIN = 60_000;

describe("leaseAction", () => {
  test("holds while busy, renews 5 minutes before the end, releases one that may still run once idle", () => {
    assert.equal(leaseAction(true, "none", 0), "hold");
    assert.equal(leaseAction(true, "unknown", 0), "hold");
    assert.equal(leaseAction(true, 15 * MIN, 0), "none");
    assert.equal(leaseAction(true, 15 * MIN, 10 * MIN - 1), "none");
    assert.equal(leaseAction(true, 15 * MIN, 10 * MIN), "hold");
    assert.equal(leaseAction(true, 15 * MIN, 20 * MIN), "hold");
    assert.equal(leaseAction(false, 15 * MIN, 1), "release");
    assert.equal(leaseAction(false, "unknown", 0), "release");
    assert.equal(leaseAction(false, 15 * MIN, 15 * MIN), "none");
    assert.equal(leaseAction(false, "none", 0), "none");
  });

  test("until the Desk says who holds the lease, holds while busy and never releases; once the pool does, does nothing", () => {
    assert.equal(leaseAction(true, "unknown", 0, "undecided"), "hold");
    assert.equal(leaseAction(false, "unknown", 0, "undecided"), "none");
    assert.equal(leaseAction(false, 15 * MIN, 1, "undecided"), "none");
    assert.equal(leaseAction(true, "unknown", 0, "pool"), "none");
    assert.equal(leaseAction(false, 15 * MIN, 1, "pool"), "none");
  });
});

class FakeChild extends EventEmitter {
  stderr = new EventEmitter();
  kill(signal: string) {
    this.emit("exit", null, signal);
    return true;
  }
}

function harness(spriteEnv: string | null = "/.sprite/bin/sprite-env") {
  let clock = 0;
  const calls: { file: string; args: string[]; child: FakeChild }[] = [];
  const spawner = ((file: string, args: string[]) => {
    const child = new FakeChild();
    calls.push({ file, args, child });
    return child;
  }) as unknown as typeof spawn;
  const lease = new AwakeLease(spriteEnv, spawner, () => clock);
  return {
    lease,
    calls,
    at: (ms: number) => (clock = ms),
    args: () => calls.map((c) => c.args.join(" ")),
    finish: (code: number) => calls.at(-1)!.child.emit("exit", code),
  };
}

describe("AwakeLease", () => {
  test("a busy box holds 15 minutes, one call at a time, renews at 10, and releases once idle", () => {
    const h = harness();
    h.lease.decide(false);
    h.lease.update(true);
    h.lease.update(true);
    assert.deepEqual(h.calls.map((c) => c.file), ["/.sprite/bin/sprite-env"]);
    h.finish(0);
    h.at(10 * MIN - 1);
    h.lease.update(true);
    h.at(10 * MIN);
    h.lease.update(true);
    h.finish(0);
    h.at(12 * MIN);
    h.lease.update(false);
    h.finish(0);
    h.lease.update(false);
    assert.deepEqual(h.args(), ["keep-awake --for 15m", "keep-awake --for 15m", "keep-awake --release"]);
  });

  test("a box that starts idle releases whatever lease an earlier box left, once its Desk says the box holds it", () => {
    const h = harness();
    h.lease.update(false);
    assert.deepEqual(h.args(), []);
    h.lease.decide(false);
    h.lease.update(false);
    h.finish(0);
    h.lease.update(false);
    h.at(20 * MIN);
    h.lease.update(false);
    assert.deepEqual(h.args(), ["keep-awake --release"]);
  });

  test("a call that hangs is killed after 30 s and tried again 30 s later", () => {
    const h = harness();
    h.lease.update(true);
    h.at(29_999);
    h.lease.update(true);
    assert.equal(h.calls.length, 1);
    h.at(30_000);
    h.lease.update(true);
    h.at(59_999);
    h.lease.update(true);
    h.at(60_000);
    h.lease.update(true);
    assert.deepEqual(h.args(), ["keep-awake --for 15m", "keep-awake --for 15m"]);
  });

  test("a hold that hangs is killed, may still have taken, and is released once idle", () => {
    const h = harness();
    h.lease.decide(false);
    h.lease.update(false);
    h.finish(0);
    h.lease.update(true);
    h.at(30_000);
    h.lease.update(false);
    h.at(60_000);
    h.lease.update(false);
    h.finish(0);
    h.lease.update(false);
    assert.deepEqual(h.args(), ["keep-awake --release", "keep-awake --for 15m", "keep-awake --release"]);
  });

  test("a failed call is tried again after 30 s", () => {
    const h = harness();
    h.lease.update(true);
    h.finish(1);
    h.at(29_999);
    h.lease.update(true);
    h.at(30_000);
    h.lease.update(true);
    h.calls[1]!.child.emit("error", new Error("ENOENT"));
    h.at(60_000);
    h.lease.update(true);
    assert.deepEqual(h.args(), ["keep-awake --for 15m", "keep-awake --for 15m", "keep-awake --for 15m"]);
  });

  test("off a Sprite there is no lease to hold", () => {
    const h = harness(null);
    h.lease.update(true);
    assert.deepEqual(h.args(), []);
  });
});

describe("the lease handed to the pool", () => {
  test("a box whose Desk says the pool holds the lease never calls sprite-env again, and its own last lease runs out", () => {
    const h = harness();
    h.lease.decide(false);
    h.lease.update(true);
    h.finish(0);
    h.lease.decide(true);
    h.at(12 * MIN);
    h.lease.update(true);
    h.lease.update(false);
    h.at(30 * MIN);
    h.lease.update(false);
    assert.deepEqual(h.args(), ["keep-awake --for 15m"]);
  });

  test("a Desk that stops naming the pool hands the lease back to the box", () => {
    const h = harness();
    h.lease.decide(true);
    h.lease.update(true);
    h.lease.decide(false);
    h.lease.update(true);
    assert.deepEqual(h.args(), ["keep-awake --for 15m"]);
  });
});
