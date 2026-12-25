// The preview runtime's operations. Each is idempotent: it reads what is there (state, registered services, the port's
// own answer) and moves it to what was asked, so a rerun or a crash halfway ends in the same place.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { ContractError, landingPath, readApp, readTestValues, resolveEnvironment, type AppContract, type Target, type TreeSource } from "./app.ts";
import { ConfigError, spriteIdentity } from "../config.ts";
import { freshFetch } from "../freshfetch.ts";
import { Jail, JAIL_FAILED, SPEC_VERSION, type ServeSpec, type ServiceTask, type Visit } from "./jail.ts";
import { draftService, hostOf, LABEL_MAX, NameError, parseService, repoKey, serviceNames, serviceUrl, type Host, type ServiceName } from "./names.ts";
import { Platform, runFile, type Registered } from "./platform.ts";
import { type PreviewState, StateDir } from "./state.ts";
import type { DownOk, Failed, FailedStage, ShootOk, ShootRequest, ShotOk, StatusOk, StatusRow, UpOk, UpTarget } from "./wire.ts";
import { MAX_PNG_BYTES, type ShotFrame } from "./shoot.ts";

export const HEALTH_S = 180;
export const HEALTH_EVERY_MS = 1000;
export const INSPECT_EVERY_MS = 5000;
export const DRAFT_LIFETIME_MS = 24 * 60 * 60_000;

/** This machine cannot serve a preview; the message says what is missing. */
export class Unavailable extends Error {}

export type UpRequest = {
  repoDir: string;
  contract?: AppContract;
  source: TreeSource;
} & (
  | { pr: number; slug?: string; only: string | null }
  /** `page` is where a draft's link goes, through a sign-in route where the app has one. */
  | { pr: null; draft: string; page: string; slug?: never; only: string; checkLink?: (link: string) => Promise<void> }
);

export interface Probe {
  status: number;
  revision: string | null;
}

