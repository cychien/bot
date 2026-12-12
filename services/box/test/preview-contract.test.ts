import assert from "node:assert/strict";
import { mkdtempSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { ContractError, parseApp, readApp, readTestValues, resolveEnvironment } from "../src/preview/app.ts";
import { hostOf, NameError, parseService, serviceNames, serviceUrl, treeDir } from "../src/preview/names.ts";

const HOST = { sprite: "project-site", org: "bot-979" };

describe("preview names", () => {
  test("the first target is the pull request's service, the others carry their name", () => {
    assert.deepEqual(serviceNames("My_Site.web", 12, ["app", "api"], HOST), ["my-site-web-pr-12", "my-site-web-pr-12-api"]);
    assert.equal(serviceUrl(serviceNames("site", 3, ["app"], HOST)[0]!, HOST).href, "https://site-pr-3--project-site--default--bot-979.sprites.app/");
  });

  test("the repository key is cut from the right until the longest host label fits 63", () => {
    const [first, api] = serviceNames("a-very-long-repository-name", 4821, ["app", "dashboard"], HOST);
    assert.equal(`${api}--project-site--default--bot-979`.length, 63);
    assert.equal(first, "a-very-long-r-pr-4821");
    assert.equal(api, "a-very-long-r-pr-4821-dashboard");
  });

  test("a key cut to a trailing dash loses the dash, and a key that cannot fit is refused", () => {
    const names = serviceNames("abcdefghijklm-nop", 4821, ["app", "dashboard"], HOST);
    assert.ok(!names[0]!.includes("--"));
    assert.throws(() => serviceNames("site", 1, ["app"], { sprite: "p".repeat(40), org: "bot-979" }), NameError);
  });

  test("a service name reads back, and nothing with a double dash or a bad target does", () => {
    assert.deepEqual(parseService("site-pr-12-api"), { service: "site-pr-12-api", key: "site", pr: 12, target: "api" });
    assert.deepEqual(parseService("x-pr-2-pr-5"), { service: "x-pr-2-pr-5", key: "x-pr-2", pr: 5, target: null });
    for (const name of ["site--pr-1", "site-pr-0", "site-pr-1-", "http", "site-pr-1-a--b"]) assert.equal(parseService(name), null, name);
  });

  test("the Sprite's host comes from its box URL, and a tree folder only from a commit id", () => {
    assert.deepEqual(hostOf(new URL("https://http--project-site--default--bot-979.sprites.app")), HOST);
    assert.throws(() => hostOf(new URL("https://example.com")), NameError);
    assert.throws(() => treeDir("site-pr-1" as never, "../../etc"), NameError);
  });
});

const CONTRACT = {
  version: 2,
  targets: [
    {
      name: "app",
      install: "npm ci",
      boot: { prepare: "npm run migrate", seed: null, serve: "npm run dev -- --port $PORT" },
      health_path: "/health",
      sign_in_path: "/preview/sign-in",
      environment: { SITE_NAME: { value: "Preview" }, STRIPE_KEY: { test_key: "STRIPE_TEST_KEY" }, MAILER: { off: true } },
      scenarios: [{ name: "pricing", path: "/pricing" }],
      landing_scenario: "pricing",
    },
  ],
};

function contract(edit: (c: typeof CONTRACT & Record<string, unknown>) => void): string {
  const copy = structuredClone(CONTRACT) as typeof CONTRACT & Record<string, unknown>;
  edit(copy);
  return JSON.stringify(copy);
}

describe(".preview/app.json version 2", () => {
  test("reads the spec's shape with its defaults", () => {
    const app = parseApp(JSON.stringify(CONTRACT));
    assert.deepEqual(app.targets[0], {
      name: "app",
      dir: ".",
      install: "npm ci",
      boot: { prepare: "npm run migrate", seed: null, serve: "npm run dev -- --port $PORT" },
      healthPath: "/health",
      signInPath: "/preview/sign-in",
      environment: [["SITE_NAME", { kind: "value", value: "Preview" }], ["STRIPE_KEY", { kind: "test-key", key: "STRIPE_TEST_KEY" }], ["MAILER", { kind: "off" }]],
      scenarios: [{ name: "pricing", path: "/pricing" }],
      landingScenario: "pricing",
    });
    const minimal = parseApp('{"version":2,"targets":[{"name":"web","boot":{"serve":"npm start"}}]}');
    assert.deepEqual([minimal.targets[0].dir, minimal.targets[0].healthPath, minimal.targets[0].install], [".", "/", null]);
  });

  test("refuses what the runtime would have to guess", () => {
    const refused: [string, RegExp][] = [
      [contract((c) => (c.version = 1)), /version 1; this runtime reads version 2/],
      [contract((c) => (c.extra = true)), /a key this runtime does not read: extra/],
      [contract((c) => delete (c.targets[0]!.boot as Record<string, unknown>).serve), /boot\.serve must be a non-empty string/],
      [contract((c) => (c.targets[0]!.boot.prepare = "a\nb")), /one line/],
      [contract((c) => ((c.targets[0] as Record<string, unknown>).dir = "../x")), /relative path inside the repository/],
      [contract((c) => (c.targets[0]!.health_path = "//evil.com")), /starting with one \//],
      [contract((c) => (c.targets[0]!.health_path = "/a/../b")), /starting with one \//],
      [contract((c) => ((c.targets[0]!.environment as Record<string, unknown>).PATH = { value: "/tmp" })), /not PATH, HOME, PORT, or PREVIEW/],
      [contract((c) => ((c.targets[0]!.environment as Record<string, unknown>).A = { value: "x", off: true })), /exactly one of/],
      [contract((c) => (c.targets[0]!.landing_scenario = "home")), /landing_scenario names home/],
      [contract((c) => c.targets.push(structuredClone(c.targets[0]!))), /name app twice/],
      [contract((c) => (c.targets[0]!.name = "a--b")), /single dashes/],
      ["not json", /is not JSON/],
    ];
    for (const [text, message] of refused) assert.throws(() => parseApp(text), (e: Error) => e instanceof ContractError && message.test(e.message), text);
  });

  test("environment joins literals and test keys, and names the test keys this Sprite lacks", () => {
    const target = parseApp(JSON.stringify(CONTRACT)).targets[0];
    assert.deepEqual(resolveEnvironment(target, new Map([["STRIPE_TEST_KEY", "sk_test_1"]])), { env: { SITE_NAME: "Preview", STRIPE_KEY: "sk_test_1" }, waiting: [] });
    assert.deepEqual(resolveEnvironment(target, new Map()), { env: { SITE_NAME: "Preview" }, waiting: ["STRIPE_TEST_KEY"] });
  });

  test("test values are read from their file, empty when it is missing, and a live key is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "values-"));
    assert.equal(readTestValues(join(dir, "missing.json")).size, 0);
    writeFileSync(join(dir, "ok.json"), '{"STRIPE_TEST_KEY":"sk_test_1"}');
    assert.equal(readTestValues(join(dir, "ok.json")).get("STRIPE_TEST_KEY"), "sk_test_1");
    writeFileSync(join(dir, "live.json"), '{"STRIPE_TEST_KEY":"sk_live_1"}');
    assert.throws(() => readTestValues(join(dir, "live.json")), /holds a live key/);
  });

  test("a tree's contract must be a regular file", () => {
    const dir = mkdtempSync(join(tmpdir(), "tree-"));
    mkdirSync(join(dir, ".preview"));
    symlinkSync("/etc/passwd", join(dir, ".preview", "app.json"));
    assert.throws(() => readApp({ kind: "tree", dir, head: "0".repeat(40) }), /must be a regular file/);
  });
});
