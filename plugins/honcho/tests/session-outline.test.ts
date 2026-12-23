import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const OUTLINE = "Workspace: ws (2 peers, 1 session, 1 scope)\nAs of 2026-12-23 18:00 UTC\n\nScopes (recent)\n- billing | 1 session | last active 2h ago";

type OutlineReply = "ok" | "missing" | "slow";

let root: string;
let cwd: string;
let server: ReturnType<typeof Bun.serve>;
let requests: string[];
let reply: OutlineReply;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "honcho-outline-")));
  cwd = join(root, "app");
  mkdirSync(cwd);
  requests = [];
  reply = "ok";
  server = Bun.serve({
    port: 0,
    // Longer than the hook waits, so a slow outline is the hook's timeout and not the server's.
    idleTimeout: 30,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      requests.push(path);
      const now = new Date().toISOString();
      if (path.endsWith("/outline")) {
        if (reply === "missing") return Response.json({ detail: "Not Found" }, { status: 404 });
        if (reply === "slow") await Bun.sleep(20_000);
        return Response.json({ content: OUTLINE, totals: { peers: 2, sessions: 1, scopes: 1 }, peers: [], scopes: [], sessions: [] });
      }
      if (path.endsWith("/card")) return Response.json({ peer_card: ["Likes short replies"] });
      const body = await req.json().catch(() => ({}));
      return Response.json({ id: body.id ?? "ws", workspace_id: "ws", is_active: true, metadata: {}, configuration: {}, created_at: now });
    },
  });
});

afterEach(() => {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

function writeConfig(path: string, block: Record<string, unknown>) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify({ hosts: { claude_code: block } }));
}

/** Runs the hook the way Claude Code does and returns what it printed, and how long it took. */
async function startSession(settings: Record<string, unknown> = {}): Promise<{ context: string; message: string; ms: number }> {
  const home = join(root, "home");
  const config = join(home, ".honcho", "config.json");
  writeConfig(config, {
    apiKey: "key", peerName: "alice", aiPeer: "claude", workspace: "ws",
    baseUrl: `http://127.0.0.1:${server.port}`, schemaVersion: 2, ...settings,
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HONCHO_") && !k.startsWith("CLAUDE")));
  const started = Date.now();
  const hook = Bun.spawn([process.execPath, "run", join(import.meta.dir, "..", "hooks", "session-start.ts")], {
    cwd,
    env: { ...env, HOME: home, HONCHO_CONFIG_PATH: config },
    stdin: Buffer.from(JSON.stringify({ session_id: "chat-1", cwd, hook_event_name: "SessionStart", source: "startup" })),
    stdout: "pipe",
    stderr: "ignore",
  });
  const [stdout, code] = await Promise.all([new Response(hook.stdout).text(), hook.exited]);
  expect(code).toBe(0);
  const out = JSON.parse(stdout);
  return { context: out.hookSpecificOutput.additionalContext, message: out.systemMessage, ms: Date.now() - started };
}

const askedForOutline = () => requests.includes("/v3/workspaces/ws/outline");

describe("the workspace outline at session start", () => {
  test("is injected after the peer card", async () => {
    const { context, message } = await startSession();
    expect(context).toContain(OUTLINE);
    expect(context.indexOf("Likes short replies")).toBeLessThan(context.indexOf(OUTLINE));
    expect(message).toContain("injected directives + peer card (1 items) + outline");
  });

  test("a server without outlines starts the session as before", async () => {
    reply = "missing";
    const { context, message } = await startSession();
    expect(askedForOutline()).toBe(true);
    expect(context).toContain("Likes short replies");
    expect(context).not.toContain("Workspace outline");
    expect(message).toEndWith("injected directives + peer card (1 items)");
  });

  test("a slow outline is given up on after three seconds", async () => {
    reply = "slow";
    const { context, ms } = await startSession();
    expect(context).toContain("Likes short replies");
    expect(context).not.toContain("Workspace outline");
    expect(ms).toBeGreaterThan(2_900);
    expect(ms).toBeLessThan(8_000);
  }, 15_000);

  test("`outline: false` turns it off, and a project's own config decides for that project", async () => {
    const off = await startSession({ outline: false });
    expect(off.context).not.toContain("Workspace outline");
    expect(askedForOutline()).toBe(false);

    writeConfig(join(cwd, ".honcho", "config.json"), { outline: true });
    expect((await startSession({ outline: false })).context).toContain(OUTLINE);

    writeConfig(join(cwd, ".honcho", "config.json"), { outline: false });
    requests = [];
    expect((await startSession()).context).not.toContain("Workspace outline");
    expect(askedForOutline()).toBe(false);
  }, 15_000);
});
