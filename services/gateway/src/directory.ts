import { FOUNDER, accountId, type AccountId } from "./identity";
import type { Env } from "./env";
import { EXTRA_MOST_USD, PLANS, type PlanId, type PlanTerms } from "./meter";
import type { Subscription } from "./polar";
import { SIGN_IN_REFUSALS } from "./signinText";
import { randomBase32 } from "./util";

export const INVITE_TTL_MS = 14 * 24 * 3600_000;

const BETA = "EXISTS (SELECT 1 FROM settings WHERE key = 'beta')";

/** An account's plan with the terms its meter needs, and what Polar knows it by. */
export interface AccountPlan extends PlanTerms {
  email: string;
  customer: string | null;
  /** A renewal's payment failed: Plus waits for it, on Free's terms. */
  paymentDue: boolean;
}

export async function accountPlan(env: Env, account: AccountId): Promise<AccountPlan | null> {
  const row = await env.DIRECTORY.prepare(`SELECT plan, period_start, period_end, plan_ends_at, renewed, payment_due, polar_customer, email, ${BETA} AS beta FROM accounts WHERE id = ?`)
    .bind(account)
    .first<{ plan: string; period_start: number | null; period_end: number | null; plan_ends_at: number | null; renewed: number; payment_due: number; polar_customer: string | null; email: string; beta: number }>();
  if (!row) return null;
  const plan = Object.hasOwn(PLANS, row.plan) ? (row.plan as PlanId) : "free";
  const known = { customer: row.polar_customer, email: row.email };
  if (row.beta && plan === "free") return { ...known, plan: "plus", period: null, endsAt: null, extraMostUsd: 0, paymentDue: false, beta: true };
  return {
    ...known,
    plan,
    period: row.period_start !== null && row.period_end !== null ? { start: row.period_start, end: row.period_end } : null,
    endsAt: row.plan_ends_at,
    extraMostUsd: plan !== "plus" ? 0 : row.renewed ? EXTRA_MOST_USD.renewed : EXTRA_MOST_USD.first,
    paymentDue: row.payment_due === 1,
    beta: false,
  };
}

export async function accountExists(env: Env, account: AccountId): Promise<boolean> {
  return (await env.DIRECTORY.prepare("SELECT 1 AS here FROM accounts WHERE id = ?").bind(account).first("here")) === 1;
}

export async function allAccounts(env: Env): Promise<{ id: AccountId; name: string; joinedAt: number }[]> {
  const { results } = await env.DIRECTORY.prepare("SELECT id, email, name, created_at AS joinedAt FROM accounts ORDER BY created_at, id")
    .all<{ id: string; email: string; name: string; joinedAt: number }>();
  return results.map(({ id, email, name, joinedAt }) => ({ id: accountId(id), name: email || name, joinedAt }));
}

export async function betaRuns(env: Env): Promise<boolean> {
  return (await env.DIRECTORY.prepare(`SELECT ${BETA} AS beta`).first<number>("beta")) === 1;
}

/** Starts or ends the beta, and answers the accounts whose plan that changes: those that pay for none. */
export async function setBeta(env: Env, on: boolean): Promise<AccountId[]> {
  const [, unpaid] = await env.DIRECTORY.batch([
    env.DIRECTORY.prepare(on ? "INSERT OR REPLACE INTO settings (key, value) VALUES ('beta', 'on')" : "DELETE FROM settings WHERE key = 'beta'"),
    env.DIRECTORY.prepare("SELECT id FROM accounts WHERE plan = 'free'"),
  ]);
  return (unpaid!.results as { id: string }[]).map(({ id }) => accountId(id));
}

/** Keeps a subscription as its newest event left it, then derives the account's plan from all its subscriptions, in one
 * batch: Plus while one is active. The founder's plan is never Polar's. False for an event older than the last one. */
