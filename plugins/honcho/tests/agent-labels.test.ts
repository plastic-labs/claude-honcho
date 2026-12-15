import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { PARENT_SESSION_ENV, agentLabels, exportSessionForChildren, parentSessionFromEnv } from "../src/agent-labels";
import { agentRelay, isHarnessInjected, stripLeadingReminders } from "../src/prompt-filters";
import { getLastUserPrompt, isOpeningPrompt } from "../src/hooks/stop";
import { parseTranscriptForBackfill } from "../src/skills/transcript-parse";
import { flushFinalTurn } from "../src/hooks/session-end";
import { loadConfig } from "../src/config";
import { clearSessionFiles, markSessionStarted } from "../src/state";

// A spawn relay in the shape Claude projects send it: the coordinator's note, the
// user's own message it quotes, and entities as the server escapes them.
const spawnRelay =
  '<wake reason="spawn" current-time="2026-12-15T21:59:07Z">\n  <project id="chan_1" type="project">\n' +
  '    <thread ts="cmsg_1">\n      <message trigger="true" from="system" trust="principal" role="initiator">You are a thread session.</message>\n' +
  '    </thread>\n  </project>\n</wake>\n\n' +
  '<relay from="coordinator" session="session_parent_1" current-time="2026-12-15T21:59:07Z" reason="spawn">\n' +
  '  The note below was written by the coordinator session, a Claude session, not by your user.\n' +
  '  <cited author="user">please fix the release PR</cited>\n' +
  '  <note>\n      Repo: plastic-labs/claude-honcho. Find the open release PR &amp; bring it up to date.\n' +
  '      Don&#39;t request their review; the tag is &#34;release&#34;.\n  </note>\n</relay>';
const BRIEF = "Repo: plastic-labs/claude-honcho. Find the open release PR & bring it up to date.\nDon't request their review; the tag is \"release\".";
const wakeFromHuman =
  '<wake reason="mention"><message id="m1" from="human" trust="principal">What is a good name for a cat?</message></wake>\n' +
  '<relay from="coordinator" session="session_parent_1" reason="spawn"><note>Name the cat.</note></relay>';

describe("relays another session's agent sent", () => {
  test("a spawn relay is saved as the coordinator's note, without the user's cited words", () => {
    expect(isHarnessInjected(spawnRelay)).toBe(false);
    expect(stripLeadingReminders(spawnRelay)).toBe(BRIEF);
    expect(agentRelay(spawnRelay)).toEqual({ from: "coordinator", session: "session_parent_1", reason: "spawn", text: BRIEF });
  });

  test("an envelope that holds the human's message is the human's, relay or not", () => {
    expect(stripLeadingReminders(wakeFromHuman)).toBe("What is a good name for a cat?");
    expect(agentRelay(wakeFromHuman)).toBeUndefined();
    expect(agentLabels(wakeFromHuman, { parent: "p", opening: true, notTyped: true })).toBeUndefined();
  });

  test("a relay without notes keeps its text, without tags; escaped text stays text", () => {
    expect(stripLeadingReminders('<relay from="coordinator">Worker <b>2</b> finished.</relay>')).toBe("Worker 2 finished.");
    expect(stripLeadingReminders('<relay from="coordinator">Use &lt;b&gt; tags<cited author="user">mine</cited>.</relay>')).toBe("Use <b> tags.");
    // A tag split around another one is removed too.
    expect(stripLeadingReminders('<relay from="coordinator">a<sc<i>ript>b</relay>')).toBe("ab");
  });

  test("an empty relay is harness-injected", () => {
    expect(isHarnessInjected('<relay from="coordinator"><note>  </note></relay>')).toBe(true);
  });
});

