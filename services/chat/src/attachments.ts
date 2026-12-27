import { FOUNDER } from "../../gateway/src/identity";

export const HAS_ATTACHMENTS = "attachments IS NOT NULL AND attachments != '[]'";
export const SHARED_ATTACHMENTS = `(task IS NOT NULL OR (turn GLOB 'd:*' AND role = 'owner')) AND ${HAS_ATTACHMENTS}`;

/** Where an account's bot keeps the files attached to it. The founder's stay under `att/<bot>/`, the one shape boxes
 * already running accept. */
export function attachmentKey(account: string, bot: string, name: string, id: string = crypto.randomUUID()): string {
  return `${accountFolder(account)}${bot}/${id}/${name}`;
}

export function attachmentName(value: string): string {
  return value.replace(/[/\\\u0000-\u001f\u007f]/g, "_").slice(0, 120).replace(/[\ud800-\udfff]/gu, "\ufffd");
}

export function isBotAttachment(key: string, account: string, bot: string): boolean {
  return key.startsWith(`${accountFolder(account)}${bot}/`);
}

export function isAccountAttachment(key: string, account: string): boolean {
  return key.startsWith(accountFolder(account));
}

function accountFolder(account: string): string {
  return account === FOUNDER ? "att/" : `files/${account}/`;
}
