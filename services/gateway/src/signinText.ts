/** Why a sign-in did not happen, in the owner's words. The chat client shows these from a reason code alone, so a link
 * can never put other words on the sign-in page. */
export const SIGN_IN_REFUSALS = {
  not_configured: "Google sign-in is not set up yet.",
  signin_expired: "That sign-in expired or was started in another browser. Sign in again.",
  google_rejected: "Google did not confirm this sign-in. Try again.",
  invite_required: "Bucky is invite-only for now. Sign in with the link from your invite.",
  invite_unknown: "That invite code is not one we issued. Check the link in your invite.",
  invite_used: "That invite was already used. Ask for a new one.",
  invite_expired: "That invite expired. Ask for a new one.",
} as const;

export type SignInReason = keyof typeof SIGN_IN_REFUSALS;

export type SignInRefusal = { error: string; reason: SignInReason };

export function signInRefusal(reason: string | null): string | null {
  return reason && Object.hasOwn(SIGN_IN_REFUSALS, reason) ? SIGN_IN_REFUSALS[reason as SignInReason] : null;
}
