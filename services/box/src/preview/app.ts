// `.preview/app.json` version 2, and its only parser. The text is read from the owner's side (a commit of the clone, or
// make-preview's tree), never from the exported copy under /srv/preview, which the preview can rewrite.

import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TARGET } from "./names.ts";

export const VERSION = 2;
export const CONTRACT_PATH = ".preview/app.json";
export const MAX_TARGETS = 4;
export const RESERVED_ENV = /^(?:PATH|HOME|PORT|PREVIEW|PREVIEW_.*)$/;

export class ContractError extends Error {}

export type EnvValue = { kind: "value"; value: string } | { kind: "test-key"; key: string } | { kind: "off" };

export interface Scenario {
  name: string;
  path: string;
}

export interface Boot {
  prepare: string | null;
  seed: string | null;
  serve: string;
}

export interface Target {
  name: string;
  dir: string;
  install: string | null;
  boot: Boot;
  healthPath: string;
  signInPath: string | null;
  environment: readonly (readonly [name: string, value: EnvValue])[];
  scenarios: readonly Scenario[];
  landingScenario: string | null;
}

export interface AppContract {
  targets: readonly [Target, ...Target[]];
}

export type TreeSource =
  | { kind: "commit"; repoDir: string; head: string }
  | { kind: "tree"; dir: string; head: string };

export function parseApp(text: string): AppContract {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ContractError(`${CONTRACT_PATH} is not JSON: ${(error as Error).message}`);
  }
  const top = object(raw, CONTRACT_PATH, ["version", "targets"]);
  if (top.version !== VERSION) {
    throw new ContractError(`${CONTRACT_PATH} says version ${JSON.stringify(top.version)}; this runtime reads version ${VERSION} (run make-preview to move it)`);
  }
  if (!Array.isArray(top.targets) || top.targets.length < 1 || top.targets.length > MAX_TARGETS) {
    throw new ContractError(`targets must list 1 to ${MAX_TARGETS} targets`);
  }
  const targets = top.targets.map((value, index) => target(value, `targets[${index}]`));
  const names = targets.map((t) => t.name);
  const twice = names.find((name, index) => names.indexOf(name) !== index);
  if (twice) throw new ContractError(`targets name ${twice} twice`);
  return { targets: targets as [Target, ...Target[]] };
}

const TARGET_KEYS = ["name", "dir", "install", "boot", "health_path", "sign_in_path", "environment", "scenarios", "landing_scenario"];
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

function target(value: unknown, at: string): Target {
  const t = object(value, at, TARGET_KEYS);
  const name = text(t.name, `${at}.name`);
  if (!TARGET.test(name)) throw new ContractError(`${at}.name must be 1 to 16 lowercase letters, digits, and single dashes, starting with a letter`);
  const boot = object(t.boot, `${at}.boot`, ["prepare", "seed", "serve"]);
  const scenarios = t.scenarios === undefined ? [] : list(t.scenarios, `${at}.scenarios`).map((s, i) => scenario(s, `${at}.scenarios[${i}]`));
  const landing = optionalText(t.landing_scenario, `${at}.landing_scenario`);
  if (landing !== null && !scenarios.some((s) => s.name === landing)) {
    throw new ContractError(`${at}.landing_scenario names ${landing}, which ${at}.scenarios does not declare`);
  }
  return {
    name,
    dir: t.dir === undefined ? "." : relativeDir(t.dir, `${at}.dir`),
    install: command(t.install, `${at}.install`),
    boot: { prepare: command(boot.prepare, `${at}.boot.prepare`), seed: command(boot.seed, `${at}.boot.seed`), serve: requiredCommand(boot.serve, `${at}.boot.serve`) },
    healthPath: t.health_path === undefined ? "/" : pagePath(t.health_path, `${at}.health_path`),
    signInPath: t.sign_in_path === undefined || t.sign_in_path === null ? null : pagePath(t.sign_in_path, `${at}.sign_in_path`),
    environment: t.environment === undefined ? [] : environment(t.environment, `${at}.environment`),
    scenarios,
    landingScenario: landing,
  };
}

function scenario(value: unknown, at: string): Scenario {
  const s = object(value, at, ["name", "path"]);
  return { name: text(s.name, `${at}.name`), path: pagePath(s.path, `${at}.path`) };
}

