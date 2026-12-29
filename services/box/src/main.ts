#!/usr/bin/env node
// box: runs Claude Code sessions for the owner's chat on this project Sprite.
//
//   node services/box/src/main.ts run          the daemon (what the Sprite service runs)
//   node services/box/src/main.ts status       config, daemon, journal backlog
//   node services/box/src/main.ts preview ...  the preview runtime (preview/cli.ts), which `skit preview` runs
//
// Configuration: ~/.agents/box/config.json (config.ts). services/sprites writes it and registers the Sprite service.
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AwakeLease } from "./awake.ts";
import { Commands } from "./commands.ts";
import { OwnerTools } from "./owner.ts";
import { forward } from "./bucky.ts";
import { type BoxConfig, loadConfig } from "./config.ts";
import { DeskLink, Doorbell, holdAction } from "./link.ts";
import { Journal } from "./journal.ts";
import { handOver, putWithKey } from "./keys.ts";
import { LandDrain } from "./land.ts";
import { preparePackages, spawnRun } from "./abilities.ts";
import { Checks } from "./checks.ts";
import { botHome } from "./home.ts";
import { Setup, type SetupAsk, setupSummary } from "./setup.ts";
import { LibrarySync, LibraryWatch } from "./library.ts";
import { ConfigSync, configUrl, installedAbilities, syncPaths } from "./sync.ts";
import { cleanPreviews, newestPull, pullClosed } from "./preview/cleanup.ts";
import { previewMain } from "./preview/cli.ts";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
import { Supervisor, type TurnFrame } from "./supervisor.ts";
import { Terminals } from "./terminal.ts";
import type { OwnerChannel } from "./owner.ts";
import { GatewayAuth } from "./machineauth.ts";
import { Downloads } from "./downloads.ts";
import { openReplyFile, turnContent } from "./attachments.ts";
import { attachFile, OpenedFiles } from "./artifacts.ts";
import { freshFetch } from "./freshfetch.ts";
import { type BuckyAnswer, type BuckyCall, type BusyReason, type DeskFrame, type HarnessId, type ModelOption, type SessionRef, type SetupReport, locale } from "../../chat/src/wire.ts";
import { SWITCH_EXIT, type Command, type Answer, type Offer } from "./runtime/control.ts";
import { linkShellClis } from "./runtime/shellclis.ts";
import { mayRestart } from "./processes.ts";
import { linuxMemory, MemoryGuard } from "./memory.ts";
import { endConnections, getReady } from "./rest.ts";
import { busyWhy, sameWhy } from "./sleep.ts";
import { Companion } from "./companion/companion.ts";
import { OwnerChrome } from "./companion/ownerchrome.ts";
import { CDP_PORT, Desktop, drivenNow } from "./desktop/desktop.ts";
import { Detours } from "./desktop/detours.ts";
import { Screens } from "./desktop/screens.ts";
import { Visits } from "./desktop/visits.ts";
import { gitOf } from "./worktrees/git.ts";
import { machine } from "./worktrees/machine.ts";
import { Worktrees } from "./worktrees/worktrees.ts";

export const TICK_MS = 1000;
/** Nothing heard for this long, though it ticks, means the Sprite was paused: backoff and connections are stale. */
const WOKE_AFTER_MS = 5 * TICK_MS;
const WAKE_LOOK_MS = 50;

export interface Daemon {
  link: DeskLink;
  supervisor: Supervisor;
  doorbell: Doorbell;
  journal: Journal;
  /** The doorbell's port (the configured one, or the one picked when it is 0). */
  port: number;
  stop(): Promise<void>;
}

/** The parts of the daemon, wired and started: the journal replayed, cut-off turns finished, the doorbell listening,
 * the link dialed, and the hold policy ticking. Booting counts as a ring: a Sprite service starts when the Sprite
 * wakes, and a wake is usually the Desk's doorbell. */