export interface Deps {
  host: Host;
  state: StateDir;
  jail: Jail;
  platform: Platform;
  /** `<repo>.json` per repository: a pull request names test keys of its own repository only. */
  testValuesDir: string;
  /** GET http://127.0.0.1:<port><path>, or null when nothing accepts. */
  probe: (port: number, path: string) => Promise<Probe | null>;
  /** The head's tree as a tar stream: `git archive`, or the tree folder for make-preview's proof. */
  archive: (source: TreeSource) => Readable;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export interface Have {
  service: ServiceName;
  state: PreviewState;
}

/** Which of a pull request's services a head keeps and which it leaves behind (a target renamed or dropped, or a
 * repository key that a longer target name cut shorter). Pure. */
export function upPlan(names: readonly ServiceName[], have: readonly Have[], head: string): { boot: ServiceName[]; live: ServiceName[]; drop: ServiceName[] } {
  const live = names.filter((name) => have.some((h) => h.service === name && h.state.head === head));
  return {
    live,
    boot: names.filter((name) => !live.includes(name)),
    drop: have.map((h) => h.service).filter((name) => !names.includes(name)),
  };
}

/** Every trace of the repository's previews whose pull request is not kept: a service with state, and a registered
 * preview service with no state whose name carries the repository's key, or a key cut from it when the host label
 * forced a cut. A key another repository's state holds is never this one's. Pure. */
export function sweepPlan(repo: string, keep: ReadonlySet<number>, have: readonly Have[], registered: readonly Registered[], isPreview: (argv: readonly string[]) => boolean, host: Host): ServiceName[] {
  const fromState = have.filter((h) => h.state.pr !== null && !h.state.slug && h.state.repo === repo && !keep.has(h.state.pr)).map((h) => h.service);
  const known = new Set(have.map((h) => h.service as string));
  const claimed = new Set(have.filter((h) => h.state.pr !== null && h.state.repo !== repo).map((h) => parseService(h.service)!.key));
  const key = repoKey(repo);
  const tail = `--${host.sprite}--default--${host.org}`.length;
  // A cut keeps as much of the key as the longest target name allows, and drops at most one trailing dash.
  const shortestCut = (pr: number) => LABEL_MAX - tail - `-pr-${pr}-`.length - 16 - 1;
  const ours = (found: string, pr: number) => found === key || (key.startsWith(found) && found.length >= shortestCut(pr) && key.length > found.length);
  const orphans = registered.flatMap((r) => {
    const parsed = parseService(r.name);
    if (!parsed || parsed.pr === null || known.has(r.name) || !isPreview(r.argv) || keep.has(parsed.pr) || claimed.has(parsed.key)) return [];
    return ours(parsed.key, parsed.pr) ? [parsed.service] : [];
  });
  return [...new Set([...fromState, ...orphans])].sort();
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Where a visit to `path` starts: through the target's sign-in route for the reviewer, which redirects to `next`. */
export function entryUrl(origin: string, target: Target, path: string, session: ShootRequest["session"]): string {
  if (session === "reviewer" && target.signInPath !== null) {
    return `${origin}${target.signInPath}?next=${encodeURIComponent(path).replace(/%2F/g, "/")}`;
  }
  return origin + path;
}

/** The pages a shoot opens: each target's root and scenarios as smoke pages, then the request's named shots; and the
 * page the owner's link opens. Pure. */
export function visitsFor(live: readonly { target: Target; origin: string }[], request: ShootRequest): { visits: Visit[]; landing: string } {
  const visits: Visit[] = [];
  for (const { target, origin } of live) {
    for (const [name, path] of [["/", "/"], ...target.scenarios.map((s) => [s.name, s.path])] as [string, string][]) {
      visits.push({ group: "smoke", name: `${target.name} ${name}`, origin, path, url: entryUrl(origin, target, path, "reviewer"), selector: null, fullPage: false, stays: false, viaSignIn: target.signInPath !== null });
    }
  }
  const named = request.shots.map((shot) => {
    const found = shot.target === null ? live[0]! : live.find((l) => l.target.name === shot.target)!;
    return { shot, found };
  });
  for (const { shot, found } of named) {
    visits.push({
      group: "named",
      name: shot.target ? `${found.target.name}:${shot.path}` : shot.path,
      origin: found.origin,
      path: shot.path,
      url: entryUrl(found.origin, found.target, shot.path, request.session),
      selector: shot.selector,
      fullPage: shot.selector === null,
      stays: true,
      viaSignIn: request.session === "reviewer" && found.target.signInPath !== null,
    });
  }
  const first = named[0];
  const landing = first
    ? entryUrl(first.found.origin, first.found.target, first.shot.path, request.session)
    : entryUrl(live[0]!.origin, live[0]!.target, landingPath(live[0]!.target), request.session);
  return { visits, landing };
}

interface Booted {
  answer: UpTarget;
  started: { previous: ServeSpec | null; port: number } | null;
}

function failed(stage: FailedStage, target: string | null, summary: string, log: string[] = []): Failed {
  return { failed: { stage, target, summary, log } };
}

export class PreviewRuntime {
  private readonly deps: Deps;

  constructor(deps: Deps) {
    this.deps = deps;
  }

  async up(request: UpRequest): Promise<UpOk | Failed> {
    const began = this.deps.now();
    if (request.pr === null && !this.deps.platform.canExpose) return failed("contract", request.only, "A draft link requires a connected Sprite.");
    let contract;
    try {
      contract = request.contract ?? readApp(request.source);
    } catch (error) {
      if (error instanceof ContractError) return failed("contract", null, error.message);
      throw error;
    }
    const repo = request.pr === null ? request.draft : repoName(request.repoDir);
    const head = request.source.head;
    const candidates = request.pr === null ? contract.targets.filter(t => t.name === request.only) : contract.targets;
    let names: ServiceName[];
    try {
      names = request.pr === null ? [draftService(request.draft, this.deps.host)]
        : serviceNames(repo, request.pr, candidates.map((t) => t.name), this.deps.host);
    } catch (error) {
      if (error instanceof NameError) return failed("contract", null, error.message);
      throw error;
    }
    const chosen = candidates.flatMap((target, i) => (request.only === null || request.only === target.name ? [{ target, service: names[i]! }] : []));
    if (chosen.length === 0) return failed("contract", request.only, `.preview/app.json declares no target ${request.only}`);
    const have = this.deps.state.list().filter((h) => h.state.repo === repo && h.state.pr === request.pr);
    if (have.some(h => h.state.slug && h.state.slug.toLowerCase() !== request.slug?.toLowerCase())) {
      return failed("contract", null, "A different repository already owns this preview URL.");
    }
    const linkOf = (answer: UpTarget) => (request.pr === null ? new URL(request.page, answer.url).href : answer.url);
    const plan = upPlan(names, have, head);
    const testValues = request.pr === null ? new Map<string, string>() : readTestValues(join(this.deps.testValuesDir, `${repo}.json`));
    const releases = chosen.map((c) => c.service).sort().map((service) => this.deps.state.lock(service));
    try {
      for (const { service } of chosen) {
        const current = this.deps.state.read(service);
        if (current && (current.repo !== repo || current.slug?.toLowerCase() !== request.slug?.toLowerCase())) {
          return failed("contract", null, "A different preview already owns this service.");
        }
      }
      const settled = await Promise.allSettled(chosen.map(({ target, service }) => this.boot(request.source, target, service, testValues)));
      const ready = settled.flatMap((s) => (s.status === "fulfilled" && !("failed" in s.value) ? [s.value] : []));
      const rejected = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
      const failure = settled.flatMap((s) => (s.status === "fulfilled" && "failed" in s.value ? [s.value] : []))[0];
      if (rejected || failure) {
        for (const r of ready) if (r.started) await this.putBack(r.answer.service as ServiceName, r.started.previous, r.started.port);
        if (rejected) throw rejected.reason;
        return failure!;
      }
      try {
        if (this.deps.platform.canExpose) for (const { answer } of ready) await this.deps.platform.expose(answer.service as ServiceName);
        if (request.pr === null) await request.checkLink?.(linkOf(ready[0]!.answer));
      } catch (error) {
        for (const r of ready) if (r.started) await this.putBack(r.answer.service as ServiceName, r.started.previous, r.started.port);
        throw error;
      }
      for (const { answer, started } of ready) {
        const service = answer.service as ServiceName;
        if (!started) {
          if (request.pr === null) {
            const current = this.deps.state.read(service)!;
            this.deps.state.write(service, { ...current, url: linkOf(answer), folder: request.repoDir, booted_at: new Date(this.deps.now()).toISOString() });
          }
          continue;
        }
        await this.task({ v: SPEC_VERSION, kind: "switch", service, head });
        this.deps.state.write(service, { repo, slug: request.slug, pr: request.pr, target: answer.name, head, port: started.port, url: linkOf(answer), booted_at: new Date(this.deps.now()).toISOString(), ...(request.pr === null ? { folder: request.repoDir } : {}) });
      }
      if (request.only === null) for (const service of plan.drop) await this.takeDown(service);
      const targets = ready.map((r) => r.answer);
      return { head, url: targets[0]!.url, ready_ms: this.deps.now() - began, targets };
    } finally {
      for (const release of releases) release();
    }
  }

  /** One target healthy on the head, not yet public or switched, so `up` can put every target back when one fails.
   * `started` is null when the head was already serving. */
  private async boot(source: TreeSource, target: Target, service: ServiceName, testValues: ReadonlyMap<string, string>): Promise<Booted | Failed> {
    const { state, jail, platform, host } = this.deps;
    const head = source.head;
    const url = serviceUrl(service, host).href;
    const { env, waiting } = resolveEnvironment(target, testValues);
    const answer = { name: target.name, service, url, waiting, public: platform.canExpose };
    const was = state.read(service);
    if (was?.head === head && (await this.healthy(was.port, target.healthPath, head))) return { answer, started: null };
    const port = state.port(service);
    if ((await jail.run({ v: SPEC_VERSION, kind: "has", service, head })).code !== 0) {
      const exported = await jail.run({ v: SPEC_VERSION, kind: "export", service, head }, this.deps.archive(source));
      if (exported.code !== 0) return this.forget(service, failed("export", target.name, `the head's tree did not unpack (exit ${exported.code})`, exported.lines));
    }
    if (target.install !== null) {
      const installed = await jail.run({ v: SPEC_VERSION, kind: "install", service, head, dir: target.dir, command: target.install, env });
      if (installed.code !== 0) return this.forget(service, failed("install", target.name, `\`${target.install}\` exited ${installed.code}`, installed.lines));
    }
    const spec: ServeSpec = { v: SPEC_VERSION, kind: "serve", service, port, appPort: port + 1, head, dir: target.dir, origin: url.replace(/\/$/, ""), env, boot: target.boot };
    const previous = state.writeLaunch(spec);
    let outcome: "healthy" | Failed;
    try {
      const how = await platform.start(service, jail.serviceArgv(service, port), port);
      if (how === "created" && platform.canExpose) await platform.conceal(service);
      outcome = await this.waitHealthy(service, port, target.healthPath, head);
    } catch (error) {
      await this.putBack(service, previous, port);
      throw error;
    }
    if (outcome === "healthy") return { answer, started: { previous, port } };
    await this.putBack(service, previous, port);
    return { failed: { ...outcome.failed, target: target.name } };
  }

  /** A service that never started leaves no files and no port reservation behind; one that ran keeps them. */
  private async forget(service: ServiceName, failure: Failed): Promise<Failed> {
    if (this.deps.state.launch(service) === null && this.deps.state.read(service) === null) {
      await this.task({ v: SPEC_VERSION, kind: "remove", service });
      this.deps.state.remove(service);
    }
    return failure;
  }

  /** The previous head's launch back and started, or a first head's every trace gone. */
  private async putBack(service: ServiceName, previous: ServeSpec | null, port: number): Promise<void> {
    if (previous) {
      this.deps.state.writeLaunch(previous);
      await this.deps.platform.start(service, this.deps.jail.serviceArgv(service, port), port);
      return;
    }
    try {
      await this.close(service);
    } finally {
      await this.task({ v: SPEC_VERSION, kind: "remove", service });
      this.deps.state.remove(service);
    }
  }

  /** Private first, because the public setting stays with the name. Where the platform refuses that, the service goes all
   * the same: its page would stay open to anyone, and each visit starts the computer. */
  private async close(service: ServiceName): Promise<void> {
    try {
      if (this.deps.platform.canExpose) await this.deps.platform.conceal(service);
    } finally {
      await this.deps.platform.remove(service);
    }
  }

  private async task(task: ServiceTask): Promise<void> {
    const ran = await this.deps.jail.run(task);
    if (ran.code !== 0) throw new Error(`the jailed ${task.kind} of ${task.service} exited ${ran.code}: ${ran.lines.slice(-3).join(" / ")}`);
  }

  private async healthy(port: number, path: string, head: string): Promise<boolean> {
    const answer = await this.deps.probe(port, path);
    return answer !== null && answer.status === 200 && answer.revision === head;
  }

  private async waitHealthy(service: ServiceName, port: number, path: string, head: string): Promise<"healthy" | Failed> {
    const until = this.deps.now() + HEALTH_S * 1000;
    let inspectAt = this.deps.now() + INSPECT_EVERY_MS;
    while (this.deps.now() < until) {
      if (await this.healthy(port, path, head)) return "healthy";
      if (this.deps.now() >= inspectAt) {
        inspectAt = this.deps.now() + INSPECT_EVERY_MS;
        const seen = await this.inspect(service, head);
        if (seen) return seen;
      }
      await this.deps.sleep(HEALTH_EVERY_MS);
    }
    return (await this.inspect(service, head)) ?? failed("health", null, `${path} did not answer 200 with revision ${head.slice(0, 12)} within ${HEALTH_S} s`, (await this.deps.jail.run({ v: SPEC_VERSION, kind: "inspect", service })).lines.slice(1));
  }

  /** A failed boot stage of this head, read from the jail, or null while it may still come up. */
  private async inspect(service: ServiceName, head: string): Promise<Failed | null> {
    const seen = await this.deps.jail.run({ v: SPEC_VERSION, kind: "inspect", service });
    if (seen.code === JAIL_FAILED) return failed("boot", null, "the jail did not start (a mount or the drop to the preview user failed)", seen.lines);
    let status: { revision?: string; failed?: { stage: string; code: number } | null } | null = null;
    try {
      status = JSON.parse(seen.lines[0] ?? "null");
    } catch {}
    if (status?.revision === head && status.failed) {
      return failed("boot", null, `the ${status.failed.stage} stage exited ${status.failed.code}`, seen.lines.slice(1));
    }
    return null;
  }

  /** Photographs the pull request's live preview of `head` in the jailed browser. Every target must serve `head`;
   * the PNGs land under `<state>/shots/<first service>/<head>/`. */
  async shoot(repoDir: string, source: TreeSource, pr: number, request: ShootRequest): Promise<ShootOk | Failed> {
    const head = source.head;
    let contract;
    try {
      contract = readApp(source);
    } catch (error) {
      if (error instanceof ContractError) return failed("contract", null, error.message);
      throw error;
    }
    const names = serviceNames(repoName(repoDir), pr, contract.targets.map((t) => t.name), this.deps.host);
    const live: { target: Target; origin: string }[] = [];
    for (const [i, target] of contract.targets.entries()) {
      const state = this.deps.state.read(names[i]!);
      if (!state || state.head !== head) return failed("browser", target.name, `the preview of ${head.slice(0, 12)} is not up: run \`skit preview up\` first`);
      live.push({ target, origin: new URL(state.url).origin });
    }
    const unknown = request.shots.filter((s) => s.target !== null && !live.some((l) => l.target.name === s.target));
    if (unknown.length) return failed("contract", unknown[0]!.target, `.preview/app.json declares no target ${unknown[0]!.target}`);
    const { visits, landing } = visitsFor(live, request);
    const frames = new Map<number, ShotFrame>();
    const result = await this.deps.jail.run({ v: SPEC_VERSION, kind: "shoot", revision: head, allowed: [...new Set(live.map((l) => l.origin))], visits }, undefined, (line) => {
      try {
        const frame = JSON.parse(line) as ShotFrame;
        if (Number.isInteger(frame.visit) && frame.visit >= 0 && frame.visit < visits.length && !frames.has(frame.visit)) frames.set(frame.visit, frame);
      } catch {
        // not a frame: the browser's own output
      }
    });
    if (result.code !== 0 && frames.size === 0) return failed("browser", null, "the browser could not start", result.lines);
    const dir = join(this.deps.state.root, "shots", names[0]!, head);
    rmSync(join(this.deps.state.root, "shots", names[0]!), { recursive: true, force: true });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const named: ShotOk[] = [];
    const smoke: ShotOk[] = [];
    const failures: string[] = [];
    for (const [i, visit] of visits.entries()) {
      const frame = frames.get(i);
      if (!frame) {
        failures.push(`${visit.name}: the browser never got to it`);
        continue;
      }
      if (!frame.ok) {
        failures.push(String(frame.why).slice(0, 300));
        continue;
      }
      const png = Buffer.from(frame.png, "base64");
      if (png.length > MAX_PNG_BYTES || !png.subarray(0, 8).equals(PNG_SIGNATURE)) {
        failures.push(`${visit.name}: the browser's screenshot is not a PNG`);
        continue;
      }
      const list = visit.group === "named" ? named : smoke;
      const file = join(dir, `${visit.group === "named" ? "shot" : "smoke"}-${list.length + 1}.png`);
      writeFileSync(file, png, { mode: 0o600 });
      list.push({ name: visit.name, path: visit.path, file });
    }
    return { head, landing_url: landing, named, smoke, failures };
  }

  async down(repoDir: string, pr: number): Promise<DownOk> {
    const repo = repoName(repoDir);
    const services = this.deps.state.list().filter((h) => h.state.repo === repo && h.state.pr === pr).map((h) => h.service);
    const registered = await this.deps.platform.list();
    const orphans = sweepPlan(repo, new Set(), this.deps.state.list(), registered, (argv) => this.deps.jail.isService(argv), this.deps.host).filter((s) => parseService(s)!.pr === pr);
    const all = [...new Set([...services, ...orphans])].sort();
    for (const service of all) await this.takeDown(service);
    return { down: all.map((service) => ({ service, pr })) };
  }

  async sweep(repoDir: string, keep: ReadonlySet<number>): Promise<DownOk> {
    const repo = repoName(repoDir);
    const plan = sweepPlan(repo, keep, this.deps.state.list(), await this.deps.platform.list(), (argv) => this.deps.jail.isService(argv), this.deps.host);
    for (const service of plan) await this.takeDown(service);
    return { down: plan.map((service) => ({ service, pr: parseService(service)!.pr! })) };
  }

  /** Each step is fine when already done. */
  private async takeDown(service: ServiceName, expected?: PreviewState): Promise<void> {
    const release = this.deps.state.lock(service);
    try {
      if (expected) {
        const current = this.deps.state.read(service);
        if (!current || current.slug !== expected.slug || current.pr !== expected.pr || current.head !== expected.head || current.booted_at !== expected.booted_at) return;
      }
      await this.close(service);
      await this.task({ v: SPEC_VERSION, kind: "remove", service });
      rmSync(join(this.deps.state.root, "shots", service), { recursive: true, force: true });
      this.deps.state.remove(service);
    } finally {
      release();
    }
  }

  async stopDraft(key: string) {
    const service = draftService(key, this.deps.host);
    const state = this.deps.state.read(service);
    if (state?.pr === null) await this.takeDown(service, state);
  }

  /** Takes down the previews that are over, and keeps the others across releases of the box. */
  async collect(closed: (slug: string, number: number) => Promise<boolean>, removeDrafts = false) {
    const pulls = new Map<string, Promise<boolean>>();
    const isOver = async ({ pr, slug, booted_at }: PreviewState) => {
      if (pr === null) return removeDrafts || this.deps.now() - Date.parse(booted_at) >= DRAFT_LIFETIME_MS;
      if (!slug) return false;
      const key = `${slug}#${pr}`;
      if (!pulls.has(key)) pulls.set(key, closed(slug, pr));
      return pulls.get(key)!;
    };
    const registered = await this.deps.platform.list();
    for (const { service, state } of this.deps.state.list()) {
      try {
        if (await isOver(state)) await this.takeDown(service, state);
        else await this.renew(service, state.port, registered);
      } catch (error) {
        console.error(`Preview cleanup for ${service} will retry:`, (error as Error).message);
      }
    }
  }

  /** The script that a service runs goes with the release that registered it. */
  private async renew(service: ServiceName, port: number, registered: readonly Registered[]): Promise<void> {
    const have = registered.find((r) => r.name === service);
    if (have && !this.deps.jail.isService(have.argv)) await this.deps.platform.start(service, this.deps.jail.serviceArgv(service, port), port);
  }

  async status(): Promise<StatusOk> {
    const registered = await this.deps.platform.list();
    const rows: StatusRow[] = [];
    for (const { service, state } of this.deps.state.list()) {
      if (state.pr === null) continue;
      const r = registered.find((x) => x.name === service);
      rows.push({ service, repo: state.repo, pr: state.pr, target: state.target, head: state.head, url: state.url, public: r?.exposure === "public", ready: r !== undefined && (await this.healthy(state.port, "/", state.head)) });
    }
    for (const r of registered) {
      const parsed = parseService(r.name);
      if (!parsed || parsed.pr === null || !this.deps.jail.isService(r.argv) || rows.some((row) => row.service === r.name)) continue;
      rows.push({ service: r.name, repo: null, pr: parsed.pr, target: parsed.target, head: null, url: serviceUrl(parsed.service, this.deps.host).href, public: r.exposure === "public", ready: false });
    }
    return { sprite: this.deps.host.sprite, previews: rows };
  }
}

/** The repository's name, from its origin's URL, or the folder's name for a clone without one. */
export function repoName(repoDir: string): string {
  const origin = spawnSync("git", ["-C", repoDir, "remote", "get-url", "origin"], { encoding: "utf8" });
  const url = origin.status === 0 ? origin.stdout.trim() : repoDir;
  return basename(url.replace(/\/+$/, "")).replace(/\.git$/, "");
}

export function probeLocal(port: number, path: string): Promise<Probe | null> {
  return new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port, path, timeout: 2000, agent: false }, (res) => {
      res.resume();
      const revision = res.headers["x-preview-revision"];
      resolve({ status: res.statusCode ?? 0, revision: typeof revision === "string" ? revision : null });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });
}

