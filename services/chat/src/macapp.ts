// What the Bucky app for the Mac (apps/mac) offers the page it shows, as `window.bucky`. The page is always the newest
// one and the app may be an old one, so whatever is added here later is optional.
import type { Lent } from "./wire.ts";

export interface MacApp {
  readonly version: string;
  state(): Promise<MacState>;
  /** Tells every change of the state, until the returned function is called. */
  onState(heard: (state: MacState) => void): () => void;
  /** The owner's own answer to whether their bots may use this from their computer. */
  lend(what: Lent, on: boolean): Promise<void>;
  openAtLogin(on: boolean): Promise<void>;
  /** Signs in in the owner's own browser, where Google lets them. Gives what the gateway takes for a session. */
  signIn(): Promise<{ code: string; verifier: string }>;
  /** Tells a path of the page that the owner asked for outside it, as with a notice or the app's menu. */
  onOpen(heard: (path: string) => void): () => void;
  /** Brings the Chrome that a bot has on this computer before everything else. */
  showChrome?(bot: string): Promise<void>;
}

export interface MacState {
  /** This computer's id for the Desk. */
  id: string;
  name: string;
  lends: Lent[];
  /** Whether the owner was asked about their connection. */
  asked: boolean;
  /** Why the bots cannot use the connection for now: there is none, or it is a phone's. */
  resting: "offline" | "metered" | null;
  /** What the bots used of the connection today. */
  today: { bytes: number; sites: { site: string; bytes: number }[] };
  opensAtLogin: boolean;
  /** Whether Google Chrome is on this computer, and the bots that have one of their own here. */
  chrome?: { installed: boolean; bots: { id: string; name: string; open: boolean }[] };
}
