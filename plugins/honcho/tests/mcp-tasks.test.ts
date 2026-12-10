import { afterEach, describe, expect, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { buildMcpServer, TASK_TOOLS, TOOL_DEFINITIONS } from "../src/mcp/server.js";
import { TASKS_EXTENSION_ID } from "../src/mcp/tasks.js";

// The `honcho` MCP server against an in-process client on protocol
// 2026-07-28. Tool work is faked by `runTool`; what is under test is how the
// server answers: a task handle or a plain result, and the task lifecycle.

const tasksExtension = {
  id: TASKS_EXTENSION_ID,
  setup(ctx: any) {
    ctx.acceptResultType("tools/call", "task");
  },
};

const anyResult = z.object({}).passthrough();

type Gate = { promise: Promise<void>; open: () => void };
function gate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

let cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function connect(opts: {
  tasks: boolean;
  /** "modern" speaks 2026-07-28; "legacy" is a 2025-era client. */
  era?: "modern" | "legacy";
  runTool: (name: string, args: any) => Promise<any>;
}) {
  const client = new Client(
    { name: "test", version: "0" },
    {
      ...(opts.tasks ? { extensions: [tasksExtension] } : {}),
      versionNegotiation: { mode: opts.era === "legacy" ? "legacy" : { pin: "2026-07-28" } },
    },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  // The same entry point the plugin uses, over an in-memory pipe.
  const handle = serveStdio(
    () => buildMcpServer({ listTools: async () => ({ tools: [] }), callTool: opts.runTool }),
    { transport: a as any },
  );
  await client.connect(b);
  cleanups.push(async () => {
    await client.close().catch(() => {});
    await handle.close().catch(() => {});
  });
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.request({ method: "tools/call", params: { name, arguments: args } }, anyResult) as Promise<any>;
  const req = (method: string, params: Record<string, unknown>) =>
    client.request({ method, params } as any, anyResult) as Promise<any>;
  return { client, call, req };
}

async function poll(req: (m: string, p: any) => Promise<any>, taskId: string, until: (t: any) => boolean) {
  for (let i = 0; i < 100; i++) {
    const t = await req("tasks/get", { taskId });
    if (until(t)) return t;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("task never reached the expected state");
}

const text = (s: string) => ({ content: [{ type: "text", text: s }] });

describe("MCP tasks", () => {
  test("only chat runs as a task", () => {
    expect([...TASK_TOOLS]).toEqual(["chat"]);
  });

  test("tools/list marks exactly the task tools with taskSupport", () => {
    const marked = TOOL_DEFINITIONS.filter((t: any) => t.execution?.taskSupport === "optional").map((t) => t.name);
    expect(marked).toEqual([...TASK_TOOLS]);
  });

  test("server advertises the tasks extension", async () => {
    const { client } = await connect({ tasks: true, runTool: async () => text("x") });
    const caps = client.getServerCapabilities() as any;
    expect(caps?.extensions?.[TASKS_EXTENSION_ID]).toEqual({});
  });

  test("chat returns a task handle at once, then the result via tasks/get", async () => {
    const g = gate();
    const { call, req } = await connect({
      tasks: true,
      runTool: async () => {
        await g.promise;
        return text("the answer");
      },
    });

    const created = await call("chat", { query: "q" });
    expect(created.status).toBe("working");
    expect(typeof created.taskId).toBe("string");
    expect(created.ttlMs).toBeGreaterThan(0);
    expect(created.createdAt).toBeTruthy();

    // Still working while the tool is held.
    const mid = await req("tasks/get", { taskId: created.taskId });
    expect(mid.status).toBe("working");
    expect(mid.result).toBeUndefined();

    g.open();
    const done = await poll(req, created.taskId, (t) => t.status !== "working");
    expect(done.status).toBe("completed");
    expect(done.result.content[0].text).toBe("the answer");
  });

  test("a tool error result completes the task with isError", async () => {
    const { call, req } = await connect({
      tasks: true,
      runTool: async () => ({ ...text("Error: boom"), isError: true }),
    });
    const created = await call("chat", { query: "q" });
    const done = await poll(req, created.taskId, (t) => t.status !== "working");
    expect(done.status).toBe("completed");
    expect(done.result.isError).toBe(true);
  });

  test("a thrown error fails the task with a JSON-RPC error", async () => {
    const { call, req } = await connect({
      tasks: true,
      runTool: async () => {
        throw new Error("kaput");
      },
    });
    const created = await call("chat", { query: "q" });
    const done = await poll(req, created.taskId, (t) => t.status !== "working");
    expect(done.status).toBe("failed");
    expect(done.error.message).toBe("kaput");
  });

  test("cancel ends the task and a late result does not revive it", async () => {
    const g = gate();
    const { call, req } = await connect({
      tasks: true,
      runTool: async () => {
        await g.promise;
        return text("late");
      },
    });
    const created = await call("chat", { query: "q" });
    await req("tasks/cancel", { taskId: created.taskId });
    g.open();
    await new Promise((r) => setTimeout(r, 20));
    const t = await req("tasks/get", { taskId: created.taskId });
    expect(t.status).toBe("cancelled");
    expect(t.result).toBeUndefined();
  });

  test("other tools stay synchronous for a tasks client", async () => {
    const { call } = await connect({ tasks: true, runTool: async (name) => text(`ran ${name}`) });
    const res = await call("search", { query: "q" });
    expect(res.taskId).toBeUndefined();
    expect(res.content[0].text).toBe("ran search");
  });

  test("a 2026-07-28 client without the extension gets a synchronous chat answer", async () => {
    const { call } = await connect({ tasks: false, runTool: async () => text("sync answer") });
    const res = await call("chat", { query: "q" });
    expect(res.taskId).toBeUndefined();
    expect(res.content[0].text).toBe("sync answer");
  });

  test("a 2025-era client gets a synchronous chat answer", async () => {
    const { call } = await connect({ tasks: true, era: "legacy", runTool: async () => text("legacy answer") });
    const res = await call("chat", { query: "q" });
    expect(res.taskId).toBeUndefined();
    expect(res.content[0].text).toBe("legacy answer");
  });

  test("tasks/get from a client without the extension is refused with -32021", async () => {
    const { req } = await connect({ tasks: false, runTool: async () => text("x") });
    await expect(req("tasks/get", { taskId: "nope" })).rejects.toMatchObject({ code: -32021 });
  });

  test("unknown taskId is -32602", async () => {
    const { req } = await connect({ tasks: true, runTool: async () => text("x") });
    await expect(req("tasks/get", { taskId: "nope" })).rejects.toMatchObject({ code: -32602 });
  });
});
