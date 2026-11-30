import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import type { Ledger, Passkey } from "./ledger";

type Book = DurableObjectStub<Ledger>;

const RP_NAME = "Skills gateway";

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function bytes(text: string): Uint8Array<ArrayBuffer> {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

function site(request: Request) {
  const url = new URL(request.url);
  return { origin: url.origin, rpID: url.hostname };
}

export class PasskeyError extends Error {}

export async function registrationOptions(book: Book, request: Request, email: string, name: string) {
  const existing = (await book.passkeys()) as Passkey[];
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: site(request).rpID,
    userName: email,
    userDisplayName: email,
    attestationType: "none",
    excludeCredentials: existing.map((k) => ({ id: k.id })),
    authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
  });
  const challengeId = await book.createChallenge("register", "owner", options.challenge, { name });
  return { challengeId, options };
}

export async function register(book: Book, request: Request, challengeId: string, response: RegistrationResponseJSON): Promise<string> {
  const challenge = await book.takeChallenge(challengeId, "register", "owner");
  if (!challenge) throw new PasskeyError("This registration expired; start it again.");
  const { origin, rpID } = site(request);
  const result = await verifyRegistrationResponse({
    response,
    expectedChallenge: challenge.challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
  });
  if (!result.verified) throw new PasskeyError("The passkey could not be verified.");
  const { credential } = result.registrationInfo;
  const name = String((JSON.parse(challenge.data) as { name?: string }).name || "passkey").slice(0, 64);
  await book.addPasskey({
    id: credential.id,
    public_key: base64url(credential.publicKey),
    counter: credential.counter,
    transports: (credential.transports ?? []).join(","),
    name,
  });
  return name;
}

export async function assertionOptions(book: Book, request: Request, purpose: string, subject: string, data: unknown = {}) {
  const keys = (await book.passkeys()) as Passkey[];
  if (!keys.length) throw new PasskeyError("No passkey is registered yet. Register one on the admin page first.");
  const options = await generateAuthenticationOptions({
    rpID: site(request).rpID,
    userVerification: "required",
    allowCredentials: keys.map((k) => ({ id: k.id, transports: k.transports ? k.transports.split(",") : undefined })),
  });
  const challengeId = await book.createChallenge(purpose, subject, options.challenge, data);
  return { challengeId, options };
}

export async function verifyAssertion(
  book: Book,
  request: Request,
  challengeId: string,
  purpose: string,
  subject: string,
  response: AuthenticationResponseJSON,
): Promise<{ data: unknown; passkey: string }> {
  const challenge = await book.takeChallenge(challengeId, purpose, subject);
  if (!challenge) throw new PasskeyError("This approval expired or was already used; reload the page and try again.");
  const key = ((await book.passkeys()) as Passkey[]).find((k) => k.id === response.id);
  if (!key) throw new PasskeyError("That passkey is not registered with this gateway.");
  const { origin, rpID } = site(request);
  const result = await verifyAuthenticationResponse({
    response,
    expectedChallenge: challenge.challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    credential: { id: key.id, publicKey: bytes(key.public_key), counter: key.counter, transports: key.transports ? (key.transports.split(",") as never) : undefined },
    requireUserVerification: true,
  });
  if (!result.verified || !result.authenticationInfo.userVerified) throw new PasskeyError("The passkey did not verify you.");
  await book.setPasskeyCounter(key.id, result.authenticationInfo.newCounter);
  return { data: JSON.parse(challenge.data), passkey: key.name };
}
