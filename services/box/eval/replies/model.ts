import { spawnSync } from "node:child_process";
import type { Engine } from "./experiment.ts";

function command(exe: string, args: string[], cwd: string, input?: string) {
  const proc = spawnSync(exe, args, { cwd, input, encoding: "utf8", timeout: 180_000, maxBuffer: 4 * 1024 * 1024 });
  if (proc.status !== 0) throw proc.error ?? new Error(exe + " exited " + proc.status + ". Check login, quota and model availability.");
  return proc;
}

export function checkLogin(engine: Engine, cwd: string) {
  if (process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.CODEX_API_KEY)
    throw new Error("Use a subscription login without API key overrides");
  if (engine === "claude") {
    const auth = JSON.parse(command(engine, ["auth", "status", "--json"], cwd).stdout);
    if (!auth.loggedIn || auth.authMethod !== "claude.ai") throw new Error("Sign in with Claude first");
  } else {
    const { stdout, stderr } = command(engine, ["login", "status"], cwd);
    if (!(stdout + stderr).includes("Logged in using ChatGPT")) throw new Error("Sign in with ChatGPT first");
  }
}

export function answer(engine: Engine, model: string, effort: string, cwd: string, prompt: string, input: string) {
  if (engine === "claude") {
    const options = ["-p", "--model", model, "--effort", effort, "--tools", "", "--strict-mcp-config", "--disable-slash-commands",
      "--no-session-persistence", "--settings", '{"autoMemoryEnabled":false}', "--output-format", "json"];
    if (prompt) options.push("--append-system-prompt", prompt);
    const res = JSON.parse(command(engine, options, cwd, input).stdout);
    if (res.is_error || res.num_turns !== 1 || res.stop_reason !== "end_turn" || !res.modelUsage?.[model])
      throw new Error("Unexpected Claude result, tool turn or model");
    return { output: res.result, outputTokens: res.usage.output_tokens };
  }
  const options = ["exec", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--sandbox", "read-only", "--json",
    "-m", model, "-c", "model_reasoning_effort=" + JSON.stringify(effort), "-c", "features.shell_tool=false",
    "-c", 'web_search="disabled"', "-c", "features.memories=false"];
  if (prompt) options.push("-c", "developer_instructions=" + JSON.stringify(prompt));
  const events = command(engine, [...options, "-"], cwd, input).stdout.trim().split("\n").map(line => JSON.parse(line));
  const items = events.filter(e => e.type === "item.completed").map(e => e.item);
  if (items.some(i => !["reasoning", "agent_message"].includes(i.type)) || events.at(-1)?.type !== "turn.completed")
    throw new Error("Unexpected Codex result or tool use");
  const replies = items.filter(i => i.type === "agent_message");
  if (replies.length !== 1) throw new Error("Expected a single Codex response");
  return { output: replies[0].text, outputTokens: events.at(-1).usage.output_tokens };
}
