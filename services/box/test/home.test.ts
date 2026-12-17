// The bot's home read the same way by every harness: Claude Code and Codex start a session with the same soul and
// instructions, from the same tree, and keep one memory.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { BoxConfig } from "../src/config.ts";
import { spawnSpec } from "../src/claude.ts";
import { codexArgs } from "../src/harness/codex.ts";
import { botHome, claudeArgs, codexOverrides, sessionInstructions } from "../src/home.ts";

function home(soul: string, agents: string, memory?: string) {
  const dir = mkdtempSync(join(tmpdir(), "bot-home-"));
  mkdirSync(join(dir, ".agents", "memory"), { recursive: true });
  writeFileSync(join(dir, ".agents", "SOUL.md"), soul);
  writeFileSync(join(dir, ".agents", "AGENTS.md"), agents);
  if (memory !== undefined) writeFileSync(join(dir, ".agents", "memory", "MEMORY.md"), memory);
  return dir;
}

const MEMORY = "# Memory\n- [Owner](owner.md): prefers Chinese\n";

describe("sessionInstructions", () => {
  test("puts the soul before the instructions, and the memory index last when asked", () => {
    const h = botHome(home("Calm.\n", "# Brew\n\nBe brief.\n", MEMORY));
    assert.equal(sessionInstructions(h, false), "Calm.\n\n# Brew\n\nBe brief.");
    assert.equal(sessionInstructions(h, true), "Calm.\n\n# Brew\n\nBe brief.\n\n## What you remember\n\n# Memory\n- [Owner](owner.md): prefers Chinese");
  });

  test("leaves out an empty soul and an index with nothing in it", () => {
    const h = botHome(home("", "# Brew\n", "# Memory\n"));
    assert.equal(sessionInstructions(h, true), "# Brew");
  });

  test("is empty on a machine the box has not synced yet", () => {
    assert.equal(sessionInstructions(botHome(mkdtempSync(join(tmpdir(), "bot-home-"))), true), "");
  });
});

describe("adapters", () => {
  test("Claude Code gets the instructions as its system prompt and keeps its own memory in the shared store", () => {
    const dir = home("Calm.\n", "# Brew\n", MEMORY);
    assert.deepEqual(claudeArgs(botHome(dir)), [
      "--append-system-prompt",
      "Calm.\n\n# Brew",
      "--settings",
      JSON.stringify({
        autoMemoryDirectory: join(dir, ".agents", "memory"),
        pluginConfigs: { "cc-plugin-agents-md@builtin": { options: { instructionFiles: "claude-md-and-agents-md" } } },
      }),
    ]);
  });

  test("Codex gets the same instructions with the memory index, its own memory off, and CLAUDE.md as a fallback", () => {
    assert.deepEqual(codexOverrides(botHome(home("Calm.\n", "# Brew\n", MEMORY))), [
      `developer_instructions=${JSON.stringify("Calm.\n\n# Brew\n\n## What you remember\n\n# Memory\n- [Owner](owner.md): prefers Chinese")}`,
      "features.memories=false",
      'project_doc_fallback_filenames=["CLAUDE.md"]',
    ]);
  });

  test("each harness's session command carries its adapter", () => {
    const dir = home("Calm.\n", "# Brew\n");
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
    assert.equal(claude[claude.indexOf("--append-system-prompt") + 1], "Calm.\n\n# Brew");
    const codex = codexArgs(config, "s1", null, null, dir);
    assert.ok(codex.includes(`developer_instructions=${JSON.stringify("Calm.\n\n# Brew")}`));
    assert.ok(codex.includes("features.memories=false"));
  });
});
