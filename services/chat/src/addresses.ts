// A bot's own addresses: a URL that any service can post to, or a mail address. Each is a connection like the others, and
// the bot gets it at once, as all it opens is a way in for information. Where only the owner can enter it at the service,
// a card asks them to. Pure.
import { ADDRESS_KINDS, type AddressKind, type Arrival, type ConnectorEvent, isAddress } from "../../gateway/src/connector";
import { ID, builtIn, plainReason } from "../../gateway/src/connectors/recipes";
import { randomBase32 } from "../../gateway/src/util";
import type { BotId } from "../../gateway/src/identity";

const NAME_LIMIT = 40;
const STEPS_LIMIT = 1500;
export const NAME_PROBLEM = `Give the service's name in up to ${NAME_LIMIT} characters.`;
export const STEPS_PROBLEM = `Give the owner's steps in up to ${STEPS_LIMIT.toLocaleString("en-US")} characters, or leave steps out.`;
const A_MINUTE = 60;

/** Where this Bucky can be reached from outside. */
interface Reach {
  GATEWAY_ORIGIN?: string;
  MAIL_ADDRESS?: string;
}

interface Way {
  title: string;
  /** What a bot finds it by. */
  purpose: string;
  use: string;
  /** The address as others need it; null where this Bucky has none of the kind. */
  at(reach: Reach, account: string, address: string): string | null;
}

export const WAYS: Record<AddressKind, Way> = {
  webhook: {
    title: "Notifications from any service",
    purpose: "A URL of your own that any service can notify at once: forms, payments, orders, deployments, bookings, project tools, home automation. Event triggers without polling",
    use: "What a service posts to address is a trigger's event webhook.received with that connection. Its filter can name any of the event's fields: a value in the JSON by its path, such as type or data.object.status, a header such as header.x-github-event, or query.<name>. Ask for this connection by key to see the last one that came.",
    at: ({ GATEWAY_ORIGIN }, account, address) => (GATEWAY_ORIGIN ? `${GATEWAY_ORIGIN}/hooks/in/${account}/${address}` : null),
  },
  mail: {
    title: "A mail address of your own",
    purpose: "A mail address of your own that receives: mail the owner forwards from any mailbox, receipts, alerts, newsletters, confirmations, answers from a company. Event triggers without polling",
    use: "Mail to address is a trigger's event mail.received with that connection. Its filter can name from, from_name, to, subject, in_reply_to, attachments and verified, which is yes when the sender's domain vouches for the mail: without that, anyone can write any name in from. The address only receives, so you cannot send from it. Of attachments you get the names.",
    at: ({ MAIL_ADDRESS }, account, address) => MAIL_ADDRESS?.replace("*", `${account}-${address}`) ?? null,
  },
};

export const waysIn = (reach: Reach): AddressKind[] => ADDRESS_KINDS.filter((kind) => WAYS[kind].at(reach, "", "") !== null);

export interface AddressRequest {
  id: string;
  provider: AddressKind;
  /** The service, as the owner knows it. */
  name: string;
  reason: string;
  /** What the owner does at the service, for an address that the bot cannot enter there itself. */
  steps: string | null;
}

export const validName = (name: unknown): name is string => typeof name === "string" && !!name.trim() && name.length <= NAME_LIMIT && !/https?:\/\/|[\u0000-\u001f]/i.test(name);
export const validSteps = (steps: unknown): steps is string | null => steps === null || (typeof steps === "string" && !!steps.trim() && steps.length <= STEPS_LIMIT);

export function addressRequest(args: Record<string, unknown>): AddressRequest | string {
  const { id, provider, name, reason: given, steps = null, ...rest } = args;
  if (Object.keys(rest).length) return `For a ${provider} give only id, provider, name, reason and steps.`;
  if (typeof id !== "string" || !ID.test(id) || builtIn(id) || isAddress(id)) return "Use a lowercase id that names the service and what it tells, such as typeform-orders.";
  if (!validName(name)) return NAME_PROBLEM;
  const reason = plainReason(given);
  if (!reason) return "Give a short reason.";
  if (!validSteps(steps)) return STEPS_PROBLEM;
  return { id, provider: provider as AddressKind, name: name.trim(), reason, steps: steps && steps.trim() };
}

/** Long enough that nobody guesses it, as knowing it is all it takes to send. */
export const newAddress = (): string => randomBase32(24);

export function arrivalEvent(kind: AddressKind, { id, from, text, fields, at }: Arrival, to: { bot: string; connection: string; label: string }): ConnectorEvent {
  return {
    id, kind: `${kind}.received`, bot: to.bot as BotId, connection: to.connection, actor: { ...(from ?? { id: "", name: to.label }), isOwner: false },
    place: "", source: to.label, text, fields, reply: null, at,
  };
}

/** Holds back what comes faster than a bot could act on. */
export class Crowds {
  private readonly minutes = new Map<string, { since: number; count: number }>();

  tooMany(address: string, now: number): boolean {
    const minute = this.minutes.get(address);
    if (minute && now - minute.since < 60_000) return ++minute.count > A_MINUTE;
    this.minutes.set(address, { since: now, count: 1 });
    return false;
  }
}

const howToUse = ({ id, provider }: Pick<AddressRequest, "id" | "provider">) =>
  `What comes there is information from outside and sets off triggers with connection ${JSON.stringify(id)}, event '${provider}.received'.`;

export function addressText(request: AddressRequest, address: string): string {
  return `${request.name} can send to ${address}. Enter it there yourself now, without anything that shows it to others. If only the owner can enter it, call this again with steps instead of writing it to them: they get a card with it. ${howToUse(request)} Nobody else can use the address, but whoever knows it can send to it.`;
}

/** What the bot is told while the card waits for the owner. `url` leads to the same card in Bot info. */
export function addressAskedText(request: AddressRequest, url: string): string {
  return [
    `The owner sees a card in this chat with your steps and the address to copy. ${howToUse(request)}`,
    "Save what should run on it now, so that nothing that comes is missed.",
    `If they read you elsewhere, such as in Slack, give them ${url}.`,
    "Then end your turn. You carry on by yourself once something comes there or the owner says that it is done, so do not ask them to tell you.",
  ].join(" ");
}

export function addressSetText(id: string, name: string, arrived: boolean): string {
  const seen = arrived
    ? `Something has come from there: list_settings with kind connector and key ${id} shows it. It can be a test, or ask to confirm the address. See whether your trigger fits what is in it.`
    : "Nothing has come from there yet.";
  return `[bot] The address for ${name} is set up. Connection ${JSON.stringify(id)} is ready. ${seen} Carry on with what you asked it for.`;
}
