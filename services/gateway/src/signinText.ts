/** Why a sign-in did not happen, in the owner's words. The chat client shows these from a reason code alone, so a link
 * can never put other words on the sign-in page. */
export const SIGN_IN_REFUSALS = {
  not_configured: "Google sign-in is not set up yet.",
  signin_expired: "That sign-in expired or was started in another browser. Sign in again.",
  google_rejected: "Google did not confirm this sign-in. Try again.",
  waitlisted: "You’re on the waitlist. We’ll email you when a place opens up.",
  invite_unknown: "That invite link is not one we sent. Check the link in your email.",
  invite_used: "That invite was already used. Each one works once.",
  invite_expired: "That invite has expired. Continue with Google to join the waitlist.",
  invite_other: "That invite is for another Google account. Continue with the one it was sent to.",
} as const;

export type SignInReason = keyof typeof SIGN_IN_REFUSALS;

export type SignInRefusal = { error: string; reason: SignInReason };

/** Where to go after signing in: a path on the client's own origin, nothing else. */
export function nextPath(value: unknown): string {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\") ? value.slice(0, 512) : "/";
}

export function signInRefusal(reason: string | null): string | null {
  return reason && Object.hasOwn(SIGN_IN_REFUSALS, reason) ? SIGN_IN_REFUSALS[reason as SignInReason] : null;
}
