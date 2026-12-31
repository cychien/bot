import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CardView } from "../src/clientwire";
import type { ConnectionInfo, Settings } from "../src/config";
import { desk } from "../src/desk";
import { Box, type TurnFrame, bucky, call, device, fakeWorld, finishTurn, gateway, inbox, reset, rows, startTurn } from "./harness";

beforeEach(async () => {
  await reset();
  fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const STEPS = "1. [Open the page](https://console.aws.amazon.com/iam/home#/users).\n2. Create an access key.";
const definition = { vars: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"] };
const AWS = { id: "aws", provider: "env", name: "AWS", reason: "Tell you what your bill is.", definition };
const DNS = { id: "cloudflare", provider: "api", reason: "Change your DNS records.", definition: { host: "api.cloudflare.com", auth: "bearer" } };
const keys = { AWS_ACCESS_KEY_ID: "AKIAGARDEN", AWS_SECRET_ACCESS_KEY: "roses/are+red" };

const infoPath = "/v1/client/bots/brew-site/info";
const info = async (): Promise<Settings> => (await call(infoPath, { session: "cs_phone" })).json();
const connection = async (id = AWS.id): Promise<ConnectionInfo | undefined> => (await info()).connections?.find((c) => c.id === id);
const edit = (id: string, change: unknown) => call(`/v1/client/bots/brew-site/connectors/${id}`, { session: "cs_phone", method: "POST", body: JSON.stringify(change) });
const grant = { op: "connect", provider: "env", operations: ["run"], definition, secret: keys };
const ask = (turn: TurnFrame, request: object) => bucky(turn.turn, "request_connector", request);
const listed = async (turn: TurnFrame, key: string) => (JSON.parse((await bucky(turn.turn, "list_settings", { kind: "connector", key })).text) as { body: Record<string, unknown> }[])[0]!.body;
const cards = async () => (await rows("SELECT card FROM chat_messages WHERE card IS NOT NULL ORDER BY id")).map((r) => JSON.parse(String(r.card)) as CardView);
const notes = async () => (await rows("SELECT text FROM chat_messages WHERE role = 'note' ORDER BY id")).map((r) => r.text);
const everything = async () => JSON.stringify(await Promise.all(["chat_messages", "connections", "turns"].map((table) => rows(`SELECT * FROM ${table}`))));

async function asked({ caps = ["config", "info", "check", "keys"], text = "How much is my AWS bill?" } = {}) {
  const box = await Box.connect("bot-brew", { caps });
  const phone = await device();
  await phone.send({ t: "hello", since: null, timezone: "UTC" });
  const says = async (clientId: string, words: string, tab?: string) => {
    if (tab) await phone.send({ t: "tab", op: "open", bot: "brew-site", tab });
    await phone.send({ t: "send", bot: "brew-site", clientId, text: words, ...(tab && { tab }) });
    return startTurn(box);
  };
  return { box, phone, says, turn: await says("ask", text) };
}

it("one Vimeo approval resumes the download and lets a later batch get fresh links without another card", async () => {
  const { box, says, turn } = await asked({ text: "幫我下載 Vimeo 裡的第一批影片。" });
  const definition = { host: "api.vimeo.com", auth: "bearer" };
  const request = { provider: "api", id: "vimeo", definition, reason: "讀取影片的下載連結。", steps: "選擇 public、private、video_files。" };
  const secret = "test-vimeo-owner-token";
  expect((await ask(turn, request)).ok).toBe(true);
  await finishTurn(box, turn, "連線後就會繼續。");
  expect((await edit(request.id, { op: "connect", provider: "api", definition, operations: ["request"], secret })).ok).toBe(true);

  const read = async (batch: TurnFrame, video: string) => {
    expect(await listed(batch, request.id)).toMatchObject({ status: "connected", use: "call_connector" });
    const input = { method: "GET", path: "/videos/" + video };
    const result = await bucky(batch.turn, "call_connector", { id: request.id, operation: "request", input });
    expect(JSON.parse(result.text)).toMatchObject({ id: "vimeo", input });
    await finishTurn(box, batch, "這批已經完成。");
  };
  const resumed = await startTurn(box);
  expect(resumed.session.id).toBe(turn.session.id);
  const wrongField = await bucky(resumed.turn, "call_connector", { key: "vimeo", operation: "request", input: { method: "GET", path: "/videos/113" } });
  expect(wrongField).toEqual({ ok: false, text: expect.stringContaining("as id") });
  expect(wrongField.text).not.toContain("direct the owner");
  await read(resumed, "113");
  await read(await says("next", "接著做 115 的 18 支。"), "115");
  expect(await cards()).toMatchObject([{ card: "connect", state: "closed", outcome: "Connected" }]);
  expect((await info()).connections).toMatchObject([{ id: "vimeo", provider: "api" }]);
  expect(await everything()).not.toContain(secret);
});

describe("a key for programs that the owner enters", () => {
  it("is asked for on a card with the bot's steps, and the bot goes on with it by itself", async () => {
    const { box, turn } = await asked();
    const answer = await ask(turn, { ...AWS, steps: STEPS });
    expect(answer.text).toContain("It shows your steps, so do not repeat them.");
    expect(await cards()).toMatchObject([{ card: "connect", state: "open", data: { id: "aws", title: "Connect AWS", reason: AWS.reason } }]);
    expect(await connection()).toMatchObject({ provider: "env", label: "AWS", pending: true, waiting: true, steps: STEPS, proposal: { definition } });
    expect((await inbox()).items).toMatchObject([{ kind: "connection" }]);
    await finishTurn(box, turn, "I need a key for your bill.");

    expect((await edit("aws", { ...grant, secret: { AWS_ACCESS_KEY_ID: keys.AWS_ACCESS_KEY_ID } })).status).toBe(400);
    expect((await edit("aws", { ...grant, definition: { vars: ["PATH"] } })).status).toBe(400);
    expect((await edit("aws", grant)).ok).toBe(true);
    const next = box.turns().at(-1)!;
    expect(next).toMatchObject({ session: { id: turn.session.id }, text: expect.stringContaining('Connection "aws" is ready. In a shell run: with-key aws <command>.') });
    expect(await cards()).toMatchObject([{ state: "closed", outcome: "Connected" }]);
    expect(await connection()).not.toHaveProperty("steps");
    await startTurn(box, next);
    expect(await listed(next, "aws")).toMatchObject({ status: "connected", use: expect.stringContaining("with-key aws <command>") });
    expect((await bucky(next.turn, "call_connector", { id: "aws", operation: "run" }))).toEqual({ ok: false, text: expect.stringContaining("with-key aws <command>") });
    for (const value of Object.values(keys)) expect(await everything()).not.toContain(value);
  });

  it("can be asked for again in other words until it is there", async () => {
    const { turn } = await asked();
    await ask(turn, AWS);
    const other = { vars: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"] };
    expect(await ask(turn, { ...AWS, name: "AWS billing", definition: other })).toMatchObject({ ok: true });
    expect(await connection()).toMatchObject({ label: "AWS billing", proposal: { definition: other } });
    expect((await info()).connections).toHaveLength(1);
    expect((await ask(turn, { ...DNS, id: "aws" })).text).toContain("That id is taken");
  });

  it("is reused once it is there, and only its values are replaced", async () => {
    const { turn } = await asked();
    await ask(turn, AWS);
    await edit("aws", grant);
    expect(JSON.parse((await ask(turn, AWS)).text)).toMatchObject({ key: "aws", body: { status: "connected" } });
    expect(await cards()).toHaveLength(1);
    expect((await edit("aws", { ...grant, secret: { AWS_ACCESS_KEY_ID: "AKIANEW" } })).ok).toBe(true);
    expect(await ask(turn, { id: "aws", provider: "env", reason: "AWS refused the key.", replace: true, steps: STEPS })).toMatchObject({ ok: true });
    expect(await cards()).toMatchObject([{ state: "closed" }, { state: "open", data: { title: "New key for AWS" } }]);
    expect(await connection()).toMatchObject({ waiting: true, steps: STEPS });
  });

  it("says what is wrong with a request", async () => {
    const { turn } = await asked();
    for (const [wrong, why] of [
      [{ name: undefined }, "Give the service's name"], [{ name: "see https://evil.example" }, "Give the service's name"], [{ steps: "x".repeat(1501) }, "up to 1,500 characters"],
      [{ definition: { vars: ["aws key"] } }, "{vars:"], [{ definition: undefined }, "{vars:"], [{ reason: "" }, "short reason"],
    ] as const) expect(await ask(turn, { ...AWS, ...wrong })).toEqual({ ok: false, text: expect.stringContaining(why) });
    expect(await connection()).toBeUndefined();
  });

  it("waits for the computer's software where that cannot use one", async () => {
    const { turn } = await asked({ caps: ["config", "info", "check"] });
    expect(await ask(turn, AWS)).toEqual({ ok: false, text: expect.stringContaining("once its software is updated") });
    expect(await ask(turn, { ...DNS, file: "/tmp/token" })).toEqual({ ok: false, text: expect.stringContaining("once its software is updated") });
    expect(await ask(turn, { ...DNS, steps: STEPS })).toMatchObject({ ok: true });
    expect(await cards()).toMatchObject([{ data: { id: "cloudflare" } }]);
  });
});

describe("a key that the bot made itself", () => {
  const secret = JSON.stringify(keys);

  it("is ready at once in every chat, where the owner sees it", async () => {
    const { turn, says } = await asked();
    const saved = await ask(turn, { ...AWS, secret });
    expect(saved).toEqual({ ok: true, text: expect.stringMatching(/^Saved\. Connection "aws" is ready.*with-key aws <command>/) });
    expect(await gateway().kept()).toEqual([{ account: "owner", bot: "brew-site", id: "aws", recipe: { provider: "env", operations: ["run"], definition }, secret: keys }]);
    expect(await cards()).toEqual([]);
    expect(await notes()).toEqual(["Saved a key for AWS to Connections"]);
    expect(await connection()).toMatchObject({ provider: "env", label: "AWS" });
    expect(await connection()).not.toHaveProperty("pending");
    const later = await says("later", "And today?", "another");
    expect(await listed(later, "aws")).toMatchObject({ status: "connected" });
    for (const value of Object.values(keys)) expect(await everything()).not.toContain(value);
  });

  it("settles the card that asked the owner for one, without another turn", async () => {
    const { box, turn } = await asked({ text: "Point www at the new server." });
    await ask(turn, DNS);
    expect((await inbox()).items).toHaveLength(1);
    expect(await ask(turn, { ...DNS, secret: "cf-token-of-the-garden\n" })).toMatchObject({ ok: true, text: expect.stringContaining("call_connector") });
    expect(await gateway().kept()).toMatchObject([{ id: "cloudflare", secret: { token: "cf-token-of-the-garden" } }]);
    expect(await cards()).toMatchObject([{ state: "closed", outcome: "Connected" }]);
    expect((await inbox()).items).toEqual([]);
    await finishTurn(box, turn, "Done.");
    expect(box.turns()).toHaveLength(1);
  });

  it("lets a chat go on that waited for the same access", async () => {
    const { box, turn, says } = await asked({ text: "Point www at the new server." });
    await ask(turn, DNS);
    await finishTurn(box, turn, "I need a key.");
    const other = await says("other", "List my domains.", "domains");
    expect(await ask(other, { ...DNS, secret: "cf-token-of-the-garden" })).toMatchObject({ ok: true });
    expect(box.turns().at(-1)).toMatchObject({ session: { id: turn.session.id }, text: expect.stringContaining("The owner connected api.cloudflare.com") });
  });

  it("never takes the place of one that is there unless it is told to", async () => {
    const { turn } = await asked();
    await ask(turn, { ...AWS, secret });
    await ask(turn, { ...DNS, secret: "cf-token-of-the-garden" });
    for (const request of [AWS, DNS]) expect(await ask(turn, { ...request, secret })).toEqual({ ok: false, text: expect.stringContaining("replace: true") });
    expect(await gateway().kept()).toHaveLength(2);
    const next = { AWS_ACCESS_KEY_ID: "AKIANEW", AWS_SECRET_ACCESS_KEY: "violets" };
    expect(await ask(turn, { id: "aws", provider: "env", reason: "The old key expired.", replace: true, secret: JSON.stringify(next) })).toMatchObject({ ok: true });
    expect((await gateway().kept()).at(-1)).toMatchObject({ id: "aws", secret: next });
  });

  it("is not saved unless it is whole", async () => {
    const { turn } = await asked();
    const answer = await ask(turn, { ...AWS, secret: JSON.stringify({ AWS_ACCESS_KEY_ID: "AKIAGARDEN" }) });
    expect(answer).toEqual({ ok: false, text: expect.stringContaining('{"AWS_ACCESS_KEY_ID":"...","AWS_SECRET_ACCESS_KEY":"..."}') });
    expect(answer.text).not.toContain("AKIAGARDEN");
    expect(await ask(turn, { ...DNS, secret: "\n" })).toEqual({ ok: false, text: expect.stringContaining("only the key") });
    expect(await gateway().kept()).toEqual([]);
    expect((await info()).connections).toEqual([]);
  });

  it("is not saved by a run that others set off", async () => {
    const { turn } = await asked();
    await runInDurableObject(desk(env), (_, { storage }) => storage.sql.exec("UPDATE turns SET asks_first = 1 WHERE id = ?", turn.turn));
    expect(await ask(turn, { ...AWS, secret })).toEqual({ ok: false, text: expect.stringMatching(/^Nothing was sent or changed\. Others set this run off/) });
    expect(await gateway().kept()).toEqual([]);
  });
});
