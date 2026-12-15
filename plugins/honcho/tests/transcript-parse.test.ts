import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { findTranscripts, parseTranscriptForBackfill } from "../src/skills/transcript-parse";
import { attributedReminder, injectedPrompts, userPrompts } from "./harness-fixtures";

function transcript(lines: object[]): string {
  const path = join(mkdtempSync(join(tmpdir(), "backfill-test-")), "t.jsonl");
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n"));
  return path;
}

describe("parseTranscriptForBackfill", () => {
  test.each(["string", "blocks", "top-level"])("filters harness reports but keeps user text (%s)", (shape) => {
    const entry = (text: string) => shape === "top-level"
      ? { role: "user", content: text }
      : { type: "user", message: { content: shape === "blocks" ? [{ type: "text", text }] : text } };
    const path = transcript([
      ...injectedPrompts.map(entry),
      ...userPrompts.map(({ prompt }) => entry(prompt)),
      entry(attributedReminder + "/honcho:status"),
      { ...entry("skill body"), isMeta: true },
      { ...entry("subagent prompt"), isSidechain: true },
      { type: "user", message: { content: [{ type: "tool_result", content: "tool output" }] } },
    ]);
    expect(parseTranscriptForBackfill(path).messages.map((m) => m.content)).toEqual(userPrompts.map((p) => p.text));
  });

  test("strips a reminder in a separate content block", () => {
    const path = transcript([{ type: "user", message: { content: [
      { type: "text", text: attributedReminder },
      { type: "text", text: "Keep my actual request." },
    ] } }]);
    expect(parseTranscriptForBackfill(path).messages.map((m) => m.content)).toEqual(["Keep my actual request."]);
  });

  test("keeps a prompt behind a leading system-reminder, without the reminder", () => {
    const path = transcript([
      { type: "user", message: { content: "<system-reminder>\nYou are operating in a git worktree.\n</system-reminder>\n\ndo the thing" } },
      { type: "assistant", message: { content: [{ type: "text", text: "done" }] } },
    ]);
    const users = parseTranscriptForBackfill(path).messages.filter((m) => m.role === "user");
    expect(users.map((m) => m.content)).toEqual(["do the thing"]);
  });
});

describe("compaction summaries", () => {
  // Recorded with Claude Code 2.1.347: a prompt, /compact, then a follow-up.
  const compacted = join(import.meta.dir, "fixtures", "compacted-transcript.jsonl");

  test("are not imported as the user's messages", () => {
    const { messages } = parseTranscriptForBackfill(compacted);
    expect(messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
      "My favourite animal is the zebra. Reply with one short sentence.",
      "What is my favourite animal? One word.",
    ]);
    expect(messages.some((m) => m.content.includes("continued from a previous conversation"))).toBe(false);
  });
});

describe("findTranscripts", () => {
  test("reads $CLAUDE_CONFIG_DIR/projects when it is set", () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-config-"));
    mkdirSync(join(dir, "projects", "-repo"), { recursive: true });
    writeFileSync(join(dir, "projects", "-repo", "abc.jsonl"), "{}\n");
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = dir;
    try {
      expect(findTranscripts(30).map((t) => t.path)).toEqual([join(dir, "projects", "-repo", "abc.jsonl")]);
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = before;
    }
  });
});