export async function start(config: BoxConfig, env: NodeJS.ProcessEnv = process.env, retire?: () => void, desktop = new Desktop(env.HOME ?? homedir())): Promise<Daemon> {
  let trial = !!retire && env.BOX_TRIAL === "1";
  const tell = (message: Answer) => {
    if (retire && process.connected) process.send?.(message);
  };
  let pending = 0;
  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending++;
    return promise.finally(() => { pending--; });
  };
  let offer: Offer | null = null;
  let approvedUntil = 0;
  let nextRequest = 0;
  let retiring = false;
  mkdirSync(config.home, { recursive: true });
  const journal = Journal.open(join(config.home, "journal.jsonl"));
  let rangAt: number | null = Date.now();
  const home = env.HOME ?? homedir();
  const loaded = [join(home, ".claude", "skills"), join(config.project.dir, ".claude", "skills"), join(home, ".agents", "manual")];
  const commands = new Commands(
    loaded,
    [...loaded, join(home, ".agents", "skills")],
    (list) => link.sendOffer({ t: "commands", commands: list }),
    join(config.home, "commands.json"),
  );
  const models = new Map<HarnessId, ModelOption[]>();
  const gatewayAuth = config.modelAuth.kind === "gateway" ? await GatewayAuth.start(config.gateway, () => config.botToken, config) : null;
  const client = gatewayAuth?.client(config) ?? config;
  if (gatewayAuth) {
    env = { ...env, BOT_TOKEN: client.botToken, BOT_GATEWAY_URL: client.gateway.origin,
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: client.telemetry.href, OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer " + client.botToken };
    for (const name of ["OPENAI_API_KEY", "CODEX_API_KEY", "BUCKY_OPENAI_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "OTEL_EXPORTER_OTLP_LOGS_HEADERS"]) delete env[name];
  }
  env = { ...env, ...desktop.surroundings() };
  /** What a program needs to reach the gateway and, through it, the bot's repositories. */
  const signedIn = async (): Promise<NodeJS.ProcessEnv> => {
    await gatewayAuth?.ready();
    return { ...env, BOT_GATEWAY_URL: client.gateway.href.replace(/\/$/, ""), BOT_TOKEN: client.botToken, ...gatewayAuth?.current()?.git };
  };
  const agents = join(home, ".agents");
  const worktrees = new Worktrees({
    work: config.project.dir,
    git: gitOf(env, signedIn),
    working: (session) => supervisor.working(session),
    pull: (slug, branch) => newestPull(client.gateway, client.botToken, slug, branch),
    report: (list, removal) => link.sendOffer({ t: "worktrees", list, ...(removal === undefined ? {} : { removal }) }),
    changed: () => queueMicrotask(reportBusy),
    ...machine(agents, config.spriteEnv, env),
  });
  const supervisor: Supervisor = new Supervisor(
    client,
    journal,
    {
      emit: (frame) => {
        link.emit(frame);
        if (frame.t === "finished") queueMicrotask(reportBusy);
      },
      commands: (names, skills) => commands.report(names, skills),
      models: (list, harness) => {
        models.set(harness, list);
        link.sendOffer({ t: "models", models: list, harness });
      },
      reseed: (turn) => link.sendOffer({ t: "reseed", turn }),
      stalled: () => reportStalls(),
      workspace: (session, seeded) => worktrees.note(session, seeded),
      settled: (session) => void track(worktrees.settled(session)),
    },
    undefined,
    undefined,
    env,
  );
  const runCommand = (argv: string[], cwd: string, timeoutS?: number) => spawnRun(argv, cwd, timeoutS, env);
  const land = new LandDrain(config.land, (frame) => link.emit(frame), env);
  const skitState = join(env.SKIT_HOME ?? join(home, ".agents", "skit"), "state.json");
  const watch = new LibraryWatch(skitState, () => {
    supervisor.refresh();
    commands.rescan();
  });
  const library = new LibrarySync(config.skit, (frame) => link.sendOffer(frame), () => watch.check(), env);
  const packages = preparePackages();
  const settings = new ConfigSync(
    syncPaths(home, config.home),
    { url: configUrl(config.desk), get token() { return config.botToken; } },
    (frame) => link.sendOffer(frame),
    () => {
      supervisor.refresh();
      commands.rescan();
      // A new bundle can change an ability's steps or config: look again, which runs the steps marked auto.
      for (const held of installedAbilities(syncPaths(home, config.home).manifest)) void checkSetup(held.install.id, { run: false, target: null });
    },
    freshFetch,
    { skit: config.skit, skitState, checkout: config.checkout, packages, run: runCommand },
  );
  const runners = new LibraryWatch(config.land.runnerJson, () => link.redial());
  const shellCommands = (paths: Offer["paths"]) => {
    linkShellClis(home, join(config.home, "runtime"), paths);
    putWithKey(home);
  };
  if (retire && !trial) shellCommands(config);
  if (!trial) land.sweep();
  const awake = new AwakeLease(config.spriteEnv);
  // Turns reach the supervisor in the order the Desk sent them, each after its attachments are on disk.
  let intake = Promise.resolve();
  let toldWhy: BusyReason[] | null = null;
  const reportStalls = () => link.sendOffer({ t: "stalled", turns: supervisor.stalls() });
  if (gatewayAuth) {
    supervisor.useMachineAuth((session) => gatewayAuth.current(session));
    gatewayAuth.watch = supervisor;
  }
  const prepare = (session: SessionRef) => gatewayAuth?.ready(session.harness ?? "claude") ?? Promise.resolve();
  const take = async (frame: TurnFrame | Extract<DeskFrame, { t: "steer" }>) => {
    if (journal.turn(frame.turn) !== null) return;
    if (frame.t === "steer") {
      if (!supervisor.canSteer(frame.session, frame.target)) return;
      const content = frame.attachments?.length ? await turnContent(config, frame.text, frame.attachments) : frame.text;
      return supervisor.steer(frame, content);
    }
    if (!frame.attachments?.length && supervisor.canReuse(frame.session)) return supervisor.turn(frame);
    const content = frame.attachments?.length ? turnContent(config, frame.text, frame.attachments) : null;
    const [, ready] = await Promise.all([prepare(frame.session), content]);
    supervisor.turn(ready ? { ...frame, content: ready } : frame);
  };
  const prewarm = (session: SessionRef) => {
    const native = journal.native(session.id, session.harness ?? "claude");
    if (native) gatewayAuth?.reopen([native]);
    if (supervisor.canReuse(session)) return;
    void track(prepare(session).then(() => supervisor.warm(session))).catch((error) => console.error("box: warm:", error));
  };
  let ownerChannel: OwnerChannel | null = null;
  const terminals = new Terminals({
    config,
    journal,
    host: supervisor,
    harnesses: supervisor.harnessMap(),
    out: { emit: (frame) => link.emit(frame), view: (frame) => link.sendOffer(frame), switched: (frame) => link.sendOffer(frame) },
    context: () => ({ owner: ownerChannel, machine: gatewayAuth?.current() ?? null }),
  });
  const attach = (frame: Extract<DeskFrame, { t: "attach" }>) =>
    void track(terminals.attach(frame, () => prepare(frame.session))).catch((error) => console.error(`box: terminal ${frame.session.id}:`, error));
  const screens = new Screens(config, desktop);
  const companion = new Companion(config, (wants) => link.sendOffer({ t: "companion", wants }));
  const detours = new Detours(home, desktop.system, companion);
  const visits = new Visits(CDP_PORT, companion, detours);
  const ownerChrome = new OwnerChrome(home, desktop.system, companion);
  companion.changed = () => {
    void detours.lent().then(() => visits.lent());
    void ownerChrome.look();
  };
  visits.waiting = (site) => screens.waits(site);
  const checks = new Checks({
    cwd: config.project.dir,
    env: signedIn,
    answer: (answer) => link.sendOffer(answer),
    changed: () => queueMicrotask(reportBusy),
  });
  let resting: AbortController | null = null;
  const openedFiles = new OpenedFiles(config);
  const downloads = new Downloads(config);
  const rest = async () => {
    if (resting) return;
    resting = new AbortController();
    const { signal } = resting;
    companion.close();
    await desktop.rest().catch((error) => console.error("box: desktop:", error));
    await getReady(supervisor, signal);
    if (!signal.aborted && !supervisor.busy() && !terminals.busy()) {
      await downloads.sweep(signal).catch(error => console.error("box: attachment cleanup:", error));
    }
    if (!signal.aborted) await gatewayAuth?.leave();
    if (retire) await endConnections(process.ppid, signal);
    resting = null;
    const restartable = await mayRestart(supervisor.pids());
    link.sendOffer({ t: "rested", ...(restartable ? { restartable } : {}), files: await openedFiles.unchanged() });
  };
  const link: DeskLink = new DeskLink(config, journal, () => supervisor.sessions(), {
    trialReady: trial ? () => tell({ t: "ready" }) : undefined,
    retired: () => {
      if (offer?.box && Date.now() < approvedUntil && safe(offer) && retire) {
        retiring = true;
        tell({ t: "drained", revision: offer.revision });
        retire();
      } else {
        rangAt = Date.now();
        link.resetBackoff();
      }
    },
    settingsRev: () => settings.rev,
    harnesses: () => supervisor.harnessIds(),
    acked: (seq) => terminals.acked(seq),
    frame: (frame) => {
      noticeWake();
      if (frame.t === "rest") return void rest();
      resting?.abort();
      if (frame.t === "turn" || frame.t === "steer") {
        const turn = { ...frame, receivedAt: Date.now() };
        intake = track(intake.then(() => take(turn))).catch((error) => console.error(`box: turn ${frame.turn}:`, error));
      } else if (frame.t === "steer-now") {
        intake = track(intake.then(() => supervisor.steerNow(frame))).catch((error) => console.error(`box: turn ${frame.target}:`, error));
      } else if (frame.t === "choice") {
        intake = track(intake.then(() => supervisor.choose(frame.session, frame.choice))).catch((error) => console.error(`box: session ${frame.session}:`, error));
      } else if (frame.t === "warm") prewarm(frame.session);
      else if (frame.t === "release") supervisor.letGo(frame.session);
      else if (frame.t === "attach") attach(frame);
      else if (frame.t === "detach") void track(terminals.detach(frame)).catch((error) => console.error(`box: terminal ${frame.session}:`, error));
      else if (frame.t === "resend") terminals.resend(frame);
      else if (frame.t === "screen") {
        desktop.locale = locale(frame);
        screens.open(frame.ticket);
      }
      else if (frame.t === "companion") companion.told(frame);
      else if (frame.t === "companion-link") companion.linked(frame);
      else if (frame.t === "stop") {
        supervisor.stop(frame.session);
        // A turn that came before it may not have reached the supervisor yet.
        intake = track(intake.then(() => supervisor.stop(frame.session)));
      }
      else if (frame.t === "land") land.run();
      else if (frame.t === "land-stop") land.stop();
      else if (frame.t === "library") library.sync(frame.commit);
      else if (frame.t === "sync") settings.need(frame.rev);
      else if (frame.t === "file") void track(openedFiles.send(frame)).then((error) => error !== null && link.sendOffer({ t: "file", id: frame.id, error }));
      else if (frame.t === "check") void track(checks.run(frame)).catch((error) => console.error(`box: check ${frame.id}:`, error));
      else if (frame.t === "setup") void checkSetup(frame.ability, { run: frame.run, target: frame.target });
      else if (frame.t === "worktree-remove") void track(worktrees.remove(frame.id));
      else if (frame.t === "welcome") {
        rangAt = Date.now();
        tell({ t: "online" });
        const forgotten = (frame.open ?? []).filter((turn) => journal.turn(turn) === null);
        if (forgotten.length) link.sendOffer({ t: "forgotten", turns: forgotten });
        awake.decide(frame.caps?.includes("pool") ?? false);
        toldWhy = null;
        queueMicrotask(tick);
      }
    },
    opened: () => {
      commands.opened();
      terminals.opened();
      for (const [harness, list] of models) link.sendOffer({ t: "models", models: list, harness });
      reportStalls();
      void worktrees.tell(true);
    },
    closed: () => resting?.abort(),
  });
  const setup = new Setup({
    run: runCommand,
    checkout: packages,
    state: join(config.home, "setup.json"),
    turn: (ability, step, target, title, text) => link.sendOffer({ t: "setup-turn", ability, step, target, title, text }),
    manual: botHome(home).manual,
    now: Date.now,
  });
  let setups = Promise.resolve();
  /** One ability's setup looked at, and run as asked, one at a time; the Desk hears the report. */
  const checkSetup = (ability: string, ask: SetupAsk): Promise<SetupReport | null> => {
    const done = setups.then(async () => {
      const held = installedAbilities(syncPaths(home, config.home).manifest).find((a) => a.install.id === ability);
      if (!held) return null;
      const report = await setup.report(held.install, ask, held.machineDone);
      link.sendOffer({ t: "setup", ability, report });
      return report;
    });
    setups = done.then(() => undefined, (error) => console.error(`box: setup ${ability}:`, error));
    return track(done);
  };
  const setupTool = async (args: Record<string, unknown>): Promise<BuckyAnswer> => {
    const held = installedAbilities(syncPaths(home, config.home).manifest);
    const ability = typeof args.ability === "string" ? args.ability : held.length === 1 ? held[0]!.install.id : null;
    if (ability === null) return { ok: false, text: `Name the ability: ${held.map((a) => a.install.id).join(", ") || "none is installed"}.` };
    const report = await checkSetup(ability, { run: true, target: typeof args.target === "string" ? args.target : null }).catch(() => null);
    return report ? { ok: true, text: setupSummary(report) } : { ok: false, text: `${ability} is not installed on this bot.` };
  };
  supervisor.recover();
  const catalogs = () => track((gatewayAuth?.ready() ?? Promise.resolve()).then(() => supervisor.catalogs()));
  if (!trial) void catalogs();
  commands.rescan();
  const reopenModels = () => gatewayAuth?.reopen(supervisor.natives());
  let lastLook = Date.now();
  const noticeWake = () => {
    const now = Date.now();
    const slept = now - lastLook;
    lastLook = now;
    if (slept <= WOKE_AFTER_MS) return;
    link.resumed();
    companion.close();
    supervisor.slept(slept);
    if (supervisor.busy() || terminals.busy() || screens.busy()) return;
    gatewayAuth?.awoke(slept);
    void gatewayAuth?.ready();
    reopenModels();
  };
  const ring = (warm: SessionRef | null) => {
    noticeWake();
    if (retiring) return;
    resting?.abort();
    rangAt = Date.now();
    link.rung();
    if (warm) prewarm(warm);
  };
  const doorbell = new Doorbell(config.hold.doorbellPort, ring);
  const port = retire ? config.hold.doorbellPort : await doorbell.listen();
  const sendCall = (call: BuckyCall) => forward(config.desk, config.botToken, call, freshFetch);
  const owner = new OwnerTools(
    (session) => supervisor.inflight(session),
    (frame) => link.emit(frame),
    (call) => track(call.tool === "setup"
      ? setupTool((call.args ?? {}) as Record<string, unknown>)
      : (call.tool === "request_connector" ? handOver(call, home, config.project.dir, sendCall) : sendCall(call)).then(answer => {
          const signal = answer.fileGrant && call.turn ? supervisor.whileRuns(call.turn) : undefined;
          return openReplyFile(config, answer, freshFetch, downloads, signal);
        })),
    (turn, path) => track(attachFile(config, turn, path)),
    {
      open: (session, url) => {
        desktop.locale = supervisor.locale(session);
        desktop.taken();
        return track(url === null ? desktop.start().then(() => null) : ownerChrome.visit(url, () => visits.open(() => desktop.browse(url))));
      },
      openThere: (url) => track(ownerChrome.open(url)),
      lent: () => detours.on,
      chrome: () => (ownerChrome.here ? "lent" : ownerChrome.lent ? "away" : "not lent"),
      asked: () => desktop.asked(),
    },
    (session) => supervisor.unattended(session),
    (session, args) => track(worktrees.open(session, args)),
  );
  ownerChannel = await owner.listen();
  supervisor.offer(ownerChannel);
  function safe(update: Offer): boolean {
    const ids = update.box ? supervisor.harnessIds() : update.changed;
    if (pending || land.busy() || library.busy() || settings.busy()) return false;
    if (journal.openTerminals().some((held) => ids.includes(held.harness))) return false;
    if (update.box && (terminals.busy() || screens.busy() || journal.unfinished().length || journal.unacked().length)) return false;
    return supervisor.drain(ids);
  }
  function update(now: number) {
    if (!offer || !link.open || !safe(offer)) return;
    if (now >= approvedUntil) {
      if (now >= nextRequest) {
        nextRequest = now + 15_000;
        tell({ t: "confirm", revision: offer.revision });
      }
    } else if (offer.box) {
      link.sendOffer({ t: "retire" });
    } else {
      const before = supervisor.harnessIds().join();
      try {
        supervisor.replace(offer.changed, offer.paths);
      } catch (error) {
        console.error("box: could not activate harness", error);
        tell({ t: "rejected", revision: offer.revision });
        offer = null;
        return;
      }
      shellCommands(offer.paths);
      for (const id of offer.changed) models.delete(id);
      tell({ t: "applied", revision: offer.revision });
      offer = null;
      if (before !== supervisor.harnessIds().join()) link.redial();
      void catalogs();
    }
  }
  function command(msg: Command) {
    if (retiring) return;
    if (msg.t === "identity") {
      if (!link.open) reopenModels();
      return link.renew();
    }
    if (msg.t === "ring") ring(msg.warm);
    if (msg.t === "serve") {
      trial = false;
      link.serve();
      shellCommands(config);
      land.sweep();
      void catalogs();
    }
    if (msg.t === "offer") {
      offer = msg.offer;
      if (offer && !link.open) ring(null);
      approvedUntil = nextRequest = 0;
    }
    if (msg.t === "approve" && offer?.revision === msg.revision) approvedUntil = Date.now() + 10_000;
    update(Date.now());
  }
  if (retire) process.on("message", command);
  function reportBusy(): boolean {
    const why = busyWhy({ session: supervisor.busy() || terminals.busy() || screens.busy() || worktrees.busy(), land: land.busy(), library: library.busy(), settings: settings.busy(), check: checks.busy() });
    if (!sameWhy(toldWhy, why) && link.sendOffer({ t: "busy", why })) toldWhy = why;
    return why.length > 0;
  }

  let cleaning = false;
  let nextCleanup = 0;
  const tick = () => {
    noticeWake();
    const now = Date.now();
    if (retiring) return;
    if (!trial && !cleaning && now >= nextCleanup) {
      cleaning = true;
      nextCleanup = now + 60_000;
      void track(cleanPreviews(agents, (slug, pr) => pullClosed(client.gateway, client.botToken, slug, pr), false, env))
        .catch(error => console.error("box: preview cleanup:", error))
        .then(() => worktrees.tell())
        .finally(() => { cleaning = false; });
    }
    supervisor.reap();
    const working = supervisor.busy();
    screens.look(working);
    if (working && drivenNow(visits.connections)) desktop.used();
    companion.look();
    void detours.look();
    void visits.look();
    void ownerChrome.look();
    if ((working || screens.busy()) && config.spriteEnv !== null && awake.pooled) desktop.prepare();
    update(now);
    link.keepalive();
    const busy = reportBusy();
    awake.update(busy);
    const action = holdAction(
      config.hold,
      {
        open: link.open,
        pooled: awake.pooled,
        busy,
        unacked: journal.unacked().length,
        lastActivity: Math.max(supervisor.lastActivity(), land.lastActivity()),
        rangAt,
        hungUpAt: link.hungUpAt,
      },
      now,
    );
    if (action === "dial") link.dial();
    if (action === "hang-up") link.hangUp();
  };
  const timer = setInterval(tick, TICK_MS);
  const wakeWatch = setInterval(noticeWake, WAKE_LOOK_MS);
  const memory = process.platform === "linux" ? new MemoryGuard(supervisor, linuxMemory()) : null;
  memory?.start(() => !resting && !retiring && supervisor.sessions().length > 0);
  tick();
  return {
    link,
    supervisor,
    doorbell,
    journal,
    port,
    async stop() {
      memory?.close();
      clearInterval(timer);
      clearInterval(wakeWatch);
      if (retire) process.off("message", command);
      watch.close();
      runners.close();
      const drained = land.shutdown();
      link.hangUp();
      doorbell.close();
      owner.close();
      screens.close();
      visits.close();
      detours.close();
      ownerChrome.close();
      companion.close();
      checks.close();
      await Promise.all([terminals.shutdown(), supervisor.shutdown(), drained]);
      gatewayAuth?.close();
      journal.compact();
      journal.close();
    },
  };
}

/** One daemon per Sprite: a pid file that a live process holds. */
function lock(home: string): () => void {
  mkdirSync(home, { recursive: true });
  const path = join(home, "box.pid");
  try {
    const fd = openSync(path, "wx");
    writeSync(fd, String(process.pid));
    closeSync(fd);
  } catch {
    const holder = Number(readFileSync(path, "utf8"));
    if (alive(holder)) throw new Error(`another box runs here (pid ${holder})`);
    writeFileSync(path, String(process.pid));
  }
  return () => rmSync(path, { force: true });
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The daemon, until SIGTERM: hang up, end every process (their turns finish interrupted), compact the journal, and
 * exit without waiting on the Desk to finish the socket's close handshake. */
export async function run(home: string): Promise<never> {
  const config = loadConfig(process.env, home);
  if (config.modelAuth.kind === "gateway") {
    delete process.env.BOT_TOKEN;
    delete process.env.OTEL_EXPORTER_OTLP_HEADERS;
  }
  const unlock = lock(home);
  const managed = process.send && process.env.BOX_MANAGED === "1";
  if (config.botToken.startsWith("bkl1.")) {
    if (!managed || config.modelAuth.kind !== "gateway") throw new Error("A machine session requires a managed Box with Gateway sign-in");
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("No session from launcher")), 10_000);
      process.on("message", (msg: Command) => {
        if (msg.t !== "identity") return;
        config.botToken = msg.token;
        clearTimeout(timeout);
        resolve();
      });
      process.send!({ t: "identity" } satisfies Answer);
    });
  }
  if (managed) {
    config.claude = process.env.BOX_CLAUDE || config.claude;
    config.codex = process.env.BOX_CODEX || config.codex;
  }
  let finish!: (code: number) => void;
  const done = new Promise<number>((resolve) => { finish = resolve; });
  const daemon = await start(config, process.env, managed ? () => finish(SWITCH_EXIT) : undefined);
  console.log(`box: ${config.project.name} on ${config.sprite}, doorbell on port ${daemon.port}, dialing ${config.desk.host}`);
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => finish(0));
  const exit = await done;
  await daemon.stop();
  unlock();
  process.exit(exit);
}

