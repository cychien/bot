// The library's account-level instructions and skills, given once to the founder's shared settings when skit stopped
// placing them on bots, so every founder bot keeps them through its bundle.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountId } from "../../gateway/src/identity";
import { parseChange } from "../src/config";
import { Desk, desk, deskOf } from "../src/desk";
import { LIBRARY_IMPORT } from "../src/libraryImport";
import { Box, call, fakeWorld, reset, tick } from "./harness";

beforeEach(async () => {
  await reset();
  fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function share(change: unknown) {
  const base = ((await (await call("/v1/client/bots/*/info", { session: "cs_phone" })).json()) as { rev: number }).rev;
  const res = await call("/v1/client/bots/*/info", { session: "cs_phone", method: "POST", body: JSON.stringify({ request: crypto.randomUUID(), base, change }) });
  expect(res.status).toBe(200);
}

const given = (stub = desk(env)) =>
  runInDurableObject(stub, (_, state) =>
    state.storage.sql.exec<{ kind: string; key: string; body: string }>("SELECT kind, key, body FROM config_versions WHERE scope = '*' AND author = 'bucky' ORDER BY id").toArray(),
  );

const restart = (stub = desk(env)) =>
  runInDurableObject(stub, (_, state) => {
    state.storage.sql.exec("DELETE FROM settings WHERE key = 'library_given'");
    new Desk(state, env);
  });

describe("the library import", () => {
  it("holds the general and writing bundles and the global instructions, each a valid shared setting", () => {
    expect(LIBRARY_IMPORT.from).toMatch(/^[0-9a-f]{12}$/);
    expect(LIBRARY_IMPORT.instructions).toContain("Never use the em dash");
    expect(LIBRARY_IMPORT.skills.map((s) => [s.key, s.files.map((f) => f.path)])).toEqual([
      ["teach", ["SKILL.md", "agents/openai.yaml", "scripts/docs.py", "scripts/video.py"]],
      ["rewrite", ["SKILL.md", "agents/openai.yaml"]],
    ]);
    for (const skill of LIBRARY_IMPORT.skills) {
      expect(typeof parseChange("*", { op: "put", item: { kind: "skill", key: skill.key, body: { files: skill.files } } })).toBe("object");
    }
  });

  it("is given once to the founder, after the shared instructions they wrote and never over a shared skill they made", async () => {
    await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    await share({ op: "put", item: { kind: "instructions", key: "", body: { text: "Be brief.\n" } } });
    await share({ op: "put", item: { kind: "skill", key: "rewrite", body: { files: [{ path: "SKILL.md", text: "---\nname: rewrite\ndescription: Mine.\n---\n" }] } } });

    await restart();
    const rows = await given();
    expect(rows.map((r) => [r.kind, r.key])).toEqual([["instructions", ""], ["skill", "teach"]]);
    const text = (JSON.parse(rows[0]!.body) as { text: string }).text;
    expect(text.startsWith("Be brief.\n\n## General Guidelines\n")).toBe(true);
    expect(text.endsWith("Use a monospace font only for code.\n")).toBe(true);

    const bundle = (await (await call("/v1/box/config", { headers: { authorization: "Bearer bot-brew" }, origin: null })).json()) as {
      instructions: string;
      skills: { name: string; description: string }[];
    };
    expect(bundle.instructions).toContain("Be brief.\n\n## General Guidelines");
    expect(bundle.skills.map((s) => [s.name, s.description])).toEqual([
      ["rewrite", "Mine."],
      ["teach", expect.stringContaining("teach")],
    ]);

    await restart();
    expect((await given()).length).toBe(2);
  });

  it("gives another account nothing", async () => {
    const other = deskOf(env, accountId("abbbbbbbbbbbbbbb"));
    await restart(other);
    expect(await given(other)).toEqual([]);
  });
});
