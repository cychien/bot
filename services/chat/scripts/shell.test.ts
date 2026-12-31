// The service worker of the web client, with a stand-in for the browser around it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import { runInNewContext } from "node:vm";

const ORIGIN = "https://app.example.com";
const SCRIPT = `${ORIGIN}/assets/v2/index-a.js`;
const script = () => new Response("run()", { headers: { "content-type": "text/javascript" } });
const page = () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } });

type Kept = Map<string, Response>;
type Listener = (event: Record<string, unknown>) => void;

let shells: Map<string, Kept>;
let served: () => Response;
let listeners: Map<string, Listener>;

const cacheOf = (kept: Kept) => ({
  match: async (request: Request) => kept.get(request.url)?.clone(),
  put: async (request: Request, response: Response) => void kept.set(request.url, response),
  keys: async () => [...kept.keys()].map((url) => new Request(url)),
});
const shell = (name: string) => shells.get(name) ?? shells.set(name, new Map()).get(name)!;

beforeEach(() => {
  shells = new Map();
  served = script;
  listeners = new Map();
  runInNewContext(readFileSync(new URL("../web/public/sw.js", import.meta.url), "utf8"), {
    URL, Response, Promise,
    location: { origin: ORIGIN },
    fetch: async () => served(),
    caches: {
      open: async (name: string) => cacheOf(shell(name)),
      keys: async () => [...shells.keys()],
      delete: async (name: string) => shells.delete(name),
      match: async (request: Request) => [...shells.values()].map((kept) => kept.get(request.url)).find(Boolean)?.clone(),
    },
    self: { addEventListener: (name: string, heard: Listener) => listeners.set(name, heard), clients: { claim: async () => undefined } },
  });
});

async function get(url: string): Promise<Response> {
  let answer: Promise<Response> | undefined;
  listeners.get("fetch")!({ request: new Request(url), respondWith: (response: Promise<Response>) => (answer = response) });
  return answer!;
}

async function activate(): Promise<void> {
  let done: Promise<void> | undefined;
  listeners.get("activate")!({ waitUntil: (work: Promise<void>) => (done = work) });
  await done;
}

test("a script is kept, and then read without the network", async () => {
  assert.equal(await (await get(SCRIPT)).text(), "run()");
  served = () => assert.fail("asked the network");
  assert.equal(await (await get(SCRIPT)).text(), "run()");
});

test("a script that is not there fails, and nothing is kept in its place", async () => {
  served = () => new Response("{}", { status: 404 });
  assert.equal((await get(SCRIPT)).status, 404);
  served = script;
  assert.equal(await (await get(SCRIPT)).text(), "run()");
});

test("the files of an older shell are dropped", async () => {
  shell("shell-v2").set(SCRIPT, page());
  await activate();
  assert.deepEqual([...shells.keys()], []);
});

test("a page that came in place of a script is not kept", async () => {
  served = page;
  await get(SCRIPT);
  served = script;
  assert.equal(await (await get(SCRIPT)).text(), "run()");
});

test("a page kept in place of a script is asked for again", async () => {
  shell("shell-v3").set(SCRIPT, page());
  assert.equal(await (await get(SCRIPT)).text(), "run()");
  served = () => assert.fail("asked the network");
  assert.equal(await (await get(SCRIPT)).text(), "run()");
});