export async function saveSubscription(env: Env, s: Subscription): Promise<boolean> {
  const [saved] = await env.DIRECTORY.batch([
    env.DIRECTORY.prepare(
      `INSERT INTO subscriptions (id, account, state, period_start, period_end, ends_at, modified_at, renewed)
       SELECT ?1, id, ?3, ?4, ?5, ?6, ?7, ?8 FROM accounts WHERE id = ?2
       ON CONFLICT (id) DO UPDATE SET state = excluded.state, period_start = excluded.period_start, period_end = excluded.period_end,
         ends_at = excluded.ends_at, modified_at = excluded.modified_at, renewed = excluded.renewed
       WHERE excluded.modified_at >= subscriptions.modified_at`,
    ).bind(s.id, s.account, s.state, s.period?.start ?? null, s.period?.end ?? null, s.endsAt, s.at, Number(s.renewed)),
    env.DIRECTORY.prepare(
      `UPDATE accounts SET plan = iif(best.state = 'active', 'plus', 'free'), payment_due = coalesce(best.state = 'past_due', 0),
         period_start = iif(best.state = 'active', best.period_start, NULL), period_end = iif(best.state = 'active', best.period_end, NULL),
         plan_ends_at = iif(best.state = 'active', best.ends_at, NULL), renewed = iif(best.state = 'active', best.renewed, 0), polar_customer = coalesce(?2, polar_customer)
       FROM (SELECT 1) LEFT JOIN (
         SELECT * FROM subscriptions WHERE account = ?1 AND state != 'ended' ORDER BY state = 'active' DESC, period_end DESC LIMIT 1
       ) AS best ON 1
       WHERE accounts.id = ?1 AND accounts.plan != 'founder'`,
    ).bind(s.account, s.customer),
  ]);
  return saved!.meta.changes > 0;
}

/** What Google vouched for: a verified email, and the stable subject that keys the identity. */
export interface GoogleProfile {
  sub: string;
  email: string;
  name: string;
}

export type SignUpRefusal = { reason: "waitlisted" | "invite_unknown" | "invite_used" | "invite_expired" | "invite_other"; message: string };

export function newAccountId(): AccountId {
  return accountId(`a${randomBase32(15)}`);
}

/** An invite as a person types it: case, spaces and dashes do not matter. */
export function inviteCode(typed: string): string {
  return typed.toUpperCase().replace(/[\s-]/g, "");
}

export async function accountOfGoogle(env: Env, sub: string): Promise<AccountId | null> {
  const found = await env.DIRECTORY.prepare("SELECT account FROM identities WHERE provider = 'google' AND subject = ?").bind(sub).first<string>("account");
  return found ? accountId(found) : null;
}

/** The founder account takes its first Google identity from a sign-in whose verified email is an admin's, so the
 * owner's first Google sign-in lands in the account that already holds every bot. Once bound, it never moves. */
