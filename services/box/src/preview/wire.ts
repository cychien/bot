// What `skit preview` prints: one JSON line on stdout per call. This is the whole interface land has to the runtime, and
// land's preview_runtime.py is its only other reader, held equal by a fixture both suites parse.

export const EXIT = { ok: 0, failed: 1, usage: 2, unavailable: 3 } as const;

export type FailedStage = "contract" | "export" | "install" | "boot" | "health" | "browser";

export interface UpTarget {
  name: string;
  service: string;
  url: string;
  /** Test keys with no value on this Sprite: their services ran switched off. */
  waiting: string[];
  /** False on a Sprite without SPRITE_TOKEN: the URL then asks for the org's sign-in. */
  public: boolean;
}

/** `url` is the first target's, as spec.md prints it. */
export interface UpOk {
  head: string;
  url: string;
  ready_ms: number;
  targets: UpTarget[];
}

/** Exit 1. `log` is for the terminal that ran the command: it may hold a test value, so it is never posted. */
export interface Failed {
  failed: { stage: FailedStage; target: string | null; summary: string; log: string[] };
}

/** Exit 3: this machine cannot serve a preview (no box config, no sprite-env, no `preview` user). */
export interface Unavailable {
  unavailable: string;
}

/** `shoot`'s stdin: the shots land asks for and whose session they carry. */
export interface ShootRequest {
  session: "reviewer" | "signed-out";
  shots: { target: string | null; path: string; selector: string | null }[];
}

/** `file` is a PNG under ~/.agents/preview/shots, written by the sprite side from the jailed browser's frames. */
export interface ShotOk {
  name: string;
  path: string;
  file: string;
}

/** Every page the shoot opened: the named shots and each target's smoke pages; a page that failed is in `failures`. */
export interface ShootOk {
  head: string;
  landing_url: string;
  named: ShotOk[];
  smoke: ShotOk[];
  failures: string[];
}

export interface DownOk {
  down: { service: string; pr: number }[];
}

export interface StatusRow {
  service: string;
  repo: string | null;
  pr: number;
  target: string | null;
  head: string | null;
  url: string;
  public: boolean;
  /** Asked of the port now: it answers its health path with `head`'s revision. */
  ready: boolean;
}

export interface StatusOk {
  sprite: string;
  previews: StatusRow[];
}
