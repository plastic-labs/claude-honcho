import { afterEach, describe, expect, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { buildMcpServer, TOOL_DEFINITIONS } from "../src/mcp/server.js";

const READ_ONLY_TOOLS = [
  "search",
  "chat",
  "list_conclusions",
  "query_conclusions",
  "get_config",
];

const MUTATING_TOOLS = [
  "create_conclusion",
  "delete_conclusion",
  "set_config",
];

let cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function listToolsOverMcp(era: "modern" | "legacy") {
  const client = new Client(
    { name: "test", version: "0" },
    {
      versionNegotiation: {
        mode: era === "legacy" ? "legacy" : { pin: "2026-07-28" },
      },
    },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(
    () =>
      buildMcpServer({
        listTools: async () => ({ tools: TOOL_DEFINITIONS }),
        callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
      }),
    { transport: a as any },
  );
  await client.connect(b);
  cleanups.push(async () => {
    await client.close().catch(() => {});
    await handle.close().catch(() => {});
  });
  return client.listTools();
}

describe("MCP tool annotations", () => {
  test("every tool defines annotations", () => {
    const names = TOOL_DEFINITIONS.map((t) => t.name);
    expect(names.sort()).toEqual([...READ_ONLY_TOOLS, ...MUTATING_TOOLS].sort());
    for (const tool of TOOL_DEFINITIONS) {
      expect((tool as any).annotations).toBeDefined();
    }
  });

  test("read-only tools set readOnlyHint=true and destructiveHint=false", () => {
    for (const name of READ_ONLY_TOOLS) {
      const tool = TOOL_DEFINITIONS.find((t) => t.name === name) as any;
      expect(tool.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
  });

  test("mutating tools set readOnlyHint=false and appropriate destructive/idempotent hints", () => {
    const byName = new Map(TOOL_DEFINITIONS.map((t) => [t.name, (t as any).annotations]));

    expect(byName.get("create_conclusion")).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(byName.get("delete_conclusion")).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.get("set_config")).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  test("tools/list exposes annotations to modern (2026-07-28) and legacy clients", async () => {
    for (const era of ["modern", "legacy"] as const) {
      const { tools } = await listToolsOverMcp(era);
      const search = tools.find((t) => t.name === "search");
      expect(search?.annotations?.readOnlyHint).toBe(true);
      expect(search?.annotations?.destructiveHint).toBe(false);

      const del = tools.find((t) => t.name === "delete_conclusion");
      expect(del?.annotations?.readOnlyHint).toBe(false);
      expect(del?.annotations?.destructiveHint).toBe(true);
    }
  });
});
