import { describe, expect, it } from "vitest";
import { answer, type ToolSurface } from "../src/mcp";

const surface: ToolSurface = {
  name: "tools",
  version: "9.9.9",
  instructions: "Use run.",
  tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }],
  async call(name, args) {
    if ((args as { boom?: boolean }).boom) throw new Error("it broke");
    return { text: `${name}:${JSON.stringify(args)}`, structured: { args }, isError: false };
  },
};

describe("answer", () => {
  it("initializes with the asked version when it is supported, and its own otherwise", async () => {
    expect(await answer({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, surface)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "tools", version: "9.9.9" }, instructions: "Use run." },
    });
    const later = await answer({ jsonrpc: "2.0", id: "a", method: "initialize", params: { protocolVersion: "2099-01-01" } }, surface);
    expect(later).toMatchObject({ id: "a", result: { protocolVersion: "2025-06-18" } });
    const none = await answer({ jsonrpc: "2.0", id: 2, method: "initialize" }, surface);
    expect(none).toMatchObject({ result: { protocolVersion: "2025-06-18" } });
  });

  it("answers no notification, and pings with an empty result", async () => {
    expect(await answer({ jsonrpc: "2.0", method: "notifications/initialized" }, surface)).toBeNull();
    expect(await answer({ jsonrpc: "2.0", method: "tools/call", params: { name: "echo" } }, surface)).toBeNull();
    expect(await answer({ jsonrpc: "2.0", id: 0, method: "ping" }, surface)).toEqual({ jsonrpc: "2.0", id: 0, result: {} });
  });

  it("lists the surface's tools", async () => {
    expect(await answer({ jsonrpc: "2.0", id: 3, method: "tools/list" }, surface)).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: { tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }] },
    });
  });

  it("calls a tool, with empty arguments when none are sent", async () => {
    expect(await answer({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "echo", arguments: { x: 1 } } }, surface)).toEqual({
      jsonrpc: "2.0",
      id: 4,
      result: { content: [{ type: "text", text: 'echo:{"x":1}' }], structuredContent: { args: { x: 1 } }, isError: false },
    });
    expect(await answer({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "echo" } }, surface)).toMatchObject({
      result: { content: [{ type: "text", text: "echo:{}" }] },
    });
  });

  it("answers a tool that throws as a tool error the model reads", async () => {
    expect(await answer({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "echo", arguments: { boom: true } } }, surface)).toEqual({
      jsonrpc: "2.0",
      id: 6,
      result: { content: [{ type: "text", text: "it broke" }], structuredContent: { error: "it broke" }, isError: true },
    });
  });

  it("refuses unknown tools, unknown methods, and messages that are not JSON-RPC", async () => {
    expect(await answer({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "nope" } }, surface)).toEqual({
      jsonrpc: "2.0",
      id: 7,
      error: { code: -32602, message: "Unknown tool: nope." },
    });
    expect(await answer({ jsonrpc: "2.0", id: 8, method: "resources/list" }, surface)).toEqual({
      jsonrpc: "2.0",
      id: 8,
      error: { code: -32601, message: "Method not found: resources/list." },
    });
    const invalid = { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Not a JSON-RPC 2.0 request." } };
    expect(await answer([{ jsonrpc: "2.0", id: 9, method: "ping" }], surface)).toEqual(invalid);
    expect(await answer({ jsonrpc: "1.0", id: 10, method: "ping" }, surface)).toEqual({ ...invalid, id: 10 });
    expect(await answer({ jsonrpc: "2.0", id: { x: 1 }, method: "ping" }, surface)).toEqual(invalid);
    expect(await answer("ping", surface)).toEqual(invalid);
  });
});
