import { FOUNDER, accountId, type AccountId } from "./identity";
import type { Env } from "./env";
import { SIGN_IN_REFUSALS } from "./signinText";

const BOT_LIMITS = { free: 1, plus: 15, founder: 15 } as const;

export const INVITE_TTL_MS = 14 * 24 * 3600_000;

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

export async function botLimit(env: Env, account: AccountId): Promise<number> {
  const plan = await env.DIRECTORY.prepare("SELECT plan FROM accounts WHERE id = ?").bind(account).first<string>("plan");
  if (!plan || !Object.hasOwn(BOT_LIMITS, plan)) throw new Error("Unknown account or plan");
  return BOT_LIMITS[plan as keyof typeof BOT_LIMITS];
}

/** What Google vouched for: a verified email, and the stable subject that keys the identity. */
export interface GoogleProfile {
  sub: string;
  email: string;
  name: string;
}

export type SignUpRefusal = { reason: "invite_required" | "invite_unknown" | "invite_used" | "invite_expired"; message: string };

function randomBase32(length: number): string {
  return [...crypto.getRandomValues(new Uint8Array(length))].map((b) => BASE32[b & 31]).join("");
}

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

/** A new account for a Google identity, redeeming one invite. The invite is checked and spent in one batch, so two
 * signups racing for one code make one account. Idempotent on the Google subject. */
export async function signUp(env: Env, profile: GoogleProfile, typed: string | null, now: number): Promise<{ account: AccountId } | SignUpRefusal> {
  const code = typed ? inviteCode(typed) : "";
  if (!code) return refused("invite_required");
  const account = newAccountId();
  const usable = "SELECT 1 FROM invites WHERE code = ?1 AND used_by IS NULL AND expires_at > ?2";
  try {
    const [, , spent] = await env.DIRECTORY.batch([
      env.DIRECTORY.prepare(`INSERT INTO accounts (id, email, name, created_at) SELECT ?3, ?4, ?5, ?2 WHERE EXISTS (${usable})`).bind(code, now, account, profile.email, profile.name),
      env.DIRECTORY.prepare(`INSERT INTO identities (provider, subject, account, user, created_at) SELECT 'google', ?3, ?4, ?5, ?2 WHERE EXISTS (${usable})`).bind(code, now, profile.sub, account, profile.email),
      env.DIRECTORY.prepare("UPDATE invites SET used_by = ?3, used_at = ?2 WHERE code = ?1 AND used_by IS NULL AND expires_at > ?2").bind(code, now, account),
    ]);
    if (spent!.meta.changes === 1) return { account };
  } catch (error) {
    const already = await accountOfGoogle(env, profile.sub);
    if (already) return { account: already };
    throw error;
  }
  const invite = await env.DIRECTORY.prepare("SELECT used_by, expires_at FROM invites WHERE code = ?").bind(code).first<{ used_by: string | null; expires_at: number }>();
  return refused(!invite ? "invite_unknown" : invite.used_by ? "invite_used" : "invite_expired");
}

function refused(reason: SignUpRefusal["reason"]): SignUpRefusal {
  return { reason, message: SIGN_IN_REFUSALS[reason] };
}

export interface Invite {
  code: string;
  note: string;
  createdAt: number;
  expiresAt: number;
  usedBy: string | null;
  usedAt: number | null;
}

/** The latest invites, newest first, for the admin page. */
export async function invites(env: Env, limit = 50): Promise<Invite[]> {
  const rows = await env.DIRECTORY.prepare(
    "SELECT code, note, created_at AS createdAt, expires_at AS expiresAt, used_by AS usedBy, used_at AS usedAt FROM invites ORDER BY created_at DESC LIMIT ?",
  )
    .bind(limit)
    .all<Invite>();
  return rows.results;
}

/** Ends an unused invite now; a used one stays as it was. */
export async function revokeInvite(env: Env, code: string, now: number): Promise<boolean> {
  const done = await env.DIRECTORY.prepare("UPDATE invites SET expires_at = ?2 WHERE code = ?1 AND used_by IS NULL AND expires_at > ?2").bind(code, now).run();
  return done.meta.changes === 1;
}

export async function issueInvite(env: Env, note: string, now: number): Promise<{ code: string; expiresAt: number }> {
  const code = randomBase32(12).toUpperCase();
  const expiresAt = now + INVITE_TTL_MS;
  await env.DIRECTORY.prepare("INSERT INTO invites (code, note, created_at, expires_at) VALUES (?, ?, ?, ?)").bind(code, note.slice(0, 200), now, expiresAt).run();
  return { code, expiresAt };
}
