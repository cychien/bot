import { fork, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "../config.ts";
import { freshFetch } from "../freshfetch.ts";
import { Doorbell } from "../link.ts";
import { MachineSession } from "./session.ts";
import type { SessionRef } from "../../../chat/src/wire.ts";
import { MAIN, binaryVersion, install, tarball } from "./artifacts.ts";
import { type Answer, type Command, type Offer, SWITCH_EXIT } from "./control.ts";
import { CLIS, type Cli, type Phase, type Release, type Report, release } from "./release.ts";

type Installed = Omit<Report, "phase"> & { main: string; paths: Record<Cli, string> };
type State = { active: Installed; previous?: Installed; rejected?: number };
type Candidate = { target: Release; install: Installed; offer: Offer };

const home = join(homedir(), ".agents", "box");
const root = join(home, "runtime");
const slots = join(root, "slots");
const record = join(root, "state.json");
const config = loadConfig(process.env, home);
const endpoint = new URL("/v1/machine/runtime", config.gateway);
const headers = { get Authorization() { return "Bearer " + config.botToken; }, "X-Machine": config.sprite };
const session = config.botToken.startsWith("bkl1.") ? new MachineSession(config.gateway, config.botToken, token => {
  config.botToken = token;
  if (child?.connected) send({ t: "identity", token });
}) : null;
const interval = 600_000;
/** How soon a machine that slept past its session's end asks for the next one: the doorbell can be seconds behind. */
const SESSION_LOOK_MS = 50;
const SESSION_RETRY_MS = 5_000;
const SESSION_RETRY_MAX_MS = 30_000;
let state: State;
let child: ChildProcess;
let trial = false;
let online = false;
let stopping = false;
let pending: Candidate | null = null;
let drained = false;
let checking = false;
let lastCheck = 0;
let lastRevision = 0;
let warm: SessionRef | null = null;
let reports = Promise.resolve();
let unsaved = false;

function save(next: State) {
  state = next;
  unsaved = true;
  try {
    writeFileSync(record + ".next", JSON.stringify(next), { mode: 0o600, flush: true });
    renameSync(record + ".next", record);
    unsaved = false;
  } catch (error) {
    console.error("runtime: could not save state", error);
  }
}

function send(command: Command) {
  if (child.connected) child.send(command, (error) => {
    if (error && !stopping) console.error("runtime: IPC", error.message);
  });
}

function status(phase: Phase) {
  const { box, claude, codex } = state.active;
  const body = JSON.stringify({ revision: lastRevision, phase, box, claude, codex } satisfies Report);
  reports = reports.then(async () => {
    const response = await freshFetch(endpoint, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body, redirect: "error", signal: AbortSignal.timeout(8000) });
    await response.body?.cancel();
    if (!response.ok) throw new Error("HTTP " + response.status);
  }).catch((e) => console.error("runtime: report", e.message));
}

