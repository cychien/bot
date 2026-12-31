import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { BoxConfig } from "../src/config.ts";
import { spawnSpec } from "../src/claude.ts";
import { codexArgs } from "../src/harness/codex.ts";
import { botHome, claudeArgs, codexOverrides, sessionInstructions } from "../src/home.ts";

function home(agents: string, memory?: string) {
  const dir = mkdtempSync(join(tmpdir(), "bot-home-"));
  mkdirSync(join(dir, ".agents", "memory"), { recursive: true });
  writeFileSync(join(dir, ".agents", "AGENTS.md"), agents);
  if (memory !== undefined) writeFileSync(join(dir, ".agents", "memory", "MEMORY.md"), memory);
  return dir;
}

const MEMORY = "# Memory\n- [Owner](owner.md): prefers Chinese\n";

describe("sessionInstructions", () => {
  test("omits obsolete machine-local memory and role files", () => {
    const h = botHome(home("# Brew\n\nCalm.\n\nBe brief.\n", MEMORY));
    writeFileSync(join(h.root, "SOUL.md"), "Obsolete.\n");
    assert.equal(sessionInstructions(h), "# Brew\n\nCalm.\n\nBe brief.");
  });

  test("is empty on a machine the box has not synced yet", () => {
    assert.equal(sessionInstructions(botHome(mkdtempSync(join(tmpdir(), "bot-home-")))), "");
  });
});

describe("adapters", () => {
  test("Claude Code gets the instructions as its system prompt and keeps its native settings", () => {
    const dir = home("# Brew\n\nCalm.\n", MEMORY);
    assert.deepEqual(claudeArgs(botHome(dir)), [
      "--append-system-prompt",
      "# Brew\n\nCalm.",
      "--settings",
      JSON.stringify({
        pluginConfigs: { "cc-plugin-agents-md@builtin": { options: { instructionFiles: "claude-md-and-agents-md" } } },
      }),
    ]);
  });

  test("Codex gets the same instructions, its own memory settings, and CLAUDE.md as a fallback", () => {
    assert.deepEqual(codexOverrides(botHome(home("# Brew\n\nCalm.\n", MEMORY))), [
      `developer_instructions=${JSON.stringify("# Brew\n\nCalm.")}`,
      'project_doc_fallback_filenames=["CLAUDE.md"]',
    ]);
  });

  test("both harnesses can search the public web before considering Connections, even before sync", () => {
    const h = botHome(mkdtempSync(join(tmpdir(), "empty-bot-")));
    for (const args of [claudeArgs(h, true), codexOverrides(h, true)]) {
      const instructions = args.join(" ");
      assert.match(instructions, /native web search, public pages or unauthenticated APIs/);
      assert.match(instructions, /only when access requires authentication or public sources cannot answer/);
      assert.match(instructions, /native tools, skills, plugins and account-linked services/);
      assert.match(instructions, /specific to this bot and separate from account-level access/);
      assert.match(instructions, /Never borrow another bot's grant/);
      assert.match(instructions, /bucky storage/);
      assert.match(instructions, /Only say you saved/);
      assert.match(instructions, /Lead with the result.*decisive limitation/);
      assert.match(instructions, /carry forward key findings/);
      assert.match(instructions, /say why and whether you are showing a shortlist or all options/);
      assert.match(instructions, /For changing facts, give the source and when you checked/);
      assert.match(instructions, /attempts from confirmed outcomes/);
      assert.match(instructions, /When the owner specifies an exact response, return only that result/);
      assert.match(instructions, /Keep simple answers short/);
    }
  });

  test("both harnesses prefer reusable access even for one request and require separate consent for keys", () => {
    const h = botHome(mkdtempSync(join(tmpdir(), "empty-bot-")));
    for (const args of [claudeArgs(h, true), codexOverrides(h, true)]) {
      const instructions = args.join(" ");
      assert.match(instructions, /Even for a single request.*when a session expires/);
      const order = [
        "Reuse authorized access and existing sign-ins",
        "built-in connector via request_connector",
        "check the official API docs",
        "provider api",
        "env for a CLI",
        "browser sign-in alone only if lasting access cannot do the task or the owner prefers it",
      ];
      let start = 0;
      for (const step of order) {
        const found = instructions.indexOf(step, start);
        assert.notEqual(found, -1, step);
        start = found + step.length;
      }
      assert.match(instructions, /explicit permission before creating or saving a credential/);
      assert.match(instructions, /Signing in alone authorizes no new keys/);
      assert.match(instructions, /Never ask for a password or a sign-in code/);
    }
  });

  test("isolates automatic memory only for launches managed by Bucky", () => {
    const h = botHome(home("# Brew"));
    const settings = (bucky: boolean) => JSON.parse(claudeArgs(h, bucky).at(-1)!);
    assert.deepEqual(settings(true), { ...settings(false), autoMemoryEnabled: false });
    const memories = (bucky: boolean) => codexOverrides(h, bucky).filter(arg => /^(features\.memories|memories\.)/.test(arg));
    assert.deepEqual(memories(false), []);
    assert.deepEqual(memories(true), ["features.memories=false", "memories.use_memories=false", "memories.generate_memories=false"]);
  });

  test("leaves installed skills to the native discovery mechanisms", () => {
    const dir = home("# Brew");
    const skill = join(dir, ".codex", "skills", "sprite");
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), "Use sprite-env connectors");
    for (const args of [claudeArgs(botHome(dir)), codexOverrides(botHome(dir))]) {
      assert.doesNotMatch(args.join(" "), /skills\.config|permissions|deny|autoMemoryEnabled|features\.memories/);
    }
  });

  test("each harness's session command carries its adapter", () => {
    const dir = home("# Brew\n\nCalm.\n");
    const config: BoxConfig = {
      sprite: "brew-site",
      url: new URL("https://http--brew-site--default--bot-979.sprites.app/"),
      project: { name: "brew-site", dir: "/home/sprite/brew-site" },
      desk: new URL("wss://chat.example.workers.dev/v1/box/connect"),
      tools: new URL("https://tools.example.workers.dev/mcp"),
      telemetry: new URL("https://telemetry.example.workers.dev/otlp/v1/logs"),
      gateway: new URL("https://gateway.example.workers.dev/"),
      botToken: "bot-1",
      claude: "/usr/local/bin/claude",
      codex: "/usr/local/bin/codex",
      modelAuth: { kind: "subscription" },
      hold: { graceS: 60, processGraceS: 3600, doorbellPort: 8080, stuckS: 1800 },
      spriteEnv: null,
      home: join(dir, ".agents", "box"),
      land: { command: ["python3", "land.py"], runnerJson: join(dir, ".agents", "land", "runner.json") },
      skit: ["python3", "skit.py"],
      checkout: dir,
    };
    const claude = spawnSpec(config, { id: "s1", fresh: true }, false, { HOME: dir }).argv;
    assert.equal(claude[claude.indexOf("--append-system-prompt") + 1], "# Brew\n\nCalm.");
    const codex = codexArgs(config, "s1", null, null, dir);
    assert.ok(codex.includes(`developer_instructions=${JSON.stringify("# Brew\n\nCalm.")}`));
    assert.ok(!codex.some(arg => arg.startsWith("features.")));
  });
});