function environment(value: unknown, at: string): [string, EnvValue][] {
  const entries = Object.entries(object(value, at, null));
  return entries.map(([name, v]) => {
    if (!ENV_NAME.test(name) || RESERVED_ENV.test(name)) {
      throw new ContractError(`${at}.${name}: a name must be uppercase letters, digits, and _, and not PATH, HOME, PORT, or PREVIEW*`);
    }
    const shape = object(v, `${at}.${name}`, ["value", "test_key", "off"]);
    const keys = Object.keys(shape);
    if (keys.length !== 1) throw new ContractError(`${at}.${name} must be exactly one of {"value"}, {"test_key"}, {"off": true}`);
    if (keys[0] === "value") return [name, { kind: "value", value: text(shape.value, `${at}.${name}.value`, true) }];
    if (keys[0] === "test_key") {
      const key = text(shape.test_key, `${at}.${name}.test_key`);
      if (!ENV_NAME.test(key)) throw new ContractError(`${at}.${name}.test_key must be a variable name`);
      return [name, { kind: "test-key", key }];
    }
    if (shape.off !== true) throw new ContractError(`${at}.${name}.off must be true`);
    return [name, { kind: "off" }];
  });
}

function object(value: unknown, at: string, keys: readonly string[] | null): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ContractError(`${at} must be an object`);
  const found = value as Record<string, unknown>;
  const unknown = keys === null ? undefined : Object.keys(found).find((key) => !keys.includes(key));
  if (unknown !== undefined) throw new ContractError(`${at} has a key this runtime does not read: ${unknown}`);
  return found;
}

function list(value: unknown, at: string): unknown[] {
  if (!Array.isArray(value)) throw new ContractError(`${at} must be a list`);
  return value;
}

function text(value: unknown, at: string, empty = false): string {
  if (typeof value !== "string" || (!empty && value === "")) throw new ContractError(`${at} must be ${empty ? "a" : "a non-empty"} string`);
  return value;
}

function optionalText(value: unknown, at: string): string | null {
  return value === undefined || value === null ? null : text(value, at);
}

function command(value: unknown, at: string): string | null {
  return value === undefined || value === null ? null : requiredCommand(value, at);
}

function requiredCommand(value: unknown, at: string): string {
  const found = text(value, at);
  if (found.length > 1024 || CONTROL.test(found)) throw new ContractError(`${at} must be one line of at most 1024 characters`);
  return found;
}

function relativeDir(value: unknown, at: string): string {
  const dir = text(value, at);
  const parts = dir.split("/");
  if (dir.startsWith("/") || dir.includes("\\") || parts.some((part) => part === "" || part === "..") || CONTROL.test(dir)) {
    throw new ContractError(`${at} must be a relative path inside the repository, such as "." or "apps/web"`);
  }
  return dir;
}

function pagePath(value: unknown, at: string): string {
  const path = text(value, at);
  const segments = path.split(/[?#]/)[0]!.split("/").slice(1);
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\") || CONTROL.test(path) || segments.some((s) => s === "." || s === "..")) {
    throw new ContractError(`${at} must be a path on the app starting with one /, such as "/" or "/pricing"`);
  }
  return path;
}

export function readApp(source: TreeSource): AppContract {
  if (source.kind === "commit") {
    const shown = spawnSync("git", ["-C", source.repoDir, "show", `${source.head}:${CONTRACT_PATH}`], { encoding: "utf8" });
    if (shown.status !== 0) throw new ContractError(`${source.head.slice(0, 12)} has no ${CONTRACT_PATH}: run make-preview first`);
    return parseApp(shown.stdout);
  }
  const path = join(source.dir, CONTRACT_PATH);
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    throw new ContractError(`${source.dir} has no ${CONTRACT_PATH}`);
  }
  if (!stat.isFile()) throw new ContractError(`${path} must be a regular file`);
  return parseApp(readFileSync(path, "utf8"));
}

export function resolveEnvironment(target: Target, testValues: ReadonlyMap<string, string>): { env: Record<string, string>; waiting: string[] } {
  const env: Record<string, string> = {};
  const waiting: string[] = [];
  for (const [name, value] of target.environment) {
    if (value.kind === "value") env[name] = value.value;
    else if (value.kind === "test-key") {
      const found = testValues.get(value.key);
      if (found === undefined) waiting.push(value.key);
      else env[name] = found;
    }
  }
  return { env, waiting };
}

const LIVE_KEY = /(?:^|[^a-z])(?:sk|rk|pk)_live_/i;

export function readTestValues(path: string): ReadonlyMap<string, string> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw new ContractError(`${path}: ${(error as Error).message}`);
  }
  const values = object(raw, path, null);
  const found = new Map<string, string>();
  for (const [key, value] of Object.entries(values)) {
    if (!ENV_NAME.test(key) || typeof value !== "string") throw new ContractError(`${path}: ${key} must be a variable name with a string value`);
    if (LIVE_KEY.test(value)) throw new ContractError(`${path}: ${key} holds a live key; a preview takes test keys only`);
    found.set(key, value);
  }
  return found;
}

export function landingPath(target: Target): string {
  return target.scenarios.find((s) => s.name === target.landingScenario)?.path ?? "/";
}
