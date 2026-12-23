import assert from "node:assert/strict";
import { test } from "node:test";
import { type Answer, Lookups } from "../src/lookups.ts";

const said = (text: string, status = 200): Answer => ({ status, headers: {}, body: Buffer.from(text) });
const read = async (answer: Promise<Answer>) => (await answer).body.toString();

function held() {
  let resolve!: (answer: Answer) => void;
  const answer = new Promise<Answer>((done) => (resolve = done));
  return { ask: () => answer, resolve };
}

test("the first asker waits, and each after it has the last answer at once while the next is asked for", async () => {
  const lookups = new Lookups();
  assert.equal(await read(lookups.get("models", {}, async () => said("one"))), "one");
  const next = held();
  assert.equal(await read(lookups.get("models", {}, next.ask)), "one");
  assert.equal(await read(lookups.get("models", {}, () => assert.fail("asked twice"))), "one");
  next.resolve(said("two"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await read(lookups.get("models", {}, async () => said("three"))), "two");
});

test("an asker that asks again before the next answer came waits for it", async () => {
  const lookups = new Lookups();
  const harness = {};
  await lookups.get("suggested", harness, async () => said("stale"));
  const next = held();
  assert.equal(await read(lookups.get("suggested", harness, next.ask)), "stale");
  const again = read(lookups.get("suggested", harness, () => assert.fail("asked twice")));
  next.resolve(said("fresh"));
  assert.equal(await again, "fresh");
});

test("a failure is never kept, and an answer is no longer given after a week", async () => {
  let now = 0;
  const lookups = new Lookups(() => now);
  await assert.rejects(lookups.get("models", {}, async () => { throw new Error("offline"); }));
  assert.equal((await lookups.get("models", {}, async () => said("signed out", 401))).status, 401);
  assert.equal(await read(lookups.get("models", {}, async () => said("one"))), "one");
  for (const failed of [async () => said("down", 500), async () => { throw new Error("offline"); }]) {
    assert.equal(await read(lookups.get("models", {}, failed)), "one");
    await new Promise((resolve) => setImmediate(resolve));
  }
  now = 8 * 24 * 3600_000;
  assert.equal(await read(lookups.get("models", {}, async () => said("two"))), "two");
});

test("only the answers asked for last are remembered", async () => {
  const lookups = new Lookups();
  const ask = (key: string, text: string) => read(lookups.get(key, {}, async () => said(text)));
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  await ask("in use", "old");
  for (let i = 0; i < 100; i++) {
    await ask("version " + i, "old");
    await ask("in use", "old");
    await settled();
  }
  assert.equal(await ask("in use", "new"), "old");
  assert.equal(await ask("version 99", "new"), "old");
  assert.equal(await ask("version 0", "new"), "new");
});
