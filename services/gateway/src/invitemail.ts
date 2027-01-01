import { INVITE_TTL_MS, betaRuns, claimInviteMail, settleInviteMail } from "./directory";
import type { Env } from "./env";
import { escapeHtml as e } from "./util";

const SUBJECT = "You’re invited to try Bucky";
const ABOUT = "Make bots that each work on a computer of their own.";
const KEPT = `We’ll keep your place for ${INVITE_TTL_MS / (24 * 3600_000)} days.`;
const BETA = "Plus is free for you during the beta.";
const WEB = "Open Bucky on the web";
const MAC = "Download for Mac";
const FONT = "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

/** The mail to someone let in from the waitlist. `link` opens Bucky on the web with their invite. The Mac app needs none:
 * the invite is kept for their Google account. */
export function inviteMail(to: string, link: URL, beta: boolean): { subject: string; text: string; html: string } {
  const mac = new URL("/mac", link);
  const terms = beta ? [BETA, KEPT] : [KEPT];
  const why = `You’re getting this email because you joined the waitlist at ${link.host}.`;
  const button = (href: URL, label: string, look: string) =>
    `<a href="${e(href.href)}" style="display:inline-block;margin:0 8px 10px 0;padding:11px 19px;border:1px solid;border-radius:10px;font-weight:600;text-decoration:none;${look}">${label}</a>`;
  return {
    subject: SUBJECT,
    text: `${SUBJECT}\n\n${ABOUT} Sign in with Google as ${to} to start.\n\n${WEB}:\n${link}\n\n${MAC}:\n${mac}\n\n${terms.join(" ")}\n\n${why}\n`,
    html: `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${SUBJECT}</title></head>
<body style="margin:0;background:#f4f4f4">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border:1px solid #e8e8e8;border-radius:16px"><tr><td style="padding:32px;${FONT};font-size:16px;line-height:1.5;color:#1c1c1c">
<img src="${e(new URL("/icon-192.png", link).href)}" width="48" height="48" alt="Bucky" style="display:block;border-radius:11px">
<h1 style="margin:20px 0 8px;font-size:22px;line-height:1.3;font-weight:650">${SUBJECT}</h1>
<p style="margin:0 0 24px;color:#525252;overflow-wrap:anywhere">${ABOUT} Sign in with Google as <strong style="color:#1c1c1c;font-weight:600">${e(to)}</strong> to start.</p>
${button(link, WEB, "border-color:#1c1c1c;background:#1c1c1c;color:#ffffff")}${button(mac, MAC, "border-color:#dbdbdb;background:#ffffff;color:#1c1c1c")}
<p style="margin:14px 0 0;font-size:14px;color:#6d6d6d">${terms.join("<br>")}</p>
</td></tr></table>
<p style="max-width:480px;margin:16px 0 0;${FONT};font-size:12px;line-height:1.5;color:#6d6d6d">${why}</p>
</td></tr></table>
</body>
</html>
`,
  };
}

async function send(env: Env, code: string, to: string): Promise<void> {
  const link = new URL(`/?invite=${code}`, env.APP_ORIGIN);
  await env.EMAIL.send({ from: { name: "Bucky", email: env.EMAIL_FROM }, to, ...inviteMail(to, link, await betaRuns(env)) });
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
