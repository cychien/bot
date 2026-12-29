import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  AuthError,
  INITIALIZE_LINE,
  type Reading,
  childEnv,
  choiceArgs,
  choiceLines,
  inTerminal,
  limitResetsAt,
  parseLine,
  resultOutcome,
  spawnSpec,
  detail,
  summary,
  telemetryEnv,
  translate,
  turnUsage,
  userLine,
} from "../src/claude.ts";
import type { BoxConfig } from "../src/config.ts";
import { exitOutcome } from "../src/harness/claude.ts";

const S = "11111111-1111-4111-8111-111111111111";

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
  home: "/home/sprite/.agents/box",
  land: { command: ["python3", "/home/sprite/.agents/skit/source/skills/shared/land/scripts/land.py"], runnerJson: "/home/sprite/.agents/land/runner.json" },
  skit: ["python3", "/home/sprite/.agents/skit/source/skit/skit.py"],
  checkout: "/home/sprite/.agents/skit/source",
};

const QUIET = { CLAUDE_CODE_DISABLE_CRON: "1", CLAUDE_CODE_SILENT_TURN_REMINDER_TURNS: "1000000" };
const TELEMETRY = {
  CLAUDE_CODE_ENABLE_TELEMETRY: "1",
  OTEL_LOGS_EXPORTER: "otlp",
  OTEL_METRICS_EXPORTER: "none",
  OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/json",
  OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://telemetry.example.workers.dev/otlp/v1/logs",
  OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer bot-1",
  OTEL_LOGS_EXPORT_INTERVAL: "10000",
  BOT_GATEWAY_URL: "https://gateway.example.workers.dev",
};

