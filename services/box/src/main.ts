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
import { LandDrain } from "./land.ts";
import { spawnRun } from "./abilities.ts";
import { LibrarySync, LibraryWatch } from "./library.ts";
import { ConfigSync, configUrl, syncPaths } from "./sync.ts";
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
import { turnContent } from "./attachments.ts";
import type { BusyReason, DeskFrame, HarnessId, ModelOption } from "../../chat/src/wire.ts";
import { busyWhy, sameWhy } from "./sleep.ts";

export const TICK_MS = 1000;
/** A tick this late means the Sprite was paused: whatever backoff was running is stale. */
const WOKE_AFTER_MS = 5 * TICK_MS;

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
export async function start(config: BoxConfig, env: NodeJS.ProcessEnv = process.env): Promise<Daemon> {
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
  const supervisor: Supervisor = new Supervisor(
    config,
    journal,
    {
      emit: (frame) => link.emit(frame),
      commands: (names, skills) => commands.report(names, skills),
      models: (list, harness) => {
        models.set(harness, list);
        link.sendOffer({ t: "models", models: list, harness });
      },
      reseed: (turn) => link.sendOffer({ t: "reseed", turn }),
    },
    undefined,
    undefined,
    env,
  );
  const land = new LandDrain(config.land, (frame) => link.emit(frame), env);
  const skitState = join(env.SKIT_HOME ?? join(home, ".agents", "skit"), "state.json");
  const watch = new LibraryWatch(skitState, () => {
    supervisor.refresh();
    commands.rescan();
  });
  const library = new LibrarySync(config.skit, (frame) => link.sendOffer(frame), () => watch.check(), env);
  const settings = new ConfigSync(
    syncPaths(home, config.home),
    { url: configUrl(config.desk), token: config.botToken },
    (frame) => link.sendOffer(frame),
    () => {
      supervisor.refresh();
      commands.rescan();
    },
    fetch,
    { skit: config.skit, skitState, checkout: config.checkout, run: spawnRun },
  );
  const runners = new LibraryWatch(config.land.runnerJson, () => link.redial());
  land.sweep();
  const awake = new AwakeLease(config.spriteEnv);
  // Turns reach the supervisor in the order the Desk sent them, each after its attachments are on disk.
  let intake = Promise.resolve();
  let poolHolds = false;
  let toldWhy: BusyReason[] | null = null;
  const gatewayAuth = config.modelAuth.kind === "gateway" ? new GatewayAuth(config.gateway, config.botToken) : null;
  if (gatewayAuth) {
    supervisor.useMachineAuth(() => gatewayAuth.current());
    void gatewayAuth.ready();
  }
  const take = async (frame: TurnFrame) => {
    await gatewayAuth?.ready();
    if (!frame.attachments?.length || journal.turn(frame.turn) !== null) return supervisor.turn(frame);
    supervisor.turn({ ...frame, content: await turnContent(config, frame.text, frame.attachments) });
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
    void (gatewayAuth?.ready() ?? Promise.resolve()).then(() => terminals.attach(frame)).catch((error) => console.error(`box: terminal ${frame.session.id}:`, error));
  const link: DeskLink = new DeskLink(config, journal, () => supervisor.sessions(), {
    harnesses: () => supervisor.harnessIds(),
    acked: (seq) => terminals.acked(seq),
    frame: (frame) => {
      if (frame.t === "turn") intake = intake.then(() => take(frame)).catch((error) => console.error(`box: turn ${frame.turn}:`, error));
      else if (frame.t === "attach") attach(frame);
      else if (frame.t === "detach") void terminals.detach(frame).catch((error) => console.error(`box: terminal ${frame.session}:`, error));
      else if (frame.t === "resend") terminals.resend(frame);
      else if (frame.t === "stop") supervisor.stop(frame.session);
      else if (frame.t === "land") land.run();
      else if (frame.t === "land-stop") land.stop();
      else if (frame.t === "library") library.sync(frame.commit);
      else if (frame.t === "sync") settings.need(frame.rev);
      else if (frame.t === "welcome") {
        const forgotten = (frame.open ?? []).filter((turn) => journal.turn(turn) === null);
        if (forgotten.length) link.sendOffer({ t: "forgotten", turns: forgotten });
        poolHolds = frame.caps?.includes("pool") ?? false;
        awake.decide(poolHolds);
        toldWhy = null;
        queueMicrotask(tick);
      }
    },
    opened: () => {
      commands.opened();
      terminals.opened();
      for (const [harness, list] of models) link.sendOffer({ t: "models", models: list, harness });
    },
  });
  supervisor.recover();
  void (gatewayAuth?.ready() ?? Promise.resolve()).then(() => supervisor.catalogs());
  commands.rescan();
  const doorbell = new Doorbell(config.hold.doorbellPort, (warm) => {
    rangAt = Date.now();
    link.resetBackoff();
    link.dial();
    if (warm) void (gatewayAuth?.ready() ?? Promise.resolve()).then(() => supervisor.warm(warm));
  });
  const port = await doorbell.listen();
  const owner = new OwnerTools((session) => supervisor.inflight(session), (frame) => link.emit(frame), (call) => forward(config.desk, config.botToken, call));
  ownerChannel = await owner.listen();
  supervisor.offer(ownerChannel);
  let lastTick = Date.now();
  const tick = () => {
    const now = Date.now();
    if (now - lastTick > WOKE_AFTER_MS) link.resetBackoff();
    lastTick = now;
    supervisor.reap();
    link.keepalive();
    const why = busyWhy({ session: supervisor.busy() || terminals.busy(), land: land.busy(), library: library.busy(), settings: settings.busy() });
    const busy = why.length > 0;
    awake.update(busy);
    if (poolHolds && link.open && !sameWhy(toldWhy, why)) {
      link.sendOffer({ t: "busy", why });
      toldWhy = why;
    }
    const action = holdAction(
      config.hold,
      {
        open: link.open,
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
  tick();
  return {
    link,
    supervisor,
    doorbell,
    journal,
    port,
    async stop() {
      clearInterval(timer);
      watch.close();
      runners.close();
      const drained = land.shutdown();
      link.hangUp();
      doorbell.close();
      owner.close();
      await Promise.all([terminals.shutdown(), supervisor.shutdown(), drained]);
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
  const unlock = lock(home);
  const daemon = await start(config);
  console.log(`box: ${config.project.name} on ${config.sprite}, doorbell on port ${daemon.port}, dialing ${config.desk.host}`);
  await new Promise<void>((resolve) => {
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => resolve());
  });
  await daemon.stop();
  unlock();
  process.exit(0);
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
