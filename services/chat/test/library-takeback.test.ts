// The library's instructions and skills Bucky once gave the founder's shared settings go back, so every account starts
// with empty shared settings; what the owner wrote or changed stays.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Desk, desk } from "../src/desk";
import { Versions } from "../src/versions";
import { Box, call, fakeWorld, reset, tick } from "./harness";

beforeEach(async () => {
  await reset();
  fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const LIBRARY = "## General Guidelines\n\n- Never use the em dash.\n";
const skill = (name: string, description: string) => ({ description, files: [{ path: "SKILL.md", text: `---\nname: ${name}\ndescription: ${description}\n---\n` }] });

async function share(change: unknown) {
  const base = ((await (await call("/v1/client/bots/*/info", { session: "cs_phone" })).json()) as { rev: number }).rev;
  const res = await call("/v1/client/bots/*/info", { session: "cs_phone", method: "POST", body: JSON.stringify({ request: crypto.randomUUID(), base, change }) });
  expect(res.status).toBe(200);
}

/** What the founder's Desk got from the old import: the library after any instructions they wrote, teach and rewrite. */
const giveLibrary = () =>
  runInDurableObject(desk(env), (_, state) => {
    const versions = new Versions(state.storage);
    const written = versions.settings("*")!.items.flatMap((i) => (i.kind === "instructions" ? [i.body.text.trimEnd()] : []))[0];
    versions.give("*", { kind: "instructions", key: "", body: { text: written ? `${written}\n\n${LIBRARY}` : LIBRARY } }, Date.now());
    versions.give("*", { kind: "skill", key: "teach", body: skill("teach", "Explain plainly.") }, Date.now());
    versions.give("*", { kind: "skill", key: "rewrite", body: skill("rewrite", "Rewrite a draft.") }, Date.now());
    state.storage.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('library_given', '1')");
  });

const restart = () => runInDurableObject(desk(env), (_, state) => void new Desk(state, env));

const shared = async () => {
  const info = (await (await call("/v1/client/bots/*/info", { session: "cs_phone" })).json()) as { rev: number; items: { kind: string; key: string; body: unknown }[] };
  return { rev: info.rev, items: info.items.map((i) => [i.kind, i.key, i.body]) };
};

describe("the library given to the founder", () => {
  it("goes back, leaving the shared settings as empty as a new account's, and a bot pulls a bundle without it", async () => {
    await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    await giveLibrary();
    const before = await shared();
    expect(before.items.length).toBe(3);

    await restart();
    const after = await shared();
    expect(after.items).toEqual([]);
    expect(after.rev).toBeGreaterThan(before.rev);
    const bundle = (await (await call("/v1/box/config", { headers: { authorization: "Bearer bot-brew" }, origin: null })).json()) as { instructions: string; skills: unknown[] };
    expect(bundle.instructions).not.toContain("General Guidelines");
    expect(bundle.skills).toEqual([]);

    await restart();
    expect((await shared()).rev).toBe(after.rev);
  });

  it("keeps what the owner wrote: their instructions around the library, and a given skill they changed", async () => {
    await share({ op: "put", item: { kind: "instructions", key: "", body: { text: "Be brief.\n" } } });
    await giveLibrary();
    await share({ op: "put", item: { kind: "instructions", key: "", body: { text: `Be brief.\n\n${LIBRARY}\nReply in Chinese.\n` } } });
    await share({ op: "put", item: { kind: "skill", key: "rewrite", body: skill("rewrite", "Mine now.") } });

    await restart();
    expect((await shared()).items).toEqual([
      ["instructions", "", { text: "Be brief.\n\nReply in Chinese.\n" }],
      ["skill", "rewrite", skill("rewrite", "Mine now.")],
    ]);
  });

  it("is nothing to take back on a Desk that never had it", async () => {
    const before = await shared();
    await restart();
    expect(await shared()).toEqual(before);
  });
});
