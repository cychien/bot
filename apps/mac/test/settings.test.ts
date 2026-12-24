import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { Settings } from "../src/settings.ts";
import { BrowserSignIn } from "../src/signin.ts";
import { createHash } from "node:crypto";

let folder: string;
beforeEach(() => (folder = mkdtempSync(join(tmpdir(), "bucky-"))));
afterEach(() => rmSync(folder, { recursive: true }));
const path = () => join(folder, "Bucky", "settings.json");

test("a computer keeps its id and the owner's answer, and lends nothing until then", () => {
  const first = new Settings(path());
  assert.match(first.value.id, /^[a-f0-9-]{36}$/);
  assert.deepEqual([first.value.lends, first.value.asked], [[], false]);
  first.lend("network", true);
  first.lend("network", true);
  const next = new Settings(path());
  assert.equal(next.value.id, first.value.id);
  assert.deepEqual([next.value.lends, next.value.asked], [["network"], true]);
  next.lend("network", false);
  assert.deepEqual([new Settings(path()).value.lends, next.value.asked], [[], true]);
});

test("another account's word is not this one's", () => {
  const settings = new Settings(path());
  assert.equal(settings.belongTo("a1"), true);
  settings.lend("network", true);
  settings.used("reddit.com", 9);
  assert.equal(settings.belongTo("a1"), false);
  assert.deepEqual(settings.value.lends, ["network"]);
  assert.equal(settings.belongTo("a2"), true);
  assert.deepEqual([settings.value.lends, settings.value.asked, settings.usedToday().bytes], [[], false, 0]);
});

test("what was lent is counted by site, for the day", () => {
  const settings = new Settings(path());
  settings.used("www.reddit.com", 100);
  settings.used("medium.com", 500);
  settings.used("styles.reddit.com", 50);
  settings.write();
  const today = { bytes: 650, sites: [{ site: "medium.com", bytes: 500 }, { site: "reddit.com", bytes: 150 }] };
  assert.deepEqual(new Settings(path()).usedToday(), today);

  const kept = JSON.parse(readFileSync(path(), "utf8"));
  writeFileSync(path(), JSON.stringify({ ...kept, used: { ...kept.used, day: "2020-01-01" } }));
  const later = new Settings(path());
  assert.deepEqual(later.usedToday(), { bytes: 0, sites: [] });
  later.used("example.com", 7);
  later.write();
  assert.deepEqual(new Settings(path()).usedToday(), { bytes: 7, sites: [{ site: "example.com", bytes: 7 }] });
});

test("settings that cannot be read are new ones", () => {
  new Settings(path());
  writeFileSync(path(), "{");
  assert.deepEqual(new Settings(path()).value.lends, []);
});

test("the browser hands its sign-in to the app that asked, and once", async () => {
  const opened: URL[] = [];
  const signIn = new BrowserSignIn("https://app.example.com", (url) => opened.push(new URL(url)));
  assert.equal(signIn.came("bucky://signed-in?code=early"), false);
  void signIn.begin();
  const signedIn = signIn.begin();
  assert.equal(signIn.came("bucky://elsewhere?code=1"), false);
  assert.equal(signIn.came("bucky://signed-in"), false);
  assert.equal(signIn.came("bucky://signed-in?code=owner.ch_1"), true);
  const { code, verifier } = await signedIn;
  assert.equal(code, "owner.ch_1");
  const last = opened.at(-1)!;
  assert.deepEqual([last.pathname, last.searchParams.get("challenge")], ["/open-app", createHash("sha256").update(verifier).digest("hex")]);
  assert.equal(signIn.came("bucky://signed-in?code=owner.ch_2"), false);
});