describe("spawning", () => {
  test("a fresh session starts with --session-id, a known one with --resume, both in the project folder", () => {
    const fresh = spawnSpec(config, { id: S, fresh: true }, false, { HOME: "/home/sprite" });
    assert.deepEqual(fresh.argv, [
      "/usr/local/bin/claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--replay-user-messages", "--include-partial-messages", "--session-id", S, "--mcp-config",
      `{"mcpServers":{"tools":{"type":"http","url":"https://tools.example.workers.dev/mcp","headers":{"Authorization":"Bearer \${BOT_TOKEN}","X-Session":"${S}"}}}}`,
      "--settings",
      '{"pluginConfigs":{"cc-plugin-agents-md@builtin":{"options":{"instructionFiles":"claude-md-and-agents-md"}}}}',
    ]);
    assert.equal(fresh.cwd, "/home/sprite/brew-site");
    assert.deepEqual(spawnSpec(config, { id: S, fresh: false }, true, {}).argv.slice(9, 11), ["--resume", S]);
    const offered = spawnSpec(config, { id: S, fresh: true }, false, {}, { url: "http://127.0.0.1:4100", secret: "s3cret" });
    assert.deepEqual(JSON.parse(offered.argv[offered.argv.indexOf("--mcp-config") + 1]!).mcpServers.chat, {
      type: "http",
      url: `http://127.0.0.1:4100/mcp/${S}`,
      headers: { Authorization: "Bearer ${BOX_CHAT_SECRET}" },
      timeout: 900_000,
    });
    assert.deepEqual(JSON.parse(offered.argv[offered.argv.indexOf("--mcp-config") + 1]!).mcpServers.bucky, {
      type: "http",
      url: `http://127.0.0.1:4100/bucky/${S}`,
      headers: { Authorization: "Bearer ${BOX_CHAT_SECRET}" },
    });
    assert.equal(offered.env.BOX_CHAT_SECRET, "s3cret");
    assert.equal(offered.argv.join(" ").includes("s3cret"), false);
    assert.equal(JSON.parse(fresh.argv[fresh.argv.indexOf("--mcp-config") + 1]!).mcpServers.chat, undefined);
  });

  test("the owner's model and effort start the process; Claude Code's default is left alone", () => {
    assert.deepEqual(spawnSpec(config, { id: S, fresh: true }, false, {}, null, { model: "opus", effort: "high" }).argv.slice(-4), ["--model", "opus", "--effort", "high"]);
    assert.deepEqual(spawnSpec(config, { id: S, fresh: true }, false, {}, null, { model: "haiku", effort: null }).argv.slice(-2), ["--model", "haiku"]);
    assert.equal(spawnSpec(config, { id: S, fresh: true }, false, {}, null, { model: null, effort: null }).argv.includes("--model"), false);
  });

  test("a live process switches model and effort with the control requests /model sends, and only what changed", () => {
    const requests = (lines: string) => lines.split("\n").filter(Boolean).map((l) => JSON.parse(l).request);
    assert.deepEqual(requests(choiceLines({ model: null, effort: null }, { model: "opus", effort: "low" })), [
      { subtype: "set_model", model: "opus" },
      { subtype: "apply_flag_settings", settings: { effortLevel: "low" } },
    ]);
    assert.deepEqual(requests(choiceLines({ model: "opus", effort: "low" }, { model: null, effort: "low" })), [{ subtype: "set_model" }]);
    assert.deepEqual(requests(choiceLines({ model: "opus", effort: "low" }, { model: "opus", effort: null })), [{ subtype: "apply_flag_settings", settings: { effortLevel: null } }]);
    assert.equal(choiceLines({ model: "opus", effort: "low" }, { model: "opus", effort: "low" }), "");
    assert.deepEqual(requests(INITIALIZE_LINE), [{ subtype: "initialize" }]);
  });

  test("a default model choice stays native on launch and when switching back", () => {
    assert.deepEqual(choiceArgs({ model: null, effort: null }), []);
    assert.deepEqual(choiceArgs({ model: "default", effort: "low" }), ["--effort", "low"]);
    assert.equal(choiceLines({ model: null, effort: null }, { model: "default", effort: null }), "");
    const reset = choiceLines({ model: "sonnet", effort: null }, { model: "default", effort: null });
    assert.deepEqual(JSON.parse(reset).request, { subtype: "set_model" });
  });

  test("telemetry goes to the telemetry service under the bot token, logs only", () => {
    assert.deepEqual(telemetryEnv(config), TELEMETRY);
  });

  test("subscription: every ANTHROPIC_* name, provider switch, and other credential is removed, the OAuth token and the rest stay", () => {
    const env = childEnv(
      {
        PATH: "/usr/bin",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth",
        ANTHROPIC_API_KEY: "k",
        ANTHROPIC_AUTH_TOKEN: "t",
        ANTHROPIC_BASE_URL: "https://x",
        ANTHROPIC_CUSTOM_HEADERS: "h: 1",
        CLAUDE_CODE_USE_BEDROCK: "1",
        AUTORUN_BOUNDARY_PID: "42",
        CLAUDE_CODE_USE_VERTEX: "1",
        CLAUDE_CODE_USE_FOUNDRY: "1",
        CLAUDE_CODE_USE_ANTHROPIC_AWS: "1",
        CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: "1",
        CLAUDE_CODE_USE_MANTLE: "1",
        CLAUDE_CODE_USE_GATEWAY: "1",
        CLAUDE_CODE_SKIP_BEDROCK_AUTH: "1",
        CLAUDE_CODE_SKIP_VERTEX_AUTH: "1",
        CLAUDE_CODE_SKIP_FOUNDRY_AUTH: "1",
        CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH: "1",
        CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH: "1",
        CLAUDE_CODE_SKIP_MANTLE_AUTH: "1",
        AWS_BEARER_TOKEN_BEDROCK: "bedrock",
        CLAUDE_CODE_GATEWAY_TOKEN: "gw",
        CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR: "3",
        CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: "4",
        ANTHROPIC_FOUNDRY_API_KEY: "foundry",
        ANTHROPIC_AWS_API_KEY: "aws",
        CLAUDE_CODE_USE_POWERSHELL_TOOL: "0",
        AWS_REGION: "us-east-1",
        ANTHROPIC_MODEL: "opus",
        ANTHROPIC_SMALL_FAST_MODEL: "haiku",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "sonnet",
        ANTHROPIC_BETAS: "x",
        UNSET: undefined,
      },
      { kind: "subscription" },
      config,
    );
    assert.deepEqual(env, {
      ...QUIET,
      PATH: "/usr/bin",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth",
      CLAUDE_CODE_USE_POWERSHELL_TOOL: "0",
      AWS_REGION: "us-east-1",
      ...TELEMETRY,
      BOT_TOKEN: "bot-1",
    });
  });

  test("api-key: the key comes from keyEnv, every OAuth credential and provider switch is removed, the base URL is set when given", () => {
    const env = childEnv(
      {
        CLAUDE_CODE_OAUTH_TOKEN: "oauth",
        CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3",
        CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "refresh",
        CLAUDE_CODE_USE_FOUNDRY: "1",
        ANTHROPIC_AUTH_TOKEN: "t",
        CRON_KEY: "sk-1",
        ANTHROPIC_BASE_URL: "https://stray",
        ANTHROPIC_MODEL: "opus",
      },
      { kind: "api-key", keyEnv: "CRON_KEY", baseUrl: "https://gateway.ai.cloudflare.com/v1/a/g/anthropic" },
      config,
    );
    assert.deepEqual(env, {
      ...QUIET,
      CRON_KEY: "sk-1",
      ANTHROPIC_API_KEY: "sk-1",
      ANTHROPIC_BASE_URL: "https://gateway.ai.cloudflare.com/v1/a/g/anthropic",
      ...TELEMETRY,
      BOT_TOKEN: "bot-1",
    });
    const plain = childEnv({ CRON_KEY: "sk-1", ANTHROPIC_BASE_URL: "https://stray" }, { kind: "api-key", keyEnv: "CRON_KEY", baseUrl: null }, config);
    assert.equal(plain.ANTHROPIC_BASE_URL, undefined);
    assert.throws(() => childEnv({}, { kind: "api-key", keyEnv: "CRON_KEY", baseUrl: null }, config), AuthError);
    const named = childEnv({ ANTHROPIC_API_KEY: "sk-2", ANTHROPIC_CUSTOM_HEADERS: "h: 1" }, { kind: "api-key", keyEnv: "ANTHROPIC_API_KEY", baseUrl: null }, config);
    assert.deepEqual(named, { ...QUIET, ANTHROPIC_API_KEY: "sk-2", ...TELEMETRY, BOT_TOKEN: "bot-1" });
  });

  test("gateway: the machine's placeholders and git route replace every credential, and an unknown sign-in refuses to spawn", () => {
    const gateway = { ...config, modelAuth: { kind: "gateway" } as const };
    const machine = {
      claude: { env: { ANTHROPIC_BASE_URL: "https://gw/model/anthropic", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-bucky-bot-1" } },
      codex: null,
      git: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url.https://gw/git/.insteadOf", GIT_CONFIG_VALUE_0: "https://github.com/" },
    };
    const env = childEnv({ PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: "real-oauth", ANTHROPIC_API_KEY: "real-key" }, gateway.modelAuth, gateway, machine);
    assert.deepEqual(env, { PATH: "/usr/bin", ...QUIET, ...machine.claude.env, ...machine.git, ...TELEMETRY, BOT_TOKEN: "bot-1" });
    assert.throws(() => childEnv({}, gateway.modelAuth, gateway, null), /has not said how this bot signs in/);
    assert.throws(() => childEnv({}, gateway.modelAuth, gateway, { ...machine, claude: null }), /no Claude sign-in/);
    const spec = spawnSpec(gateway, { id: S, fresh: true }, false, {}, null, { model: null, effort: null }, machine);
    assert.ok(!spec.argv.includes("--model"));
    const chosen = spawnSpec(gateway, { id: S, fresh: true }, false, {}, null, { model: "haiku", effort: null }, machine);
    assert.equal(chosen.argv[chosen.argv.indexOf("--model") + 1], "haiku");
  });

  test("a user line is one stream-json message and a newline", () => {
    assert.equal(userLine('say "hi"'), '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"say \\"hi\\""}]}}\n');
  });
});

describe("reading stream-json", () => {
  test("the shapes a real claude prints are narrowed; tool results, partial events, and noise are skipped", () => {
    assert.deepEqual(parseLine('{"type":"system","subtype":"init","session_id":"s","tools":[]}'), { type: "system", subtype: "init", session_id: "s", commands: [], skills: [] });
    assert.deepEqual(
      parseLine('{"type":"system","subtype":"init","session_id":"s","slash_commands":["seo-data","compact","doctor","__remote"],"terminal_slash_commands":["doctor"],"skills":["seo-data"]}'),
      { type: "system", subtype: "init", session_id: "s", commands: ["seo-data", "compact"], skills: ["seo-data"] },
    );
    assert.deepEqual(parseLine('{"type":"user","message":{},"isReplay":true}'), { type: "user", isReplay: true, uuid: null });
    assert.equal(parseLine('{"type":"user","message":{"content":[{"type":"tool_result"}]}}'), null);
    assert.deepEqual(
      parseLine(
        '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu1","content":"3 passed"},' +
          '{"type":"tool_result","tool_use_id":"tu2","is_error":true,"content":[{"type":"text","text":"no such file"},{"type":"image","source":{}}]}]}}',
      ),
      { type: "results", results: [{ id: "tu1", text: "3 passed", failed: false }, { id: "tu2", text: "no such file\n[image]", failed: true }] },
    );
    assert.equal(parseLine('{"type":"stream_event","event":{"type":"content_block_delta"}}'), null);
    assert.deepEqual(
      parseLine(
        JSON.stringify({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: "r",
            response: {
              models: [
                { value: "opus", displayName: "Opus", description: "Opus 5.5", supportsEffort: true, supportedEffortLevels: ["low", "max", "Ultra!"] },
                { value: "haiku", displayName: "Haiku", description: "Haiku 4.5", supportedEffortLevels: ["low"] },
              ],
            },
          },
        }),
      ),
      { type: "models", models: [{ value: "opus", name: "Opus", description: "Opus 5.5", efforts: ["low", "max"] }, { value: "haiku", name: "Haiku", description: "Haiku 4.5", efforts: [] }] },
    );
    assert.deepEqual(parseLine('{"type":"control_response","response":{"subtype":"success","request_id":"r"}}'), { type: "control", id: "r", cut: false, failed: false });
    // What a real claude 2.1.358 answers to `interrupt` with `send_now`, and prints about a message it was sent.
    assert.deepEqual(parseLine('{"type":"control_response","response":{"subtype":"success","request_id":"r","response":{"still_queued":["u1"],"send_now":"stopped"}}}'), { type: "control", id: "r", cut: true, failed: false });
    assert.deepEqual(parseLine('{"type":"control_response","response":{"subtype":"success","request_id":"r","response":{"still_queued":[],"send_now":"nothing_waiting"}}}'), { type: "control", id: "r", cut: false, failed: false });
    assert.equal(parseLine('{"type":"command_lifecycle","command_uuid":"u1","state":"queued","uuid":"l1","session_id":"s"}'), null);
    assert.deepEqual(parseLine('{"type":"command_lifecycle","command_uuid":"u1","state":"started","uuid":"l2","session_id":"s"}'), { type: "read", uuid: "u1" });
    assert.equal(parseLine("not json"), null);
    assert.equal(parseLine("[1,2]"), null);
    assert.deepEqual(
      parseLine('{"type":"assistant","message":{"content":[{"type":"text","text":"hi"},{"type":"thinking"},{"type":"tool_use","id":"tu1","name":"Bash","input":{"command":"ls"}}]}}'),
      { type: "assistant", content: [{ type: "text", text: "hi" }, { type: "tool_use", id: "tu1", name: "Bash", input: { command: "ls" } }], subagent: false },
    );
    assert.equal((parseLine('{"type":"assistant","parent_tool_use_id":"tu9","message":{"content":[]}}') as { subagent: boolean }).subagent, true);
    assert.equal(parseLine('{"type":"assistant","error":"server_error","is_api_error_message":true,"message":{"model":"<synthetic>","content":[{"type":"text","text":"API Error: 503"}]}}'), null);
    // The lifecycle a real claude 2.1.286 printed for a background shell and a background subagent.
    assert.deepEqual(parseLine('{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"b1","task_type":"local_bash","description":"sleep 12"},{"task_id":"a1","task_type":"local_agent"}]}'), { type: "tasks", tasks: ["b1", "a1"] });
    assert.deepEqual(parseLine('{"type":"system","subtype":"background_tasks_changed","tasks":[]}'), { type: "tasks", tasks: [] });
    assert.deepEqual(parseLine('{"type":"system","subtype":"task_started","task_id":"b1","tool_use_id":"tu1","description":"sleep 12","is_backgrounded":true,"task_type":"local_bash"}'), { type: "task", id: "b1", toolUseId: "tu1" });
    assert.equal(parseLine('{"type":"system","subtype":"task_started","task_id":"b2","owned_by_subagent":true,"tool_use_id":"tu2","is_backgrounded":false,"task_type":"local_bash"}'), null);
    assert.deepEqual(parseLine('{"type":"system","subtype":"task_progress","task_id":"a1","usage":{"total_tokens":11006}}'), { type: "task_progress" });
    assert.deepEqual(
      parseLine(
        '{"type":"result","subtype":"success","is_error":false,"duration_ms":1200,"result":"done","total_cost_usd":0.05,' +
          '"usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":300,"cache_creation_input_tokens":40}}',
      ),
      {
        type: "result",
        isError: false,
        subtype: "success",
        result: "done",
        totalCostUsd: 0.05,
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 300, cacheCreationTokens: 40 },
        durationMs: 1200,
        own: false,
      },
    );
    assert.equal((parseLine('{"type":"result","subtype":"success","origin":{"kind":"task-notification","producer":"session-task"}}') as { own: boolean }).own, true);
  });

  test("a turn reads as started once, progress per assistant message, then finished with its own usage", () => {
    let reading: Reading = { turn: "t1", started: false, totals: { usd: 0.1, input: 100, output: 10, cacheRead: 0, cacheCreation: 0 }, draft: "", printed: "", compacting: null };
    const replay = translate({ type: "user", isReplay: true, uuid: null }, reading, S, 1000);
    assert.deepEqual(replay.emits, [{ t: "started", turn: "t1", session: S, at: 1000 }]);
    reading = replay.reading;
    assert.deepEqual(translate({ type: "user", isReplay: true, uuid: null }, reading, S, 1001).emits, []);
    const assistant = translate(
      {
        type: "assistant",
        content: [
          { type: "text", text: "Looking." },
          { type: "text", text: "  " },
          { type: "tool_use", id: "tu1", name: "Edit", input: { file_path: "/a/plan.md", old_string: "a\nb", new_string: "c" } },
        ],
        subagent: false,
      },
      reading,
      S,
      1002,
    );
    assert.deepEqual(assistant.emits, [
      { t: "progress", turn: "t1", steps: [{ kind: "text", text: "Looking." }, { kind: "tool", name: "Edit", summary: "plan.md", id: "tu1", detail: "/a/plan.md\n\n- a\n- b\n+ c" }] },
    ]);
    const output = translate({ type: "results", results: [{ id: "tu1", text: "x".repeat(2500), failed: false }] }, reading, S, 1002);
    assert.deepEqual(output.emits, [{ t: "progress", turn: "t1", steps: [{ kind: "result", id: "tu1", text: "x".repeat(1999) + "…", failed: false }] }]);
    const result = translate(
      { type: "result", isError: false, subtype: "success", result: "All set.", totalCostUsd: 0.25, usage: { inputTokens: 160, outputTokens: 30, cacheReadTokens: 7, cacheCreationTokens: 0 }, durationMs: 900, own: false },
      reading,
      S,
      1003,
    );
    assert.deepEqual(result.emits, [
      {
        t: "finished",
        turn: "t1",
        outcome: { kind: "done" },
        reply: "All set.",
        usage: { apiEquivalentUsd: 0.15, inputTokens: 60, outputTokens: 20, cacheReadTokens: 7, cacheCreationTokens: 0, durationMs: 900 },
        at: 1003,
      },
    ]);
    assert.deepEqual(result.reading, { turn: null, started: false, totals: { usd: 0.25, input: 160, output: 30, cacheRead: 7, cacheCreation: 0 }, draft: "", printed: "", compacting: null });
  });

  test("partial messages stream the current assistant message's text, starting over with each message", () => {
    let reading: Reading = { turn: "t1", started: true, totals: null, draft: "", printed: "", compacting: null };
    const lines = [
      '{"type":"stream_event","event":{"type":"message_start","message":{}}}',
      '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}}',
      '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{"}}}',
      '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}}',
      '{"type":"stream_event","event":{"type":"message_start","message":{}}}',
      '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Done."}}}',
    ];
    const emitted = [];
    for (const line of lines) {
      const message = parseLine(line);
      if (!message) continue;
      const step = translate(message, reading, S, 1);
      emitted.push(...step.emits);
      reading = step.reading;
    }
    assert.deepEqual(emitted, [
      { t: "delta", turn: "t1", text: "Hel" },
      { t: "delta", turn: "t1", text: "Hello" },
      { t: "delta", turn: "t1", text: "Done." },
    ]);
    const idle: Reading = { turn: null, started: false, totals: null, draft: "", printed: "", compacting: null };
    assert.deepEqual(translate({ type: "partial", start: false, text: "x" }, idle, S, 1).emits, []);
  });

  test("a compaction is a step from its start to its end, and starts a turn whose message was not echoed yet", () => {
    let reading: Reading = { turn: "t1", started: false, totals: null, draft: "", printed: "", compacting: null };
    const emitted = [];
    for (const line of [
      '{"type":"system","subtype":"status","status":null,"uuid":"s0"}',
      '{"type":"system","subtype":"status","status":"compacting","uuid":"s1"}',
      '{"type":"system","subtype":"status","status":null,"compact_result":"failed","compact_error":"API Error","uuid":"s2"}',
      '{"type":"system","subtype":"status","status":"requesting","uuid":"s3"}',
      '{"type":"user","message":{},"isReplay":true,"uuid":"u1"}',
    ]) {
      const message = parseLine(line);
      if (!message) continue;
      const step = translate(message, reading, S, 5);
      emitted.push(...step.emits);
      reading = step.reading;
    }
    assert.deepEqual(emitted, [
      { t: "started", turn: "t1", session: S, at: 5 },
      { t: "progress", turn: "t1", steps: [{ kind: "tool", id: "s1", name: "context compaction", summary: "" }] },
      { t: "progress", turn: "t1", steps: [{ kind: "result", id: "s1", text: "", failed: true }] },
    ]);
  });

  test("a command whose result says nothing replies with what it told the owner", () => {
    const line = (said: string) => JSON.stringify({ type: "user", isReplay: true, uuid: "u", message: { role: "user", content: `<local-command-stdout>${said}</local-command-stdout>` } });
    const result = (words: string) => parseLine(JSON.stringify({ type: "result", subtype: "success", result: words }))!;
    const running: Reading = { turn: "t1", started: true, totals: null, draft: "", printed: "", compacting: null };
    const reply = (said: string, words: string) => {
      const { reading } = translate(parseLine(line(said))!, running, S, 1);
      const end = translate(result(words), reading, S, 2);
      assert.equal(end.reading.printed, "");
      return (end.emits[0] as { reply: string }).reply;
    };
    assert.equal(reply("Compacted ", ""), "Compacted");
    assert.equal(reply("Compacted ", "Here is more."), "Here is more.");
    assert.equal(reply("", ""), "");
  });

  test("output with no turn in flight only moves the totals", () => {
    const idle: Reading = { turn: null, started: false, totals: null, draft: "", printed: "", compacting: null };
    assert.deepEqual(translate({ type: "user", isReplay: true, uuid: null }, idle, S, 1).emits, []);
    assert.deepEqual(translate({ type: "assistant", content: [{ type: "text", text: "x" }], subagent: false }, idle, S, 1).emits, []);
    const r = translate({ type: "result", isError: false, subtype: "success", result: "", totalCostUsd: 1, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheCreationTokens: 1 }, durationMs: 1, own: false }, idle, S, 1);
    assert.deepEqual(r, { emits: [], reading: { turn: null, started: false, totals: { usd: 1, input: 1, output: 1, cacheRead: 1, cacheCreation: 1 }, draft: "", printed: "", compacting: null } });
  });

  test("usage is the difference between cumulative totals; the first result and a counter that went down count whole", () => {
    const after = { usd: 0.3, input: 50, output: 9, cacheRead: 1000, cacheCreation: 20 };
    assert.deepEqual(turnUsage(null, after, 5), { apiEquivalentUsd: 0.3, inputTokens: 50, outputTokens: 9, cacheReadTokens: 1000, cacheCreationTokens: 20, durationMs: 5 });
    assert.deepEqual(turnUsage({ usd: 0.1, input: 20, output: 9, cacheRead: 2000, cacheCreation: 0 }, after, 5), {
      apiEquivalentUsd: 0.2,
      inputTokens: 30,
      outputTokens: 0,
      cacheReadTokens: 1000,
      cacheCreationTokens: 20,
      durationMs: 5,
    });
  });

  test("a tool call reads as a few words, never its contents", () => {
    assert.deepEqual(summary("Bash", { command: "git status\nrm -rf /" }), { kind: "tool", name: "Bash", summary: "git status" });
    assert.equal(detail("Bash", { command: "git status\nrm -rf /" }), "git status\nrm -rf /");
    assert.equal(detail("Write", { file_path: "/repo/a.ts", content: "const a = 1;" }), "/repo/a.ts\n\nconst a = 1;");
    assert.equal(detail("Grep", { pattern: "TODO", path: "src" }), "TODO  src");
    assert.equal(detail("Skill", { skill: "seo-data", args: "connect" }), "seo-data connect");
    assert.deepEqual(summary("Skill", { skill: "seo-data", args: "connect" }), { kind: "tool", name: "Skill", summary: "seo-data" });
    assert.equal(detail("mcp__tools__run", { code: "async () => 1" }), "async () => 1");
    assert.equal(detail("TaskStop", { task_id: "b1" }), '{\n  "task_id": "b1"\n}');
    assert.deepEqual(summary("Bash", { command: "x".repeat(80) }), { kind: "tool", name: "Bash", summary: "x".repeat(59) + "…" });
    assert.deepEqual(summary("Write", { file_path: "/repo/src/a.ts", content: "secret" }), { kind: "tool", name: "Write", summary: "a.ts" });
    assert.deepEqual(summary("Grep", { pattern: "TODO" }), { kind: "tool", name: "Grep", summary: "TODO" });
    assert.deepEqual(summary("WebFetch", { url: "https://docs.fly.io/sprites?x=1" }), { kind: "tool", name: "WebFetch", summary: "docs.fly.io" });
    assert.deepEqual(summary("WebFetch", { url: "not a url" }), { kind: "tool", name: "WebFetch", summary: "" });
    assert.deepEqual(summary("Task", { description: "Find the bug", prompt: "long" }), { kind: "tool", name: "Task", summary: "Find the bug" });
    assert.deepEqual(summary("mcp__tools__run", { code: "await x()" }), { kind: "tool", name: "tools.run", summary: "" });
    assert.deepEqual(summary("TodoWrite", null), { kind: "tool", name: "TodoWrite", summary: "" });
  });
});

