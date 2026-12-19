export const CLIS = ["claude", "codex"] as const;
export type Cli = typeof CLIS[number];
export type Artifact = { version: string; digest: string };
export type Release = { revision: number; box: Artifact; claude: Artifact | null; codex: Artifact | null };
export const PHASES = ["current", "downloading", "waiting", "switching", "rolled-back", "failed"] as const;
export type Phase = typeof PHASES[number];
export type Report = {
  revision: number;
  box: string;
  claude: string | null;
  codex: string | null;
  phase: Phase;
};

const version = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const commit = /^[a-f0-9]{40}$/;

function artifact(value: unknown, box: boolean): Artifact {
  const a = value as Artifact;
  if (typeof a?.version !== "string" || !(box ? commit : version).test(a.version)
    || typeof a.digest !== "string" || !(box ? /^[a-f0-9]{64}$/ : /^[a-f0-9]{128}$/).test(a.digest)) throw new Error("Invalid runtime artifact");
  return { version: a.version, digest: a.digest };
}

export function release(value: unknown): Release {
  const r = value as Release;
  if (!Number.isSafeInteger(r?.revision) || r.revision < 1) throw new Error("Invalid runtime revision");
  return {
    revision: r.revision,
    box: artifact(r.box, true),
    claude: r.claude === null ? null : artifact(r.claude, false),
    codex: r.codex === null ? null : artifact(r.codex, false),
  };
}

export function report(value: unknown): Report | null {
  const r = value as Report;
  if (!Number.isSafeInteger(r?.revision) || r.revision < 0 || !PHASES.includes(r.phase)
    || typeof r.box !== "string" || !commit.test(r.box)
    || !CLIS.every((key) => r[key] === null || (typeof r[key] === "string" && version.test(r[key])))) return null;
  return { revision: r.revision, phase: r.phase, box: r.box, claude: r.claude, codex: r.codex };
}