function status(home: string): string {
  const config = loadConfig(process.env, home);
  let holder: number | null = null;
  try {
    holder = Number(readFileSync(join(home, "box.pid"), "utf8"));
  } catch {
    holder = null;
  }
  const journal = Journal.open(join(home, "journal.jsonl"));
  const lines = [
    `project ${config.project.name} in ${config.project.dir}`,
    `sprite ${config.sprite} at ${config.url.href}`,
    `desk ${config.desk.href}`,
    holder !== null && alive(holder) ? `daemon running (pid ${holder})` : "daemon not running",
    `turns cut off and not yet reported: ${journal.unfinished().length}`,
    `frames not yet acked by the Desk: ${journal.unacked().length}`,
  ];
  journal.close();
  return lines.join("\n");
}

async function main(argv: string[]): Promise<number> {
  const home = join(homedir(), ".agents", "box");
  const command = argv[0] ?? "run";
  if (command === "preview") return previewMain(argv.slice(1), { stdout: process.stdout, stderr: process.stderr, stdin: () => readStdin() });
  try {
    if (command === "run") await run(home);
    else if (command === "status") console.log(status(home));
    else {
      console.error("usage: box run | status | preview ...");
      return 2;
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    console.error(`box: ${error.message}`);
    return 1;
  }
  return 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
