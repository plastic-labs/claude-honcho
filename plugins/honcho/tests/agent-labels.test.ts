import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { PARENT_SESSION_ENV, agentLabels, exportSessionForChildren, parentSessionFromEnv } from "../src/agent-labels";
import { agentRelay, isHarnessInjected, stripLeadingReminders } from "../src/prompt-filters";
import { getLastUserPrompt, isOpeningPrompt } from "../src/hooks/stop";
import { parseTranscriptForBackfill } from "../src/skills/transcript-parse";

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
