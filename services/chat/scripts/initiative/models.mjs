import { spawn } from "node:child_process";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const defaults = { codex: "gpt-6.3-astra", claude: "claude-sonnet-5-6" };

export function selectModels(engines = Object.keys(defaults), model) {
  if (!engines.length || new Set(engines).size !== engines.length || engines.some(e => !Object.hasOwn(defaults, e))) {
    throw Error("Choose distinct engines from codex,claude.");
  }
  if (model !== undefined && (engines.length !== 1 || !model.trim() || model.startsWith("-"))) {
    throw Error("Use --model <name> with a single --engines codex or --engines claude.");
  }
  return Object.fromEntries(engines.map(engine => [engine, model ?? defaults[engine]]));
}

export function modelArgs(engine, { urls, rules }, live, effort, model) {
  if (engine === "claude") {
    const mcpServers = Object.fromEntries(Object.entries(urls).map(([key, url]) => [key, {
      type: "http", url, headers: { Authorization: "Bearer ${EVAL_LOCAL_TOKEN}" },
    }]));
    const native = live ? ["ToolSearch", "WebSearch", "WebFetch"] : ["ToolSearch"];
    return ["-p", "--output-format", "stream-json", "--verbose", "--model", model, "--effort", effort,
      "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers }), "--no-session-persistence",
      "--tools", native.join(","), "--allowedTools", [...Object.keys(urls).map(key => "mcp__" + key), ...native].join(","),
      "--disable-slash-commands", "--setting-sources", "project", "--settings", '{"autoMemoryEnabled":false}',
      ...(rules ? ["--append-system-prompt", rules] : [])];
  }
  const set = (key, value) => ["-c", key + "=" + JSON.stringify(value)];
  return ["exec", "--json", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check", "--sandbox", "read-only",
    "-m", model, ...set("model_reasoning_effort", effort), ...set("web_search", live ? "live" : "disabled"),
    ...["shell_tool", "apps", "plugins", "hooks", "multi_agent", "memories"].flatMap(key => set("features." + key, false)),
    ...set("project_doc_max_bytes", 0), ...(rules ? set("developer_instructions", rules) : []),
    ...Object.entries(urls).flatMap(([key, url]) => [
      ...set("mcp_servers." + key + ".url", url), ...set("mcp_servers." + key + ".bearer_token_env_var", "EVAL_LOCAL_TOKEN"),
      ...set("mcp_servers." + key + ".default_tools_approval_mode", "approve"),
    ]), "-"];
}

function readEvents(engine, events, model) {
  if (engine === "claude") {
    const end = events.findLast(e => e.type === "result");
    const blocks = events.filter(e => e.type === "assistant").flatMap(e => e.message.content);
    const web = blocks.filter(c => ["WebSearch", "WebFetch"].includes(c.name)).map(c => c.input);
    const denied = (end?.permission_denials ?? []).map(e => e.tool_name);
    return { text: end?.result ?? "", web, denied, error: end && !end.is_error ? null : end?.result ?? "No result",
      model: Object.keys(end?.modelUsage ?? {})[0] ?? model };
  }
  const items = events.filter(e => e.type === "item.completed").map(e => e.item);
  const web = items.filter(i => i.type === "web_search").map(i => i.action ?? { query: i.query });
  const denied = items.filter(i => i.type === "mcp_tool_call" && i.error).map(i => i.server + "." + i.tool);
  const text = items.findLast(i => i.type === "agent_message")?.text ?? "";
  const error = events.some(e => e.type === "turn.completed") ? null : events.findLast(e => e.type === "error")?.message ?? "No result";
  return { model, text, web, denied, error };
}

export async function evaluate(engine, bot, live, effort, model) {
  const cwd = await mkdtemp(join(tmpdir(), "bucky-turn-"));
  const start = Date.now();
  try {
    const env = Object.fromEntries(["HOME", "PATH", "USER", "LANG", "TMPDIR", "SHELL", "LOGNAME"].filter(k => process.env[k]).map(k => [k, process.env[k]]));
    const child = spawn(engine, modelArgs(engine, bot, live, effort, model), {
      cwd, timeout: 135_000, stdio: "pipe",
      env: { ...env, EVAL_LOCAL_TOKEN: bot.secret, TZ: "Asia/Taipei", CLAUDE_CODE_DISABLE_CRON: "1", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    });
    let output = "", errors = "";
    child.stdout.setEncoding("utf8").on("data", s => output += s);
    child.stderr.setEncoding("utf8").on("data", s => errors += s);
    child.stdin.on("error", () => {});
    child.stdin.end(bot.input);
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const events = output.split("\n").flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
    const result = readEvents(engine, events, model);
    if (result.error || code !== 0) {
      const detail = [result.error, errors.slice(-450)].filter(Boolean).join(" ");
      throw Error(engine + " (" + code + ") " + (bot.secret ? detail.replaceAll(bot.secret, "[redacted]") : detail));
    }
    return { ...result, effort, elapsed: Date.now() - start };
  } finally {
    await rmdir(cwd).catch(() => {});
  }
}
