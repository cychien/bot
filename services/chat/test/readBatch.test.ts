import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import type { Proposal } from "../../gateway/src/connectors/recipes";
import { FOUNDER, type BotId } from "../../gateway/src/identity";
import { desk } from "../src/desk";
import { readBatch } from "../src/readBatch";

const proposal: Proposal = { provider: "meta", operations: ["accounts"], reason: "Check accounts" };
const args = { source: "connector", id: "ads", code: 'async read => (await read("accounts")).values' };

it("discards results if the turn ends or the grant changes while a read is in flight", async () => {
  await runInDurableObject(desk(env), async (_, state) => {
    for (const change of ["turn", "grant"]) {
      let active = true;
      let grant = proposal;
      const readConnector = async () => {
        if (change === "turn") active = false;
        else grant = { ...proposal, operations: ["campaigns"] };
        return { ok: true as const, text: '{"values":["secret"]}' };
      };
      const scope = {
        account: FOUNDER, bot: "brew-site" as BotId, sql: state.storage.sql,
        skill: () => undefined, active: () => active, connector: () => grant, count: async () => null,
      };
      const answer = await readBatch({ READ_LOADER: env.READ_LOADER, GATEWAY: { readConnector } }, scope, args);
      expect(answer.ok).toBe(false);
      expect(answer.text).toContain(change === "turn" ? "turn" : "Connector");
      expect(answer.text).not.toContain("secret");
    }
  });
});

it("reports provider truncation and refuses partial results after any failed read", async () => {
  await runInDurableObject(desk(env), async (_, state) => {
    const scope = {
      account: FOUNDER, bot: "brew-site" as BotId, sql: state.storage.sql,
      skill: () => undefined, active: () => true, connector: () => proposal, count: async () => null,
    };
    let calls = 0;
    let deny = false;
    const readConnector = async () => {
      calls++;
      if (deny) return { error: "Access revoked." };
      return { ok: true as const, text: '{"values":[123],"more":true}' };
    };
    const runtime = { READ_LOADER: env.READ_LOADER, GATEWAY: { readConnector } };
    expect((await readBatch({ GATEWAY: runtime.GATEWAY }, scope, args)).ok).toBe(false);
    const result = await readBatch(runtime, scope, args);
    expect(JSON.parse(result.text)).toEqual({ calls: 1, truncated: true, result: [123] });
    const code = 'async read => {for(let i=0;i<17;i++) {try{await read("accounts")}catch{}} return "partial"}';
    calls = 0;
    expect(await readBatch(runtime, scope, { ...args, code })).toMatchObject({ ok: false, text: expect.stringContaining("16") });
    expect(calls).toBe(16);
    calls = 0;
    deny = true;
    expect(await readBatch(runtime, scope, { ...args, code })).toEqual({ ok: false, text: "Access revoked." });
    expect(calls).toBe(1);
  });
});

it("counts each run in the isolate that its program shares with the next one, and runs none without time left", async () => {
  await runInDurableObject(desk(env), async (_, state) => {
    const counted: string[] = [];
    let refused = false;
    const scope = {
      account: FOUNDER, bot: "brew-site" as BotId, sql: state.storage.sql,
      skill: () => undefined, active: () => true, connector: () => proposal,
      count: async (isolate: string) => {
        counted.push(isolate);
        return refused ? { ok: false as const, reason: "plan_limit" as const, message: "No time left this month.", resetsAt: 1 } : { ok: true as const };
      },
    };
    let calls = 0;
    const readConnector = async () => ({ ok: true as const, text: `{"values":[${++calls}]}` });
    const run = (code: string) => readBatch({ READ_LOADER: env.READ_LOADER, GATEWAY: { readConnector } }, scope, { ...args, code });
    const program = 'async read => (await read("accounts")).values';
    expect([await run(program), await run(program)].map((r) => JSON.parse(r.text).result)).toEqual([[1], [2]]);
    await run('async read => (await read("accounts")).values.length');
    expect(counted).toEqual([counted[0], counted[0], expect.not.stringContaining(counted[0]!)]);
    expect(counted[0]).toMatch(/^batch:owner:brew-site:[0-9a-f]{64}$/);
    refused = true;
    expect(await run(program)).toEqual({ ok: false, text: "No time left this month." });
    expect(calls).toBe(3);
  });
});
