import { applyD1Migrations, env, reset } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { type AnnouncementDraft, SHOWN_MS, announcementHistory, announcements, currentAnnouncement, dropDraft, parseDraft, publishAnnouncement, putAway, saveAnnouncement, withdrawAnnouncement } from "../src/announcements";
import { announcementsPage } from "../src/announcementsPage";
import { announcementImage, keepImage } from "../src/announcementImages";
import type { Env } from "../src/env";
import { FOUNDER, accountId } from "../src/identity";

const gateway = env as unknown as Env;
const ANA = accountId("anewcomeranewcom");
const LATE = accountId("alatecomeralatec");
const T = 1_900_000_000_000;
const draft = (title: string, more: Partial<AnnouncementDraft> = {}): AnnouncementDraft => ({ title, body: "What changed.", details: null, shownOn: "all", ...more });
const write = async (title: string, more: Partial<AnnouncementDraft> = {}) => (await saveAnnouncement(gateway, null, draft(title, more), null, T))!;
const shown = async (account = ANA, on: "web" | "ios" = "web", now = T + 10) => (await currentAnnouncement(gateway, account, on, now))?.title ?? null;

const told = async (account = ANA, on: "web" | "ios" = "web") => (await announcementHistory(gateway, account, on)).map(({ title }) => title);

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries({ title: "Hi", body: "There", shownOn: "all", ...fields })) data.set(name, value);
  return data;
};

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DIRECTORY, env.TEST_MIGRATIONS);
  const join = env.DIRECTORY.prepare("INSERT INTO accounts (id, email, name, created_at) VALUES (?, ?, ?, ?)");
  await env.DIRECTORY.batch([join.bind(ANA, "ana@example.com", "Ana", T - 1000), join.bind(LATE, "late@example.com", "Late", T + 5), env.DIRECTORY.prepare("UPDATE accounts SET created_at = 1 WHERE id = ?").bind(FOUNDER)]);
});

describe("announcements", () => {
  it("shows a draft to the founder alone, again after each change, and to everyone once it is published", async () => {
    const id = await write("Draft");
    expect([await shown(FOUNDER), await shown()]).toEqual(["Draft", null]);
    await putAway(gateway, FOUNDER, id, T);
    expect(await shown(FOUNDER)).toBeNull();
    await saveAnnouncement(gateway, id, draft("Better"), undefined, T);
    expect(await shown(FOUNDER)).toBe("Better");
    await putAway(gateway, FOUNDER, id, T);
    expect(await publishAnnouncement(gateway, id, T)).toBe(true);
    expect([await shown(FOUNDER), await shown()]).toEqual([null, "Better"]);
    expect(await publishAnnouncement(gateway, id, T + 1)).toBe(false);
  });

  it("is put away for the account, on every surface, and a correction does not bring it back", async () => {
    const id = await write("News");
    await publishAnnouncement(gateway, id, T);
    expect([await shown(ANA, "web"), await shown(ANA, "ios")]).toEqual(["News", "News"]);
    await putAway(gateway, ANA, id, T + 1);
    await putAway(gateway, ANA, id, T + 2);
    await saveAnnouncement(gateway, id, draft("News, corrected"), undefined, T + 3);
    expect([await shown(ANA, "web"), await shown(ANA, "ios"), await shown(FOUNDER)]).toEqual([null, null, "News, corrected"]);
    expect((await announcements(gateway))[0]).toMatchObject({ seen: 1, audience: 2 });
  });

  it("shows only the newest, and nothing older once that is put away", async () => {
    await publishAnnouncement(gateway, await write("Old"), T);
    const id = await write("New");
    await publishAnnouncement(gateway, id, T + 1);
    expect(await shown()).toBe("New");
    await putAway(gateway, ANA, id, T + 2);
    expect(await shown()).toBeNull();
  });

  it("keeps to its surface, to who was there before it, and to its time", async () => {
    const id = await write("iPhone only", { shownOn: "ios" });
    await publishAnnouncement(gateway, id, T);
    expect([await shown(ANA, "ios"), await shown(ANA, "web"), await shown(LATE, "ios")]).toEqual(["iPhone only", null, null]);
    expect(await shown(ANA, "ios", T + SHOWN_MS + 1)).toBeNull();
    expect(await withdrawAnnouncement(gateway, id, T + 5)).toBe(true);
    expect([await shown(ANA, "ios"), await told(ANA, "ios")]).toEqual([null, []]);
  });

  it("keeps every published one to read, newest first, also those put away, grown old or from before one joined", async () => {
    const first = await write("First");
    await publishAnnouncement(gateway, first, T - SHOWN_MS * 2);
    await publishAnnouncement(gateway, await write("Second", { shownOn: "web" }), T);
    await putAway(gateway, ANA, first, T);
    await write("Draft");
    expect([await told(ANA), await told(LATE), await told(ANA, "ios"), await told(FOUNDER)]).toEqual([["Second", "First"], ["Second", "First"], ["First"], ["Draft", "Second", "First"]]);
  });

  it("says on the admin page which ones a card still tells", async () => {
    await publishAnnouncement(gateway, await write("Both"), T);
    const live = async (now = T + 10) => (await announcementsPage(await announcements(gateway), null, "UTC", now, "").text()).split("<li>").slice(1).map((row) => row.includes("顯示中"));
    expect(await live()).toEqual([true]);
    await publishAnnouncement(gateway, await write("Web", { shownOn: "web" }), T + 1);
    expect(await live()).toEqual([true, true]);
    await publishAnnouncement(gateway, await write("iPhone", { shownOn: "ios" }), T + 2);
    expect(await live()).toEqual([true, true, false]);
    expect(await live(T + SHOWN_MS + 5)).toEqual([false, false, false]);
  });

  it("drops a draft but nothing that was published", async () => {
    const [kept, dropped] = [await write("Kept"), await write("Dropped")];
    await putAway(gateway, FOUNDER, dropped, T);
    await publishAnnouncement(gateway, kept, T);
    expect([await dropDraft(gateway, kept), await dropDraft(gateway, dropped)]).toEqual([false, true]);
    expect((await announcements(gateway)).map(({ title }) => title)).toEqual(["Kept"]);
  });

  it("needs a title and a summary, and takes details or none", () => {
    expect(parseDraft(form({ details: "- one\r\n- two" }))).toMatchObject({ title: "Hi", details: "- one\n- two" });
    expect(parseDraft(form({}))).toMatchObject({ details: null });
    const wrongs: Record<string, string>[] = [{ title: " " }, { title: "x".repeat(61) }, { body: "" }, { body: "x".repeat(241) }, { details: "x".repeat(6001) }, { shownOn: "mac" }];
    for (const wrong of wrongs) expect(parseDraft(form(wrong)), JSON.stringify(wrong).slice(0, 40)).toHaveProperty("error");
  });

  it("keeps a picture by what it is, not by what it is called", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const kept = (await keepImage(gateway.RUNTIME, new File([png], "a.jpg"))) as { image: string };
    expect(kept.image).toMatch(/^[0-9a-f]{64}\.png$/);
    const served = await announcementImage(gateway.RUNTIME, kept.image);
    expect([served?.headers.get("content-type"), new Uint8Array(await served!.arrayBuffer())]).toEqual(["image/png", png]);
    expect(await keepImage(gateway.RUNTIME, new File(["<svg onload=alert(1)>"], "a.png"))).toHaveProperty("error");
    expect(await announcementImage(gateway.RUNTIME, "../runtime/current.json")).toBeNull();
  });
});
