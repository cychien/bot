// The one place a preview's service name, URL, and paths are built: no string a pull request wrote names what is created or removed.

export const LABEL_MAX = 63;
export const ROOT = "/srv/preview";
export const TARGET = /^(?=.{1,16}$)[a-z](?:-?[a-z0-9])*$/;
export const HEAD = /^[0-9a-f]{40}$/;
const SERVICE = /^([a-z0-9](?:-?[a-z0-9])*)-pr-([1-9][0-9]{0,9})(?:-((?=.{1,16}$)[a-z](?:-?[a-z0-9])*))?$/;
const DRAFT = /^draft-[0-9a-f]{12}$/;

declare const serviceBrand: unique symbol;
export type ServiceName = string & { readonly [serviceBrand]: true };

export class NameError extends Error {}

export interface Host {
  sprite: string;
  org: string;
}

export function hostOf(boxUrl: URL): Host {
  const parts = boxUrl.hostname.split(".")[0]!.split("--");
  if (parts.length !== 4 || parts[2] !== "default" || !boxUrl.hostname.endsWith(".sprites.app")) {
    throw new NameError(`${boxUrl.hostname} is not a Sprite service URL`);
  }
  return { sprite: parts[1]!, org: parts[3]! };
}

export function serviceNames(repo: string, pr: number, targets: readonly string[], host: Host): ServiceName[] {
  const suffixes = [`-pr-${pr}`, ...targets.slice(1).map((target) => `-pr-${pr}-${target}`)];
  const tail = `--${host.sprite}--default--${host.org}`;
  const longest = Math.max(...suffixes.map((suffix) => suffix.length));
  let key = repoKey(repo);
  while (key && key.length + longest + tail.length > LABEL_MAX) key = trimDashes(key.slice(0, -1));
  if (!key) {
    throw new NameError(`${repo}-pr-${pr}${tail} cannot fit the ${LABEL_MAX} characters of a host label, even with the repository's name cut`);
  }
  return suffixes.map((suffix) => `${key}${suffix}` as ServiceName);
}

/** The repository's name as a host label part: lowercase letters, digits, and single dashes. */
export function repoKey(repo: string): string {
  return trimDashes(repo.toLowerCase().replace(/[^a-z0-9]+/g, "-"));
}

function trimDashes(text: string): string {
  return text.replace(/^-+|-+$/g, "");
}

export function serviceUrl(service: ServiceName, host: Host): URL {
  return new URL(`https://${service}--${host.sprite}--default--${host.org}.sprites.app/`);
}

export function draftService(key: string, host: Host): ServiceName {
  const name = `draft-${key}`;
  if (!DRAFT.test(name) || `${name}--${host.sprite}--default--${host.org}`.length > LABEL_MAX) {
    throw new NameError("Invalid draft preview name for this Sprite.");
  }
  return name as ServiceName;
}

export function parseService(name: string): { service: ServiceName; key: string; pr: number | null; target: string | null } | null {
  if (DRAFT.test(name)) return { service: name as ServiceName, key: name.slice(6), pr: null, target: null };
  const found = SERVICE.exec(name);
  return found ? { service: name as ServiceName, key: found[1]!, pr: Number(found[2]), target: found[3] ?? null } : null;
}

export function serviceDir(service: ServiceName): string {
  return `${ROOT}/${service}`;
}

export function treeDir(service: ServiceName, head: string): string {
  if (!HEAD.test(head)) throw new NameError(`${head} is not a commit id`);
  return `${ROOT}/${service}/${head}`;
}