export function archiveOf(source: TreeSource): Readable {
  const child =
    source.kind === "commit"
      ? spawn("git", ["-C", source.repoDir, "archive", "--format=tar", source.head], { stdio: ["ignore", "pipe", "ignore"] })
      : spawn("tar", ["-c", "-f", "-", "--exclude=./node_modules", "--exclude=./.git", "-C", source.dir, "."], { stdio: ["ignore", "pipe", "ignore"] });
  return child.stdout!;
}

/** The runtime of this Sprite, or Unavailable. Reads the box's config for the Sprite's name, its gateway, and `sprite-env`,
 * and BOT_TOKEN from its file, which the jail never sees. */
export function connect(agents: string = join(homedir(), ".agents"), env = process.env): PreviewRuntime {
  let identity;
  try {
    identity = spriteIdentity(join(agents, "box"));
  } catch (error) {
    if (error instanceof ConfigError) throw new Unavailable(`this machine is not a provisioned Sprite: ${error.message}`);
    throw error;
  }
  if (identity.spriteEnv === null) throw new Unavailable("the box's config names no sprite-env: run project.py new again");
  if (spawnSync("id", ["-u", "preview"]).status !== 0 || !existsSync("/srv/preview")) {
    throw new Unavailable("this Sprite has no preview user or /srv/preview: run project.py new again");
  }
  const tokenPath = join(agents, "secrets", "BOT_TOKEN");
  const token = env.BOT_TOKEN?.trim() || (existsSync(tokenPath) && readFileSync(tokenPath, "utf8").trim()) || null;
  const local = env.BOT_GATEWAY_URL ?? "";
  const url = token?.startsWith("local-") ? (/^http:\/\/127\.0\.0\.1:\d+$/.test(local) ? local : null) : identity.gateway.origin;
  const gateway = token && !token.startsWith("bkl1.") && url ? { url, token } : null;
  const state = new StateDir(join(agents, "preview"));
  return new PreviewRuntime({
    host: hostOf(identity.url),
    state,
    jail: new Jail(join(dirname(fileURLToPath(import.meta.url)), "jail.sh"), state.tasksDir),
    platform: new Platform({ spriteEnv: identity.spriteEnv, sprite: identity.sprite, gateway, run: runFile, fetch: freshFetch }),
    testValuesDir: join(agents, "preview", "test-values"),
    probe: probeLocal,
    archive: archiveOf,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
}
