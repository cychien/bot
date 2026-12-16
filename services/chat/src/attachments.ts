import { FOUNDER } from "../../gateway/src/identity";

/** Where an account's bot keeps the files attached to it. The founder's stay under `att/<bot>/`, the one shape boxes
 * already running accept. */
export function attachmentKey(account: string, bot: string, name: string): string {
  return `${accountFolder(account)}${bot}/${crypto.randomUUID()}/${name}`;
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
