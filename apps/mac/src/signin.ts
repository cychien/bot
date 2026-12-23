import { createHash, randomBytes } from "node:crypto";

/** Google signs nobody in inside an app, so the owner's own browser does it and hands a code back by a `bucky:` link. The
 * code is worth nothing without the secret, which stays here: any program could have taken the link. */
export class BrowserSignIn {
  private readonly open: (url: string) => void;
  private readonly origin: string;
  private pending: { verifier: string; done: (signedIn: { code: string; verifier: string }) => void } | null = null;

  constructor(origin: string, open: (url: string) => void) {
    this.origin = origin;
    this.open = open;
  }

  /** A new try takes the place of the one before, which then never ends. */
  begin(): Promise<{ code: string; verifier: string }> {
    const verifier = randomBytes(32).toString("hex");
    this.open(`${this.origin}/open-app?challenge=${createHash("sha256").update(verifier).digest("hex")}`);
    return new Promise((done) => (this.pending = { verifier, done }));
  }

  /** Whether the link was this sign-in's. */
  came(link: string): boolean {
    const url = URL.canParse(link) ? new URL(link) : null;
    const code = url?.protocol === "bucky:" && url.host === "signed-in" ? url.searchParams.get("code") : null;
    if (!code || !this.pending) return false;
    const { verifier, done } = this.pending;
    this.pending = null;
    done({ code, verifier });
    return true;
  }
}
