import { type AnnouncementView, SURFACES, type Surface } from "./announcementView";
import type { Env } from "./env";
import { FOUNDER, type AccountId } from "./identity";

export const TITLE_LIMIT = 60;
export const BODY_LIMIT = 240;
export const DETAILS_LIMIT = 6000;
/** News gets old: after this long no card tells it any more. */
export const SHOWN_MS = 30 * 86_400_000;

export interface AnnouncementDraft {
  title: string;
  body: string;
  details: string | null;
  shownOn: Surface | "all";
}

export interface Announcement extends AnnouncementDraft {
  id: number;
  image: string | null;
  createdAt: number;
  publishedAt: number | null;
  withdrawnAt: number | null;
  /** How many accounts put it away, of those it is for. */
  seen: number;
  audience: number;
}

/** What the form holds, or what is wrong with it in words for the owner. */
export function parseDraft(form: FormData): AnnouncementDraft | { error: string } {
  const field = (name: string) => String(form.get(name) ?? "").replace(/\r\n/g, "\n").trim();
  const [title, body, details, shownOn] = [field("title"), field("body"), field("details"), field("shownOn")];
  if (!title || title.length > TITLE_LIMIT) return { error: `標題要有 1 到 ${TITLE_LIMIT} 個字。` };
  if (!body || body.length > BODY_LIMIT) return { error: `摘要要有 1 到 ${BODY_LIMIT} 個字。` };
  if (details.length > DETAILS_LIMIT) return { error: `詳細內容最多 ${DETAILS_LIMIT} 個字。` };
  if (shownOn !== "all" && !SURFACES.includes(shownOn as Surface)) return { error: "選一個要顯示的地方。" };
  return { title, body, details: details || null, shownOn: shownOn as AnnouncementDraft["shownOn"] };
}

const VIEW = "a.id, a.title, a.body, a.details, a.image, a.published_at AS publishedAt";
const NEWEST_FIRST = "ORDER BY a.published_at IS NULL DESC, a.published_at DESC, a.id DESC";

/** The newest one for an account on a surface, unless it was put away there or anywhere else. An older one never comes
 * up in its place, and an account hears nothing from before it joined. */
export async function currentAnnouncement(env: Env, account: AccountId, on: Surface, now: number): Promise<AnnouncementView | null> {
  const row = await env.DIRECTORY.prepare(
    `SELECT ${VIEW}, EXISTS (SELECT 1 FROM announcements_seen WHERE account = me.id AND announcement = a.id) AS seen
     FROM announcements a JOIN accounts me ON me.id = ?1
     WHERE a.shown_on IN ('all', ?2) AND a.withdrawn_at IS NULL
       AND iif(a.published_at IS NULL, me.id = ?4, a.published_at > me.created_at AND a.published_at > ?3)
     ${NEWEST_FIRST} LIMIT 1`,
  )
    .bind(account, on, now - SHOWN_MS, FOUNDER)
    .first<AnnouncementView & { seen: number }>();
  if (!row || row.seen) return null;
  const { seen: _, ...view } = row;
  return view;
}

/** All there ever was to tell on a surface, newest first. */
export async function announcementHistory(env: Env, account: AccountId, on: Surface, limit = 100): Promise<AnnouncementView[]> {
  const { results } = await env.DIRECTORY.prepare(
    `SELECT ${VIEW} FROM announcements a
     WHERE a.shown_on IN ('all', ?2) AND a.withdrawn_at IS NULL AND (a.published_at IS NOT NULL OR ?1 = ?3)
     ${NEWEST_FIRST} LIMIT ?4`,
  )
    .bind(account, on, FOUNDER, limit)
    .all<AnnouncementView>();
  return results;
}

export async function putAway(env: Env, account: AccountId, id: number, now: number): Promise<void> {
  await env.DIRECTORY.prepare("INSERT OR IGNORE INTO announcements_seen (account, announcement, seen_at) SELECT ?1, id, ?3 FROM announcements WHERE id = ?2").bind(account, id, now).run();
}

/** Newest first, drafts on top, for the admin page. */
export async function announcements(env: Env, limit = 50): Promise<Announcement[]> {
  const { results } = await env.DIRECTORY.prepare(
    `SELECT ${VIEW}, a.shown_on AS shownOn, a.created_at AS createdAt, a.withdrawn_at AS withdrawnAt,
       (SELECT count(*) FROM announcements_seen WHERE announcement = a.id) AS seen,
       (SELECT count(*) FROM accounts WHERE created_at < a.published_at) AS audience
     FROM announcements a ${NEWEST_FIRST} LIMIT ?`,
  )
    .bind(limit)
    .all<Announcement>();
  return results;
}

/** Writes a new draft, or changes one there is. A changed draft shows to the founder again; for everyone else a change of
 * what is published is only a correction. `image` undefined keeps the picture it has. */
export async function saveAnnouncement(env: Env, id: number | null, draft: AnnouncementDraft, image: string | null | undefined, now: number): Promise<number | null> {
  const { title, body, details, shownOn } = draft;
  if (id === null) {
    return env.DIRECTORY.prepare("INSERT INTO announcements (title, body, details, shown_on, image, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id")
      .bind(title, body, details, shownOn, image ?? null, now)
      .first<number>("id");
  }
  const [saved] = await env.DIRECTORY.batch([
    env.DIRECTORY.prepare("UPDATE announcements SET title = ?2, body = ?3, details = ?4, shown_on = ?5, image = iif(?6, ?7, image) WHERE id = ?1")
      .bind(id, title, body, details, shownOn, Number(image !== undefined), image ?? null),
    env.DIRECTORY.prepare("DELETE FROM announcements_seen WHERE announcement = (SELECT id FROM announcements WHERE id = ? AND published_at IS NULL)").bind(id),
  ]);
  return saved!.meta.changes === 1 ? id : null;
}

export async function publishAnnouncement(env: Env, id: number, now: number): Promise<boolean> {
  const done = await env.DIRECTORY.prepare("UPDATE announcements SET published_at = ?2 WHERE id = ?1 AND published_at IS NULL").bind(id, now).run();
  return done.meta.changes === 1;
}

/** Takes a published one back, from the cards and from the page of all updates. */
export async function withdrawAnnouncement(env: Env, id: number, now: number): Promise<boolean> {
  const done = await env.DIRECTORY.prepare("UPDATE announcements SET withdrawn_at = ?2 WHERE id = ?1 AND published_at IS NOT NULL AND withdrawn_at IS NULL").bind(id, now).run();
  return done.meta.changes === 1;
}

export async function dropDraft(env: Env, id: number): Promise<boolean> {
  const done = await env.DIRECTORY.prepare("DELETE FROM announcements WHERE id = ? AND published_at IS NULL").bind(id).run();
  return done.meta.changes > 0;
}