async function target(): Promise<Release | null> {
  const response = await freshFetch(endpoint, { headers, redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error("Runtime lookup failed: " + response.status);
  const data = await response.json();
  return data === null ? null : release(data);
}

function collect() {
  const files = [state.active, state.previous].flatMap((v) => v ? [v.main, ...Object.values(v.paths)] : []);
  for (const name of readdirSync(slots)) {
    const dir = join(slots, name);
    if (/^(?:box-|claude-|codex-|\.stage-)/.test(name) && !files.some((p) => p.startsWith(dir + "/"))) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function stage(r: Release): Promise<Candidate> {
  const active = state.active;
  const box = active.box !== r.box.version;
  const main = box ? await install(slots, "box", r.box, () =>
    freshFetch(endpoint.href + "/" + r.box.digest, { headers, redirect: "error", signal: AbortSignal.timeout(60_000) })) : active.main;
  const paths = { ...active.paths };
  const next = { ...active, revision: r.revision, main, paths, box: r.box.version };
  const changed: Cli[] = [];
  for (const id of CLIS) {
    const pin = r[id];
    if (!pin) continue;
    if (paths[id] === join(slots, id + "-" + pin.digest, id)) continue;
    if (process.platform !== "linux" || process.arch !== "x64") throw new Error("This release requires Linux x64");
    paths[id] = await install(slots, id, pin, () =>
      freshFetch(tarball(id, pin.version), { redirect: "error", signal: AbortSignal.timeout(300_000) }));
    next[id] = pin.version;
    changed.push(id);
  }
  return { target: r, install: next, offer: { revision: r.revision, paths, changed, box } };
}

async function check() {
  if (!online || checking || stopping || trial || drained || pending || Date.now() - lastCheck < 30_000) return;
  checking = true;
  lastCheck = Date.now();
  try {
    if (unsaved) save(state);
    if (unsaved) return status("failed");
    const r = await target();
    if (!r) return status(lastRevision === 0 ? "current" : "failed");
    if (r.revision < lastRevision) throw new Error("Refusing stale release");
    lastRevision = r.revision;
    if (r.revision === state.active.revision) return status("current");
    if (state.rejected === r.revision) return status("rolled-back");
    status("downloading");
    collect();
    pending = await stage(r);
    if (stopping) return;
    status("waiting");
    send({ t: "offer", offer: pending.offer });
  } catch (e) {
    status("failed");
    console.error("runtime: staging", e);
  } finally {
    checking = false;
  }
}

async function confirm(revision: number) {
  try {
    const current = await target();
    if (pending?.offer.revision !== revision || stopping || drained) return;
    if (JSON.stringify(current) === JSON.stringify(pending.target)) return send({ t: "approve", revision });
    pending = null;
    send({ t: "offer", offer: null });
    lastCheck = 0;
    void check();
  } catch {
    status("failed");
  }
}

function commit() {
  if (!pending) throw new Error("No staged release");
  const prior = state;
  save({ active: pending.install, previous: prior.active });
  if (unsaved && trial) {
    state = prior;
    return false;
  }
  pending = null;
  status(unsaved ? "failed" : "current");
  return true;
}

function reject(revision: number) {
  save({ ...state, rejected: revision });
  pending = null;
  status("rolled-back");
}

function launch(candidate?: Installed) {
  const runtime = candidate ?? state.active;
  trial = !!candidate;
  online = false;
  drained = false;
  const daemon = child = fork(runtime.main, ["run"], {
    env: { ...process.env, BOX_MANAGED: "1", BOX_TRIAL: trial ? "1" : "0",
      BOX_CLAUDE: runtime.paths.claude, BOX_CODEX: runtime.paths.codex, DISABLE_UPDATES: "1" },
  });
  let failed = false;
  const abortTrial = () => {
    failed = true;
    daemon.kill("SIGKILL");
  };
  const timer = trial ? setTimeout(abortTrial, 20_000) : undefined;
  daemon.on("message", (answer: Answer) => {
    if (daemon !== child || stopping || failed) return;
    if (answer.t === "identity" && session) {
      send({ t: "identity", token: config.botToken });
    } else if (answer.t === "ready" && trial) {
      clearTimeout(timer);
      if (!commit()) return abortTrial();
      trial = false;
      send({ t: "serve" });
    } else if (answer.t === "online") {
      online = true;
      if (warm) send({ t: "ring", warm });
      warm = null;
      void check();
    } else if ("revision" in answer && answer.revision === pending?.offer.revision) {
      if (answer.t === "confirm") void confirm(answer.revision);
      if (answer.t === "rejected") return reject(answer.revision);
      if (answer.t === "applied" && !pending.offer.box) return commit();
      if (answer.t === "drained" && pending.offer.box) drained = true;
    }
  });
  daemon.on("error", (error) => console.error("runtime: box", error.message));
  daemon.once("close", (code) => {
    clearTimeout(timer);
    if (stopping) process.exit(0);
    if (trial) {
      reject(runtime.revision);
      return launch();
    }
    if (!online && state.previous) {
      save({ active: state.previous, rejected: runtime.revision });
      status("rolled-back");
      return launch();
    }
    if (code === SWITCH_EXIT && drained && pending) {
      status("switching");
      return launch(pending.install);
    }
    process.exit(code || 1);
  });
}

const sessionFailed = () => console.error("runtime: waiting for a fresh machine session");

async function keepSession(session: MachineSession, started: () => void) {
  let retryMs = SESSION_RETRY_MS;
  for (;;) {
    try {
      await session.ready();
      started();
      retryMs = SESSION_RETRY_MS;
      await delay(SESSION_LOOK_MS);
    } catch {
      sessionFailed();
      await session.arrival(retryMs);
      retryMs = Math.min(retryMs * 2, SESSION_RETRY_MAX_MS);
    }
  }
}

async function run() {
  mkdirSync(slots, { recursive: true, mode: 0o700 });
  if (existsSync(record)) state = JSON.parse(readFileSync(record, "utf8"));
  else {
    const base = join(root, "base");
    const box = readFileSync(join(base, "commit"), "utf8").trim();
    const paths = { claude: config.claude, codex: config.codex };
    const [claude, codex] = await Promise.all(CLIS.map((id) => binaryVersion(paths[id]).catch(() => null)));
    save({ active: { box, revision: 0, main: join(base, MAIN), paths, claude, codex } });
  }
  lastRevision = Math.max(state.active.revision, state.rejected ?? 0);
  const ring = (hint: SessionRef | null) => {
    if (online && !drained) send({ t: "ring", warm: hint });
    else if (hint) warm = hint;
    void check();
  };
  const bell = new Doorbell(config.hold.doorbellPort, hint => {
    if (session) void session.ready().then(() => ring(hint), sessionFailed);
    else ring(hint);
  }, session ? delivery => session.accept(delivery) : undefined);
  await bell.listen();
  if (session) await new Promise<void>((started) => void keepSession(session, started));
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => {
    stopping = true;
    child.kill(signal);
  });
  launch();
  setInterval(() => void check(), interval + Math.floor(Math.random() * 60_000));
}

await run();
