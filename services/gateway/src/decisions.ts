// The owner's decision on a paid call (a ticket) or a run's budget (a grant). On the gateway's approve pages the decision
// is bound into a passkey challenge, so an assertion approves exactly what the owner tapped, once; from the chat
// client's cards a tap is enough, under the session the device signed in with its passkey.
import type { Notice } from "./contract";
import type { Ledger } from "./ledger";
import { PasskeyError, type Site, assertionOptions, verifyAssertion } from "./passkey";

type Book = DurableObjectStub<Ledger>;

const CHOICES = { ticket: ["approve", "deny"], grant: ["allow", "decline"] } as const;

export type Decided = Extract<Notice, { kind: "decided" }>;

/** Why a decision cannot be taken, with the HTTP status the approve pages answer it with. */
export class DecisionError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message);
  }
}

export function decisionKind(id: string): "ticket" | "grant" | null {
  if (/^t_[A-Za-z0-9_-]+$/.test(id)) return "ticket";
  if (/^g_[A-Za-z0-9_-]+$/.test(id)) return "grant";
  return null;
}

async function waiting(book: Book, id: string): Promise<"ticket" | "grant"> {
  const kind = decisionKind(id);
  const found = kind === "ticket" ? await book.ticket(id) : kind === "grant" ? await book.grant(id) : null;
  if (!kind || !found) throw new DecisionError(`There is no request ${id}.`, 404);
  if (found.status !== "pending") throw new DecisionError(`This ${kind === "ticket" ? "request" : "grant"} is ${found.status}, not waiting for a decision.`, 409);
  return kind;
}

/** The passkey ceremony for one decision on a waiting request. */
export async function decisionOptions(book: Book, site: Site, id: string, decision: string) {
  const kind = await waiting(book, id);
  if (!(CHOICES[kind] as readonly string[]).includes(decision)) throw new DecisionError(`decision must be ${CHOICES[kind].join(" or ")}.`, 400);
  return assertionOptions(book, site, kind, id, { decision });
}

/** Verify the owner's assertion and record the decision it was made for. The caller announces the result. */
export async function decide(book: Book, site: Site, id: string, challengeId: string, response: unknown): Promise<Decided> {
  const kind = await waiting(book, id);
  const { data, passkey } = await verifyAssertion(book, site, String(challengeId), kind, id, response as never);
  const decision = (data as { decision: string }).decision;
  if (kind === "ticket") {
    const ticket = await book.decide(id, decision === "approve", `passkey ${passkey}`);
    return { kind: "decided", id, status: ticket.status as "approved" | "denied", session: ticket.session };
  }
  const grant = decision === "allow" ? await book.approveGrant(id, `passkey ${passkey}`) : await book.endGrant(id);
  if (!grant) throw new DecisionError(`There is no grant ${id}.`, 404);
  return { kind: "decided", id, status: grant.status as "active" | "ended", session: grant.session };
}

/** The owner's decision from a card in the chat client, by the device whose session sent it. The card shows the
 * request and its price; the device signed in with the owner's passkey once, so each tap needs no ceremony. */
export async function decideOnDevice(book: Book, id: string, decision: string, device: string): Promise<Decided> {
  const kind = await waiting(book, id);
  if (!(CHOICES[kind] as readonly string[]).includes(decision)) throw new DecisionError(`decision must be ${CHOICES[kind].join(" or ")}.`, 400);
  const by = `device ${device}`;
  if (kind === "ticket") {
    const ticket = await book.decide(id, decision === "approve", by);
    return { kind: "decided", id, status: ticket.status as "approved" | "denied", session: ticket.session };
  }
  const grant = decision === "allow" ? await book.approveGrant(id, by) : await book.endGrant(id);
  if (!grant) throw new DecisionError(`There is no grant ${id}.`, 404);
  return { kind: "decided", id, status: grant.status as "active" | "ended", session: grant.session };
}

export { PasskeyError };
