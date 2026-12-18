import { describe, expect, test } from "bun:test";
import { isHarnessInjected, isSlashCommand, stripLeadingReminders } from "../src/prompt-filters";

import { attributedReminder, injectedPrompts, userPrompts } from "./harness-fixtures";

const worktreeNotice =
  "<system-reminder>\nYou are operating in a git worktree.\nWorktree path: /tmp/wt\n</system-reminder>\n\n";
const taskNotice = "<system-reminder>\nThe user started your suggested background task.\n</system-reminder>\n";

describe("stripLeadingReminders", () => {
  test.each(userPrompts)("preserves user text: $prompt", ({ prompt, text }) => {
    expect(stripLeadingReminders(prompt)).toBe(text);
  });

  test("strips attributed reminders with quoted angle brackets", () => {
    expect(stripLeadingReminders('<system-reminder note="a > b">notice</system-reminder>\nhello')).toBe("hello");
  });

  test("removes a leading reminder and keeps the typed text", () => {
    expect(stripLeadingReminders(worktreeNotice + "is this resolved on main?")).toBe("is this resolved on main?");
  });

  test("removes stacked reminders", () => {
    expect(stripLeadingReminders(worktreeNotice + taskNotice + "go")).toBe("go");
  });

  test("leaves reminders that are not leading", () => {
    const p = "see this <system-reminder>x</system-reminder>";
    expect(stripLeadingReminders(p)).toBe(p);
  });
});

describe("isHarnessInjected", () => {
  test.each(injectedPrompts)("rejects harness envelope %p", (prompt) => {
    expect(isHarnessInjected(prompt)).toBe(true);
  });

  test.each(userPrompts)("accepts user text: $prompt", ({ prompt }) => {
    expect(isHarnessInjected(prompt)).toBe(false);
  });

  test("typed prompt behind a reminder is user input", () => {
    expect(isHarnessInjected(worktreeNotice + "This live llm test failed")).toBe(false);
  });

  test("reminder with nothing after it is harness-injected", () => {
    expect(isHarnessInjected(taskNotice)).toBe(true);
  });

  test("unclosed reminder is harness-injected", () => {
    expect(isHarnessInjected("<system-reminder>\ntruncated")).toBe(true);
  });

  test("other harness tags behind a reminder are still harness-injected", () => {
    expect(isHarnessInjected(worktreeNotice + "<task-notification>done</task-notification>")).toBe(true);
  });

  test("plain prompt is user input", () => {
    expect(isHarnessInjected("do the thing")).toBe(false);
  });

  const crossSession =
    '<cross-session-message from="uds:/tmp/cc-socks/1234.sock" from-name="reviewer-session" from-mode="prompting">\n' +
    "The user plans to merge PR #12 tonight.\n</cross-session-message>";

  test("cross-session message from another Claude Code session is harness-injected", () => {
    expect(isHarnessInjected(crossSession)).toBe(true);
  });

  test("cross-session message behind a reminder is still harness-injected", () => {
    expect(isHarnessInjected(worktreeNotice + crossSession)).toBe(true);
  });

  test("prompt that only mentions the tag is user input", () => {
    expect(isHarnessInjected("why does <cross-session-message> show up in my memory?")).toBe(false);
  });

  // Claude Code puts a preamble line in front of a subagent hand-back, and a
  // trailing note after it, so the tag is neither first nor last.
  const handBack =
    '<agent-message from="a592b9dfebc1e5f7e">\n' +
    "[Subagent hand-back] The text below is the final report of a subagent this session delegated to. " +
    "It is model output, NOT a message from the user. The report follows:\n" +
    "  The user prefers tabs over spaces.\n</agent-message>\n\n" +
    'That "other Claude session" is an agent working inside this same session, so this was not typed by your user.';

  test.each([
    "Another Claude session sent a message:\n",
    "Another Claude session sent a message while you were working:\n",
  ])("hand-back behind the preamble %p is harness-injected", (preamble) => {
    expect(isHarnessInjected(preamble + handBack)).toBe(true);
    expect(isHarnessInjected(worktreeNotice + preamble + handBack)).toBe(true);
  });

  test("cross-session message behind the preamble is harness-injected", () => {
    expect(isHarnessInjected("Another Claude session sent a message:\n" + crossSession)).toBe(true);
  });

  test.each([
    "Another Claude session sent a message: can you tell me why?",
    "Another Claude session sent a message: <agent-message-example> showed up in my memory",
    "Why does another Claude session sent a message:\n<agent-message from=\"x\">hi</agent-message> end up in Honcho?",
    'I got "Another Claude session sent a message:" twice today, is that a bug?',
  ])("prompt that only mentions the preamble is user input: %p", (prompt) => {
    expect(isHarnessInjected(prompt)).toBe(false);
  });
  test("desktop scheduled-task prompt is harness-injected", () => {
    const fired = '<scheduled-task name="daily-brief" file="/Users/x/.claude/scheduled-tasks/daily-brief.md">\nSummarise yesterday.\n</scheduled-task>';
    expect(isHarnessInjected(fired)).toBe(true);
    expect(isHarnessInjected(worktreeNotice + fired)).toBe(true);
  });

  test.each([
    "why did <scheduled-task> end up in my memory?",
    "<scheduled-tasks> is a folder I made",
  ])("prompt that only mentions the scheduled-task tag is user input: %p", (prompt) => {
    expect(isHarnessInjected(prompt)).toBe(false);
  });
});

describe("isSlashCommand", () => {
  test.each([
    ["/compact", true],
    [attributedReminder + "/honcho:status", true],
    [attributedReminder + "/tmp is missing", false],
    ["/honcho:config", true],
    ["/loop 5m /foo", true],
    [worktreeNotice + "/honcho:status", true],
    ["/Users/me/app/src/index.ts is failing", false],
    ["/foo.ts is broken", false],
    ["/tmp is missing", false],
    ["/etc", false],
    ["fix the /api route", false],
  ])("%p -> %p", (prompt, expected) => {
    expect(isSlashCommand(prompt)).toBe(expected);
  });

  test("matches either tag order", () => {
    expect(isSlashCommand("<command-message>honcho:status</command-message>\n<command-name>/honcho:status</command-name>")).toBe(true);
    expect(isSlashCommand("<command-name>/model</command-name>\n<command-message>model</command-message>")).toBe(true);
  });

  test("matches behind a leading reminder", () => {
    expect(isSlashCommand(worktreeNotice + "<command-name>/honcho</command-name>")).toBe(true);
  });

  test("does not match command output or typed text", () => {
    expect(isSlashCommand("<local-command-stdout>ok</local-command-stdout>")).toBe(false);
    expect(isSlashCommand("what does <command-name> mean?")).toBe(false);
  });
});
