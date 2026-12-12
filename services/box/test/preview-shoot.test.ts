import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { FRAME_MAX, Jail, LINE_MAX } from "../src/preview/jail.ts";
import { brokenRequest, originOf, samePage, signedIn } from "../src/preview/shoot.ts";
import type { DownOk, ShootOk, UpOk } from "../src/preview/wire.ts";

const SITE = "https://site-pr-7--project-site--default--bot-979.sprites.app";

describe("the jailed browser's rules", () => {
  test("a page is the same page when its origin, decoded path, and query match, whatever the fragment", () => {
    assert.equal(samePage(`${SITE}/pricing?plan=pro`, SITE, "/pricing?plan=pro#faq"), true);
    assert.equal(samePage(`${SITE}/caf%C3%A9`, SITE, "/café"), true);
    assert.equal(samePage(`${SITE}/pricing`, SITE, "/pricing?plan=pro"), false);
    assert.equal(samePage("https://evil.example/pricing", SITE, "/pricing"), false);
  });

  test("the sign-in route signed the reviewer in only when its redirect's next stop is the page asked for", () => {
    assert.equal(signedIn([`${SITE}/dev/sign-in?next=/account`, `${SITE}/account`], SITE, "/account"), true);
    assert.equal(signedIn([`${SITE}/dev/sign-in?next=/account`, `${SITE}/login`], SITE, "/account"), false);
    assert.equal(signedIn([`${SITE}/account`], SITE, "/account"), false);
  });

  test("only a same-origin fetch, xhr, or document the page did not cancel is the server failing", () => {
    assert.equal(brokenRequest(SITE, `${SITE}/api/x`, "fetch", "net::ERR_CONNECTION_RESET"), true);
    assert.equal(brokenRequest(SITE, `${SITE}/api/x`, "fetch", "net::ERR_ABORTED"), false);
    assert.equal(brokenRequest(SITE, `${SITE}/logo.png`, "image", "net::ERR_FAILED"), false);
    assert.equal(brokenRequest(SITE, "https://cdn.example/x.js", "fetch", "net::ERR_FAILED"), false);
    assert.equal(originOf("not a url"), null);
  });
});

describe("the jail's frames", () => {
  test("a shoot's stdout lines arrive whole past LINE_MAX, a frame over FRAME_MAX is dropped, and stderr stays the log", async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdout, stderr, stdin: null, kill: () => true });
    const spawner = (() => child) as unknown as typeof import("node:child_process").spawn;
    const jail = new Jail("/x/jail.sh", mkdtempSync(join(tmpdir(), "tasks-")), spawner);
    const frames: string[] = [];
    const ran = jail.run({ v: 1, kind: "shoot", revision: "a".repeat(40), allowed: [SITE], visits: [] }, undefined, (line) => frames.push(line));
    const big = "x".repeat(LINE_MAX * 3);
    stdout.write(`${big}\n`);
    stdout.write(`${"y".repeat(FRAME_MAX + 1)}\nsmall\n`);
    stderr.write("chromium: warning\n");
    stdout.end();
    stderr.end();
    await new Promise((resolve) => setImmediate(resolve));
    child.emit("close", 0);
    assert.deepEqual(await ran, { code: 0, lines: ["chromium: warning"] });
    assert.deepEqual(frames.map((f) => f.length), [LINE_MAX * 3, 5]);
  });
});

describe("the wire fixture land's suite also parses", () => {
  test("holds the runtime's own answer shapes for up, shoot, and sweep", async () => {
    const fixture = JSON.parse(readFileSync(new URL("./wire-fixture.json", import.meta.url), "utf8")) as { up: UpOk; shoot: ShootOk; sweep: DownOk };
    const keys = (o: object) => Object.keys(o).sort();
    assert.deepEqual(keys(fixture.up), ["head", "ready_ms", "targets", "url"]);
    assert.deepEqual(keys(fixture.up.targets[0]!), ["name", "public", "service", "url", "waiting"]);
    assert.deepEqual(keys(fixture.shoot), ["failures", "head", "landing_url", "named", "smoke"]);
    assert.deepEqual(keys(fixture.shoot.smoke[0]!), ["file", "name", "path"]);
    assert.deepEqual(keys(fixture.sweep.down[0]!), ["pr", "service"]);
  });
});