describe("agentLabels", () => {
  test("a spawn relay from the coordinator: all three keys", () => {
    expect(agentLabels(spawnRelay, { opening: false })).toEqual({ subagent: true, parent_session_id: "session_parent_1", handoff: true });
  });

  test("a later relay from the coordinator is no hand-off", () => {
    expect(agentLabels('<relay from="coordinator" session="s_9">Worker 2 finished.</relay>', { opening: true }))
      .toEqual({ subagent: true, parent_session_id: "s_9" });
  });

  test("a relay from another session names no parent: that session did not start this one", () => {
    expect(agentLabels('<relay from="thread" session="s_7">done</relay>', { opening: false })).toEqual({ subagent: true });
  });

  test("a session another session's agent started: every prompt is the agent's, the first is the hand-off", () => {
    expect(agentLabels("Summarise CHANGELOG.md", { parent: "parent-1", opening: true }))
      .toEqual({ subagent: true, parent_session_id: "parent-1", handoff: true });
    expect(agentLabels("Now the README", { parent: "parent-1", opening: false }))
      .toEqual({ subagent: true, parent_session_id: "parent-1" });
  });

  test("a prompt no one typed (textNotTyped) is an agent's, with no parent known", () => {
    expect(agentLabels("Look into the flaky test", { opening: true, notTyped: true })).toEqual({ subagent: true, handoff: true });
    expect(agentLabels("Look into the flaky test", { opening: false, notTyped: true })).toEqual({ subagent: true });
  });

  test("a typed prompt is the user's", () => {
    expect(agentLabels("hello", { opening: true })).toBeUndefined();
  });
});

describe("the parent session in the environment", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-labels-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("SessionStart appends one export line to CLAUDE_ENV_FILE and keeps what is there", () => {
    const envFile = join(dir, "env");
    writeFileSync(envFile, "export OTHER=1");
    expect(exportSessionForChildren("7f3c-1", envFile)).toBe(true);
    expect(exportSessionForChildren("7f3c-1", envFile)).toBe(true);
    expect(readFileSync(envFile, "utf-8")).toBe(`export OTHER=1\nexport ${PARENT_SESSION_ENV}=7f3c-1\n`);
  });

  test("nothing is written without a file, or for an id that isn't one", () => {
    expect(exportSessionForChildren("7f3c-1", undefined)).toBe(false);
    const envFile = join(dir, "env");
    expect(exportSessionForChildren("x; rm -rf ~", envFile)).toBe(false);
    expect(exportSessionForChildren(undefined, envFile)).toBe(false);
  });

  test("a session is never its own parent", () => {
    expect(parentSessionFromEnv("child", { [PARENT_SESSION_ENV]: "parent" })).toBe("parent");
    expect(parentSessionFromEnv("child", { [PARENT_SESSION_ENV]: "child" })).toBeUndefined();
    expect(parentSessionFromEnv("child", { [PARENT_SESSION_ENV]: " " })).toBeUndefined();
    expect(parentSessionFromEnv("child", {})).toBeUndefined();
  });
});

const prompt = (content: string, extra: object = {}) => ({ type: "user", timestamp: "2026-12-15T10:00:00Z", message: { content }, ...extra });
const reply = (text: string) => ({ type: "assistant", timestamp: "2026-12-15T10:00:01Z", message: { content: [{ type: "text", text }] } });

function transcript(dir: string, lines: object[]): string {
  const path = join(dir, "t.jsonl");
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n"));
  return path;
}

describe("prompts in the transcript", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-labels-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("the last prompt says whether no one typed it and whether it opened the session", () => {
    const one = transcript(dir, [prompt("Look into the flaky test", { textNotTyped: true }), reply("ok")]);
    expect(getLastUserPrompt(one)).toMatchObject({ text: "Look into the flaky test", notTyped: true, opening: true });
    const two = transcript(dir, [prompt("first"), reply("ok"), prompt("second"), reply("ok")]);
    expect(getLastUserPrompt(two)).toMatchObject({ text: "second", notTyped: false, opening: false });
  });

  test("UserPromptSubmit counts a prompt as the first whether or not its entry is written yet", () => {
    expect(isOpeningPrompt(join(dir, "missing.jsonl"), "brief")).toBe(true);
    expect(isOpeningPrompt(transcript(dir, [prompt("brief")]), "brief")).toBe(true);
    expect(isOpeningPrompt(transcript(dir, [prompt("brief"), reply("ok")]), "follow-up")).toBe(false);
  });

  test("/honcho import labels relays and prompts no one typed, and only the first as the hand-off", () => {
    const path = transcript(dir, [
      prompt(spawnRelay),
      reply("on it"),
      prompt("typed by the person"),
      reply("ok"),
      prompt("brief from a parent", { textNotTyped: true }),
      reply("ok"),
    ]);
    const users = parseTranscriptForBackfill(path).messages.filter((m) => m.role === "user");
    expect(users.map((m) => [m.content, m.labels])).toEqual([
      [BRIEF, { subagent: true, parent_session_id: "session_parent_1", handoff: true }],
      ["typed by the person", undefined],
      ["brief from a parent", { subagent: true }],
    ]);
  });
});

