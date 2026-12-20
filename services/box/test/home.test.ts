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
  test("Claude Code gets the instructions as its system prompt and disables its private auto memory", () => {
    const dir = home("# Brew\n\nCalm.\n", MEMORY);
    assert.deepEqual(claudeArgs(botHome(dir)), [
      "--append-system-prompt",
      "# Brew\n\nCalm.",
      "--settings",
      JSON.stringify({
        autoMemoryEnabled: false,
        permissions: { deny: ["Skill(sprite)", "Skill(sprite *)", "Bash(sprite-env connectors *)", "Bash(/.sprite/bin/sprite-env connectors *)"] },
        pluginConfigs: { "cc-plugin-agents-md@builtin": { options: { instructionFiles: "claude-md-and-agents-md" } } },
      }),
    ]);
  });

  test("Codex gets the same instructions, its own memory off, and CLAUDE.md as a fallback", () => {
    assert.deepEqual(codexOverrides(botHome(home("# Brew\n\nCalm.\n", MEMORY))), [
      `developer_instructions=${JSON.stringify("# Brew\n\nCalm.")}`,
      "features.memories=false",
      'project_doc_fallback_filenames=["CLAUDE.md"]',
    ]);
  });

  test("gives both harnesses the Bucky connection policy even before the first settings sync", () => {
    const h = botHome(mkdtempSync(join(tmpdir(), "empty-bot-")));
    for (const args of [claudeArgs(h, true), codexOverrides(h, true)]) {
      assert.match(args.join(" "), /Bucky Connections is the only way/);
      assert.match(args.join(" "), /bucky storage/);
    }
  });

  test("excludes the machine's Sprite skill from Codex discovery", () => {
    const dir = home("# Brew");
    const skill = join(dir, ".codex", "skills", "sprite");
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), "Use sprite-env connectors");
    assert.ok(codexOverrides(botHome(dir)).includes(`skills.config=[{ path = "${skill}/SKILL.md", enabled = false }]`));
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
    assert.ok(codex.includes("features.memories=false"));
  });
});
