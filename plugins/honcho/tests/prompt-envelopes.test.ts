import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getCurrentTurnAssistantMessages } from "../src/hooks/stop";
import { isHarnessInjected, stripLeadingReminders } from "../src/prompt-filters";

// Envelope shapes from the issue (#160) and from the Claude Code 2.1.346/2.1.347
// CLI, which builds and parses them (`<wake reason="...">`, `<message ... from="human">`,
// `<channel id="email">` with a `trigger="true"` message, `<relay from="coordinator">`,
// and `<project_claude_message ...>` on its own line before a relay).
const wakeFromHuman =
  '<wake reason="new-message" at="2026-12-14T19:21:04Z"><message id="msg_01ABC" from="human" trust="principal" at="2026-12-14T19:21:03Z">What is a good name for a cat? One word.</message><note>system: 1 unread message in thread t_42; coordinator idle since 19:20</note></wake>';
const wakeTwoMessages =
  '<wake reason="project-activity" current-time="2026-12-14T19:30:00Z">\n<message id="m1" from="human" trust="principal">First &amp; foremost:</message>\n<message id="m2" from="agent">noted</message>\n<message id="m3" from="human" trust="principal">use &lt;b&gt; tags, &quot;quoted&quot;</message>\n</wake>';
const wakeEmailChannel =
  '<wake reason="external-event" current-time="2026-12-14T19:40:00Z"><channel id="email" from="ops@example.com"><message subject="Build" trigger="true">Build 112 failed</message></channel><system-note>1 new email</system-note></wake>';
const wakeThreadActivity =
  '<wake reason="thread-activity" current-time="2026-12-14T19:45:00Z"><thread ts="1765741500.1" session_id="sess_9">another session replied</thread></wake>';
const relayFromCoordinator =
  '<relay from="coordinator" at="2026-12-14T19:50:00Z">Worker 2 finished the migration.</relay>';
const projectMessage =
  '<project_claude_message project="p_7" at="2026-12-14T19:55:00Z">\n<relay from="coordinator">Summarise the open PRs.</relay>\n</project_claude_message>';
const projectMessageFromHuman =
  '<project_claude_message project="p_7">\n<message from="human" trust="principal">Ship it on Friday.</message>\n</project_claude_message>';

describe("Claude project envelopes", () => {
  test("a wake envelope keeps only what the human typed", () => {
    expect(stripLeadingReminders(wakeFromHuman)).toBe("What is a good name for a cat? One word.");
    expect(isHarnessInjected(wakeFromHuman)).toBe(false);
  });

  test("several human messages are joined and unescaped; agent messages are dropped", () => {
    expect(stripLeadingReminders(wakeTwoMessages)).toBe('First & foremost:\n\nuse <b> tags, "quoted"');
  });

  test.each([
    ["an email channel event", wakeEmailChannel],
    ["thread activity", wakeThreadActivity],
    ["a wake with only a system message", '<wake reason="spawn"><message from="system" trust="principal">You are a thread session.</message></wake>'],
  ])("an envelope with no human message and no relay is harness-injected: %s", (_, prompt) => {
    expect(isHarnessInjected(prompt)).toBe(true);
  });

  // Another session's agent wrote these. They are saved, labeled as the agent's (agent-labels.ts).
  test.each([
    ["a coordinator relay", relayFromCoordinator, "Worker 2 finished the migration."],
    ["a project message wrapping a relay", projectMessage, "Summarise the open PRs."],
    ["a coordinator-relay", '<coordinator-relay at="x">status update</coordinator-relay>', "status update"],
  ])("a relay with no human message keeps the agent's text: %s", (_, prompt, text) => {
    expect(isHarnessInjected(prompt)).toBe(false);
    expect(stripLeadingReminders(prompt)).toBe(text);
  });

  test("a project message from the human keeps its text", () => {
    expect(stripLeadingReminders(projectMessageFromHuman)).toBe("Ship it on Friday.");
  });

  test("an envelope behind a leading system-reminder is unwrapped too", () => {
    expect(stripLeadingReminders(`<system-reminder>notice</system-reminder>\n${wakeFromHuman}`)).toBe(
      "What is a good name for a cat? One word.",
    );
  });

  test.each([
    "<wakeful> is not an envelope",
    "explain <wake reason=\"x\"> in this log",
    "<relayed>text</relayed>",
  ])("other text is left alone: %p", (prompt) => {
    expect(stripLeadingReminders(prompt)).toBe(prompt);
    expect(isHarnessInjected(prompt)).toBe(false);
  });
});

describe("Stop turn boundaries", () => {
  const transcript = (lines: object[]) => {
    const path = join(mkdtempSync(join(tmpdir(), "stop-envelope-")), "t.jsonl");
    writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n"));
    return path;
  };
  const say = (text: string) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
  const user = (content: string) => ({ type: "user", message: { content } });

  test.each([
    ["a wake from the human", wakeFromHuman],
    ["a relay with no human message", relayFromCoordinator],
  ])("%s starts a new turn, so the previous reply is not saved again", (_, envelope) => {
    const path = transcript([user("hello"), say("first reply"), user(envelope), say("second reply")]);
    expect(getCurrentTurnAssistantMessages(path).map((b) => b.text)).toEqual(["second reply"]);
  });
});