describe("outcomes", () => {
  const NOW = Date.UTC(2026, 11, 6, 10, 0);

  test("limits and the terminal lock are read off errors and short notices only", () => {
    assert.deepEqual(resultOutcome("You've hit your limit · resets 3pm (UTC)", true, "error", NOW), { kind: "limited", until: Date.UTC(2026, 11, 6, 15, 0) });
    assert.deepEqual(resultOutcome("Claude AI usage limit reached|1796570000", false, "success", NOW), { kind: "limited", until: 1796570000_000 });
    assert.deepEqual(resultOutcome("Session abc is already in use by another process", true, "error", NOW), { kind: "in-terminal" });
    assert.deepEqual(resultOutcome("boom", true, "error_during_execution", NOW), { kind: "error", message: "boom" });
    assert.deepEqual(resultOutcome("", true, "error_max_turns", NOW), { kind: "error", message: "error_max_turns" });
    assert.deepEqual(resultOutcome("All good.", false, "success", NOW), { kind: "done" });
    const essay = "When you've hit your usage limit, the CLI says so. ".repeat(12);
    assert.deepEqual(resultOutcome(essay, false, "success", NOW), { kind: "done" });
  });

  test("reset times: epoch, a clock time in a named zone, the next day when it passed, and none", () => {
    assert.equal(limitResetsAt("resets 9am (Asia/Taipei)", NOW), Date.UTC(2026, 11, 7, 1, 0));
    assert.equal(limitResetsAt("limit resets at 11:30pm", NOW), Date.UTC(2026, 11, 6, 23, 30));
    assert.equal(limitResetsAt("resets 12am (UTC)", NOW), Date.UTC(2026, 11, 7, 0, 0));
    assert.equal(limitResetsAt("resets 10am (UTC)", NOW), Date.UTC(2026, 11, 7, 10, 0));
    assert.equal(limitResetsAt("resets 3pm (Not/AZone)", NOW), null);
    assert.equal(limitResetsAt("usage limit reached", NOW), null);
  });

  test("the terminal lock in Claude Code's words", () => {
    assert.equal(inTerminal("Error: Session 1234 is already in use by another process."), true);
    assert.equal(inTerminal("This conversation is already open in another terminal"), true);
    assert.equal(inTerminal("already running in another process"), true);
    assert.equal(inTerminal("No conversation found with session ID: 1234"), false);
  });

  test("a process that ends mid-turn: stopped, refused, limited, never started, or interrupted", () => {
    const started = { ending: null, reading: { turn: "t", started: true, totals: null, draft: "" } } as const;
    const unstarted = { ending: null, reading: { turn: "t", started: false, totals: null, draft: "" } } as const;
    assert.deepEqual(exitOutcome({ ...started, ending: "stop" }, null, "SIGTERM", "", NOW), { kind: "stopped" });
    assert.deepEqual(exitOutcome(unstarted, 1, null, "Session x is already in use by another process\n", NOW), { kind: "in-terminal" });
    assert.deepEqual(exitOutcome(started, 1, null, "usage limit reached|1796570000", NOW), { kind: "limited", until: 1796570000_000 });
    assert.deepEqual(exitOutcome(unstarted, 1, null, "a\nb\nc\nNo conversation found with session ID: x\n", NOW), {
      kind: "error",
      message: "b\nc\nNo conversation found with session ID: x",
    });
    assert.deepEqual(exitOutcome(unstarted, null, "SIGKILL", "", NOW), { kind: "error", message: "Claude Code exited (SIGKILL) before it took the turn." });
    assert.deepEqual(exitOutcome(started, 137, null, "", NOW), { kind: "interrupted" });
  });
});