/**
 * The hooks as Claude Code runs them (their input on stdin, in their own process)
 * against a Honcho API stand-in that records every write and serves the session's
 * messages back.
 */
describe("the hooks", () => {
  let root: string;
  let saved: NodeJS.ProcessEnv;

  type Stored = { id: string; content: string; peer_id: string; metadata: Record<string, unknown>; created_at: string };
  function honchoStub() {
    const stored: Stored[] = [];
    const writes: { method: string; path: string; body: any }[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = req.method === "GET" ? undefined : await req.json().catch(() => undefined);
        const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
        const at = "2026-12-15T10:00:00Z";
        const message = (m: Stored) => ({ ...m, session_id: "s", workspace_id: "ws", token_count: 1 });
        if (url.pathname.endsWith("/messages/list")) {
          const items = [...stored].reverse().map(message);
          return json({ items, total: items.length, page: 1, size: 50, pages: 1 });
        }
        const one = url.pathname.match(/\/messages\/([^/]+)$/);
        if (one && req.method === "PUT") {
          writes.push({ method: "PUT", path: url.pathname, body });
          const m = stored.find((s) => s.id === one[1])!;
          m.metadata = body.metadata;
          return json(message(m));
        }
        if (url.pathname.endsWith("/messages")) {
          writes.push({ method: "POST", path: url.pathname, body });
          const created = (body.messages as any[]).map((m) => {
            const s = { id: `m${stored.length + 1}`, content: m.content, peer_id: m.peer_id, metadata: m.metadata ?? {}, created_at: at };
            stored.push(s);
            return message(s);
          });
          return json(created);
        }
        return json({ id: body?.id ?? "ws", workspace_id: "ws", metadata: {}, configuration: {}, created_at: at, is_active: true });
      },
    });
    return {
      url: `http://127.0.0.1:${server.port}`,
      stored,
      writes,
      stop: () => server.stop(true),
    };
  }

  function hook(name: string, input: Record<string, unknown>, env: Record<string, string> = {}): Promise<void> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, ["run", join(import.meta.dir, "..", "hooks", `${name}.ts`)], {
        cwd: root, env: { ...process.env, ...env }, stdio: ["pipe", "ignore", "ignore"],
      });
      child.on("exit", () => resolve());
      child.stdin.end(JSON.stringify(input));
    });
  }

  beforeEach(() => {
    saved = { ...process.env };
    for (const k of Object.keys(process.env)) if (k.startsWith("HONCHO_") || k.startsWith("CLAUDE_")) delete process.env[k];
    root = mkdtempSync(join(tmpdir(), "agent-labels-hooks-"));
    process.env.HOME = join(root, "home");
    process.env.HONCHO_CONFIG_PATH = join(root, "home", ".honcho", "config.json");
    mkdirSync(join(root, "home", ".honcho"), { recursive: true });
  });
  afterEach(() => {
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  });

  function config(baseUrl: string) {
    writeFileSync(process.env.HONCHO_CONFIG_PATH!, JSON.stringify({
      hosts: { claude_code: { apiKey: "k", peerName: "alice", aiPeer: "claude", workspace: "ws", baseUrl, schemaVersion: 2 } },
    }));
  }

  const posted = (stub: ReturnType<typeof honchoStub>) =>
    stub.writes.filter((w) => w.method === "POST").flatMap((w) => w.body.messages.map((m: any) => [m.content, m.metadata]));

  test("session start leaves its id for the commands its agent runs", async () => {
    const envFile = join(root, "env");
    await hook("session-start", { session_id: "parent-1", cwd: root, source: "startup" }, { CLAUDE_ENV_FILE: envFile });
    expect(readFileSync(envFile, "utf-8")).toBe(`export ${PARENT_SESSION_ENV}=parent-1\n`);
  }, 30000);

  test("a worker another session's agent started saves its prompts labeled, the first as the hand-off", async () => {
    const stub = honchoStub();
    try {
      config(stub.url);
      const env = { [PARENT_SESSION_ENV]: "parent-1" };
      const path = join(root, "worker.jsonl");
      await hook("save-user-message", { session_id: "worker-1", cwd: root, transcript_path: path, prompt: "Summarise CHANGELOG.md" }, env);
      writeFileSync(path, [prompt("Summarise CHANGELOG.md"), reply("done")].map((l) => JSON.stringify(l)).join("\n"));
      await hook("save-user-message", { session_id: "worker-1", cwd: root, transcript_path: path, prompt: "Now the README" }, env);
      // The parent's own prompts carry no labels.
      await hook("save-user-message", { session_id: "parent-1", cwd: root, transcript_path: path, prompt: "typed" }, env);
      expect(posted(stub)).toEqual([
        ["Summarise CHANGELOG.md", { subagent: true, parent_session_id: "parent-1", handoff: true }],
        ["Now the README", { subagent: true, parent_session_id: "parent-1" }],
        ["typed", undefined],
      ]);
    } finally {
      stub.stop();
    }
  }, 30000);

  test("a spawn relay is saved as the user's peer with labels instead of skipped", async () => {
    const stub = honchoStub();
    try {
      config(stub.url);
      await hook("save-user-message", { session_id: "thread-1", cwd: root, prompt: spawnRelay });
      expect(posted(stub)).toEqual([[BRIEF, { subagent: true, parent_session_id: "session_parent_1", handoff: true }]]);
      expect(stub.writes[0].path).toBe("/v3/workspaces/ws/sessions/thread-1/messages");
      expect(stub.writes[0].body.messages[0].peer_id).toBe("alice");
    } finally {
      stub.stop();
    }
  }, 30000);

  test("Stop labels a saved prompt its transcript says no one typed, once", async () => {
    const stub = honchoStub();
    try {
      config(stub.url);
      const brief = "Look into the flaky test in ci.yml";
      await hook("save-user-message", { session_id: "side-1", cwd: root, prompt: brief });
      expect(posted(stub)).toEqual([[brief, undefined]]);

      const path = join(root, "side.jsonl");
      writeFileSync(path, [prompt(brief, { textNotTyped: true }), reply("Looking.")].map((l) => JSON.stringify(l)).join("\n"));
      const stop = { session_id: "side-1", cwd: root, transcript_path: path, last_assistant_message: "Looking." };
      await hook("stop", stop);
      expect(stub.stored.map((m) => [m.peer_id, m.content, m.metadata])).toEqual([
        ["alice", brief, { subagent: true, handoff: true }],
        ["claude", "Looking.", { type: "assistant_response" }],
      ]);
      // Another Stop in the same turn asks nothing more.
      const puts = stub.writes.filter((w) => w.method === "PUT").length;
      await hook("stop", stop);
      expect(stub.writes.filter((w) => w.method === "PUT").length).toBe(puts);
    } finally {
      stub.stop();
    }
  }, 30000);

  test("SessionEnd saves a prompt the async hooks were cut off from with its labels", async () => {
    const stub = honchoStub();
    const sessionId = `flush-${process.pid}-${Date.now()}`;
    try {
      config(stub.url);
      markSessionStarted(sessionId);
      const later = new Date(Date.now() + 1000).toISOString();
      const path = join(root, "worker.jsonl");
      writeFileSync(path, [
        { ...prompt("Summarise CHANGELOG.md"), timestamp: later },
        { ...reply("Summarised."), timestamp: later },
      ].map((l) => JSON.stringify(l)).join("\n"));
      process.env[PARENT_SESSION_ENV] = "parent-1";
      await flushFinalTurn(loadConfig("claude_code")!, { session_id: sessionId, transcript_path: path, cwd: root }, sessionId);
      expect(posted(stub)).toEqual([
        ["Summarise CHANGELOG.md", { subagent: true, parent_session_id: "parent-1", handoff: true }],
        ["Summarised.", { type: "assistant_response" }],
      ]);
    } finally {
      clearSessionFiles(sessionId);
      stub.stop();
    }
  }, 30000);

  test("Stop leaves a typed prompt alone", async () => {
    const stub = honchoStub();
    try {
      config(stub.url);
      await hook("save-user-message", { session_id: "chat-1", cwd: root, prompt: "typed" });
      const path = join(root, "chat.jsonl");
      writeFileSync(path, [prompt("typed"), reply("ok")].map((l) => JSON.stringify(l)).join("\n"));
      await hook("stop", { session_id: "chat-1", cwd: root, transcript_path: path, last_assistant_message: "ok" });
      expect(stub.writes.filter((w) => w.method === "PUT")).toEqual([]);
      expect(stub.stored[0].metadata).toEqual({});
    } finally {
      stub.stop();
    }
  }, 30000);
});
