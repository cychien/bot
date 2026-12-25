import { INVITE_TTL_MS, betaRuns, claimInviteMail, settleInviteMail } from "./directory";
import type { Env } from "./env";
import { escapeHtml as e } from "./util";

const SUBJECT = "Your place in Bucky is ready";
const KEPT = `We’ll keep your place for ${INVITE_TTL_MS / (24 * 3600_000)} days.`;
const BETA = "Plus is free for you during the beta.";
const FONT = "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

/** The mail to someone let in from the waitlist. */
export function placeReady(to: string, link: URL, beta: boolean): { subject: string; text: string; html: string } {
  const why = `You’re getting this email because you joined the waitlist at ${link.host}.`;
  return {
    subject: SUBJECT,
    text: `${SUBJECT}\n\nContinue with the Google account ${to} to make your first bot:\n\n${link}\n\n${beta ? `${BETA} ` : ""}${KEPT}\n\n${why}\n`,
    html: `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${SUBJECT}</title></head>
<body style="margin:0;background:#f8f8f9">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f8f8f9"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border:1px solid #ececef;border-radius:16px"><tr><td style="padding:32px;${FONT};font-size:16px;line-height:1.5;color:#1d1d1f">
<img src="${e(new URL("/icon-192.png", link).href)}" width="48" height="48" alt="Bucky" style="display:block">
<h1 style="margin:20px 0 8px;font-size:22px;line-height:1.3;font-weight:650">${SUBJECT}</h1>
<p style="margin:0 0 24px;color:#58585c;overflow-wrap:anywhere">Continue with the Google account <strong style="color:#1d1d1f;font-weight:600">${e(to)}</strong> to make your first bot.</p>
<table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="border-radius:10px;background:#1d1d1f"><a href="${e(link.href)}" style="display:inline-block;padding:12px 20px;color:#ffffff;font-weight:600;text-decoration:none">Open Bucky</a></td></tr></table>
<p style="margin:24px 0 0;font-size:14px;color:#737377">${beta ? `${BETA} ` : ""}${KEPT}</p>
</td></tr></table>
<p style="max-width:480px;margin:16px 0 0;${FONT};font-size:12px;line-height:1.5;color:#737377">${why}</p>
</td></tr></table>
</body>
</html>
`,
  };
}

async function send(env: Env, code: string, to: string): Promise<void> {
  const link = new URL(`/?invite=${code}`, env.APP_ORIGIN);
  await env.EMAIL.send({ from: { name: "Bucky", email: env.EMAIL_FROM }, to, ...placeReady(to, link, await betaRuns(env)) });
}

function reason(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return "code" in error ? `${error.message} (${error.code})` : error.message;
}

/** Mails whoever an invite is kept for, and keeps on the invite how that went. False only when the mail did not go out:
 * the invite stays good, and the owner can send it again. */
export async function mailInvite(env: Env, code: string, seen: number | null, now: number): Promise<boolean> {
  const to = await claimInviteMail(env, code, seen, now);
  if (to === null) return true;
  const problem = await send(env, code, to).then(() => null, reason);
  console.log(JSON.stringify({ "event.name": "gateway.invite_mailed", "gateway.invite": code, ok: problem === null }));
  await settleInviteMail(env, code, now, problem ?? "sent");
  return problem === null;
}