export async function claimFounder(env: Env, profile: GoogleProfile, now: number): Promise<boolean> {
  const admins = (env.ADMIN_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (!admins.includes(profile.email.toLowerCase())) return false;
  const bound = await env.DIRECTORY.prepare(
    "INSERT INTO identities (provider, subject, account, user, created_at) SELECT 'google', ?1, ?2, ?3, ?4 WHERE NOT EXISTS (SELECT 1 FROM identities WHERE provider = 'google' AND account = ?2)",
  )
    .bind(profile.sub, FOUNDER, profile.email, now)
    .run();
  if (bound.meta.changes === 1) await env.DIRECTORY.prepare("UPDATE accounts SET email = ?, name = ? WHERE id = ?").bind(profile.email, profile.name, FOUNDER).run();
  return bound.meta.changes === 1;
}

/** A new account for a Google identity, redeeming one invite: the one whose link it came with, or one kept for it. The
 * invite is checked and spent in one batch, so two signups racing for one code make one account. Idempotent on the
 * Google subject. Without an invite the identity joins the waitlist. */
export async function signUp(env: Env, profile: GoogleProfile, typed: string | null, now: number): Promise<{ account: AccountId } | SignUpRefusal> {
  const code = typed ? inviteCode(typed) : "";
  const account = newAccountId();
  const usable = "SELECT code FROM invites WHERE used_by IS NULL AND expires_at > ?2 AND ((code = ?1 AND subject IS NULL) OR subject = ?3) ORDER BY code = ?1 DESC LIMIT 1";
  try {
    const done = await env.DIRECTORY.batch([
      env.DIRECTORY.prepare(`INSERT INTO accounts (id, email, name, created_at) SELECT ?4, ?5, ?6, ?2 WHERE EXISTS (${usable})`).bind(code, now, profile.sub, account, profile.email, profile.name),
      env.DIRECTORY.prepare(`INSERT INTO identities (provider, subject, account, user, created_at) SELECT 'google', ?3, ?4, ?5, ?2 WHERE EXISTS (${usable})`).bind(code, now, profile.sub, account, profile.email),
      env.DIRECTORY.prepare(`DELETE FROM waitlist WHERE subject = ?3 AND EXISTS (${usable})`).bind(code, now, profile.sub),
      env.DIRECTORY.prepare(`UPDATE invites SET used_by = ?4, used_at = ?2 WHERE code = (${usable})`).bind(code, now, profile.sub, account),
    ]);
    if (done.at(-1)!.meta.changes === 1) return { account };
  } catch (error) {
    const already = await accountOfGoogle(env, profile.sub);
    if (already) return { account: already };
    throw error;
  }
  const already = await accountOfGoogle(env, profile.sub);
  if (already) return { account: already };
  if (!code) {
    await env.DIRECTORY.prepare(
      "INSERT INTO waitlist (subject, email, name, joined_at) VALUES (?, ?, ?, ?) ON CONFLICT (subject) DO UPDATE SET email = excluded.email, name = excluded.name",
    )
      .bind(profile.sub, profile.email, profile.name, now)
      .run();
    return refused("waitlisted");
  }
  const invite = await env.DIRECTORY.prepare("SELECT used_by, expires_at FROM invites WHERE code = ?").bind(code).first<{ used_by: string | null; expires_at: number }>();
  return refused(!invite ? "invite_unknown" : invite.used_by ? "invite_used" : invite.expires_at <= now ? "invite_expired" : "invite_other");
}

function refused(reason: SignUpRefusal["reason"]): SignUpRefusal {
  return { reason, message: SIGN_IN_REFUSALS[reason] };
}

export interface Invite {
  code: string;
  note: string;
  /** Who it is kept for, by the email they joined the waitlist with; null is whoever holds its link. */
  email: string | null;
  createdAt: number;
  expiresAt: number;
  usedBy: string | null;
  usedAt: number | null;
  /** The mail that tells them: when it was last tried, and `sent` or why it did not go out, once that is known. */
  mailAt: number | null;
  mailResult: string | null;
}

/** Every open invite, then the latest others, newest first, for the admin page. */
export async function invites(env: Env, now: number, limit = 200): Promise<Invite[]> {
  const rows = await env.DIRECTORY.prepare(
    `SELECT i.code, i.note, w.email, i.created_at AS createdAt, i.expires_at AS expiresAt, i.used_by AS usedBy, i.used_at AS usedAt, i.mail_at AS mailAt, i.mail_result AS mailResult
     FROM invites i LEFT JOIN waitlist w ON w.subject = i.subject
     ORDER BY (i.used_by IS NULL AND i.expires_at > ?1) DESC, i.created_at DESC LIMIT ?2`,
  )
    .bind(now, limit)
    .all<Invite>();
  return rows.results;
}

/** Ends an unused invite now; a used one stays as it was. */
export async function revokeInvite(env: Env, code: string, now: number): Promise<boolean> {
  const done = await env.DIRECTORY.prepare("UPDATE invites SET expires_at = ?2 WHERE code = ?1 AND used_by IS NULL AND expires_at > ?2").bind(code, now).run();
  return done.meta.changes === 1;
}

const FREE_ACCOUNTS = "(SELECT count(*) FROM accounts WHERE plan = 'free')";
const OPEN_INVITES = "(SELECT count(*) FROM invites WHERE used_by IS NULL AND expires_at > ?1)";
const PLACE_LIMIT = "(SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'free_places')";
/** An open invite holds its place, so one once given is always honoured. */
const PLACE_LEFT = `coalesce(${FREE_ACCOUNTS} + ${OPEN_INVITES} < ${PLACE_LIMIT}, 1)`;

export interface FreePlaces {
  /** The most accounts there may be that pay for no plan; null is no limit. */
  limit: number | null;
  accounts: number;
  invites: number;
}

export async function freePlaces(env: Env, now: number): Promise<FreePlaces> {
  const row = await env.DIRECTORY.prepare(`SELECT ${PLACE_LIMIT} AS "limit", ${FREE_ACCOUNTS} AS accounts, ${OPEN_INVITES} AS invites`).bind(now).first<FreePlaces>();
  return row!;
}

/** Accounts and invites past a lowered limit stay; it holds back only new invites. */
export async function setFreePlaces(env: Env, limit: number | null): Promise<void> {
  await (limit === null
    ? env.DIRECTORY.prepare("DELETE FROM settings WHERE key = 'free_places'")
    : env.DIRECTORY.prepare("INSERT INTO settings (key, value) VALUES ('free_places', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(String(limit))
  ).run();
}

/** Null when every free place is taken. */
export async function issueInvite(env: Env, note: string, now: number): Promise<{ code: string; expiresAt: number } | null> {
  const code = randomBase32(12).toUpperCase();
  const expiresAt = now + INVITE_TTL_MS;
  const done = await env.DIRECTORY.prepare(`INSERT INTO invites (code, note, created_at, expires_at) SELECT ?2, ?3, ?1, ?4 WHERE ${PLACE_LEFT}`)
    .bind(now, code, note.slice(0, 200), expiresAt)
    .run();
  return done.meta.changes === 1 ? { code, expiresAt } : null;
}

export interface Waiting {
  subject: string;
  email: string;
  name: string;
  joinedAt: number;
  /** When the last invite kept for them ran out unused. */
  lapsedAt: number | null;
}

/** Who waits for a place, longest first. Someone let in is not here while their invite is open. */
export async function waitlist(env: Env, now: number, limit = 100): Promise<{ people: Waiting[]; total: number }> {
  const waits = "FROM waitlist w WHERE NOT EXISTS (SELECT 1 FROM invites WHERE subject = w.subject AND used_by IS NULL AND expires_at > ?1)";
  const [people, count] = await env.DIRECTORY.batch([
    env.DIRECTORY.prepare(
      `SELECT subject, email, name, joined_at AS joinedAt, (SELECT max(expires_at) FROM invites WHERE subject = w.subject) AS lapsedAt ${waits} ORDER BY joined_at LIMIT ?2`,
    ).bind(now, limit),
    env.DIRECTORY.prepare(`SELECT count(*) AS total ${waits}`).bind(now),
  ]);
  return { people: people!.results as Waiting[], total: (count!.results[0] as { total: number }).total };
}

/** Keeps an invite for someone on the waitlist, which their next Google sign-in redeems, and answers its code: the one
 * they already have, if any. `full` when every free place is taken, `gone` when they no longer wait. */
export async function letIn(env: Env, subject: string, now: number): Promise<{ code: string } | "full" | "gone"> {
  const open = "SELECT code FROM invites WHERE subject = ?2 AND used_by IS NULL AND expires_at > ?1";
  const [, after] = await env.DIRECTORY.batch([
    env.DIRECTORY.prepare(
      `INSERT INTO invites (code, note, created_at, expires_at, subject)
       SELECT ?3, email, ?1, ?4, subject FROM waitlist WHERE subject = ?2 AND NOT EXISTS (${open}) AND ${PLACE_LEFT}`,
    ).bind(now, subject, randomBase32(12).toUpperCase(), now + INVITE_TTL_MS),
    env.DIRECTORY.prepare(`SELECT (${open}) AS code FROM waitlist WHERE subject = ?2`).bind(now, subject),
  ]);
  const waiting = after!.results[0] as { code: string | null } | undefined;
  if (!waiting) return "gone";
  return waiting.code === null ? "full" : { code: waiting.code };
}

/** Takes the next mail about an open invite, whose days start anew with it, and answers who gets it. Null when it is
 * kept for nobody, or when a mail was tried since the asker looked (`seen` is the last one they saw): a form that
 * arrives twice mails once. */
export async function claimInviteMail(env: Env, code: string, seen: number | null, now: number): Promise<string | null> {
  return env.DIRECTORY.prepare(
    `UPDATE invites SET mail_at = ?3, mail_result = NULL, expires_at = ?4
     WHERE code = ?1 AND mail_at IS ?2 AND used_by IS NULL AND expires_at > ?3 AND subject IN (SELECT subject FROM waitlist)
     RETURNING (SELECT email FROM waitlist WHERE subject = invites.subject) AS email`,
  )
    .bind(code, seen, now, now + INVITE_TTL_MS)
    .first<string>("email");
}

export async function settleInviteMail(env: Env, code: string, at: number, result: string): Promise<void> {
  await env.DIRECTORY.prepare("UPDATE invites SET mail_result = ?3 WHERE code = ?1 AND mail_at = ?2").bind(code, at, result.slice(0, 300)).run();
}

/** They may join again by signing in again. */
export async function leaveWaitlist(env: Env, subject: string): Promise<void> {
  await env.DIRECTORY.prepare("DELETE FROM waitlist WHERE subject = ?").bind(subject).run();
}
