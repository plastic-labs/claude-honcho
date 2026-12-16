import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { finalTurnAction, flushFinalTurn } from "../src/hooks/session-end";
import { clearSessionFiles, getTurnState, markSessionStarted, setTurnState } from "../src/state";

// baseUrl points at a closed port, so any request throws.
const config = { apiKey: "k", peerName: "u", workspace: "ws", aiPeer: "claude", baseUrl: "http://127.0.0.1:1" };
const sessionId = `test-${process.pid}-${Date.now()}`;
const PROMPT = "Reply with exactly: the final answer is 42";
const REPLY = "the final answer is 42";

function transcript(at: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "session-end-")), "t.jsonl");
  writeFileSync(path, [
    { type: "user", timestamp: at, message: { content: PROMPT } },
    { type: "assistant", timestamp: at, message: { content: [{ type: "text", text: REPLY }] } },
  ].map((l) => JSON.stringify(l)).join("\n"));
  return path;
}
const later = () => new Date(Date.now() + 1000).toISOString();
const flush = (path: string) => flushFinalTurn(config, { session_id: sessionId, transcript_path: path }, sessionId);

afterEach(() => clearSessionFiles(sessionId));

describe("SessionEnd and the last turn", () => {
  test("uploads what a hook never recorded, checks what it was cut off saving, skips what it saved", () => {
    expect(finalTurnAction(undefined)).toBe("upload");
    expect(finalTurnAction("pending")).toBe("check");
    expect(finalTurnAction("saved")).toBe("none");
  });

  test("the recorded state belongs to one text", () => {
    setTurnState(sessionId, "reply", REPLY, "saved");
    expect(getTurnState(sessionId, "reply", REPLY)).toBe("saved");
    expect(getTurnState(sessionId, "reply", "another reply")).toBeUndefined();
    expect(getTurnState(sessionId, "prompt", REPLY)).toBeUndefined();
  });

  test("touches no network when the hooks saved the prompt and the reply", async () => {
    markSessionStarted(sessionId);
    setTurnState(sessionId, "prompt", PROMPT, "saved");
    setTurnState(sessionId, "reply", REPLY, "saved");
    expect(await flush(transcript(later()))).toBe("last turn already saved");
  });

  test("uploads when the hooks were cancelled before they started", async () => {
    markSessionStarted(sessionId);
    await expect(flush(transcript(later()))).rejects.toThrow();
    expect(getTurnState(sessionId, "prompt", PROMPT)).toBeUndefined();
  });

  test("leaves a resumed chat's earlier turn alone", async () => {
    const before = new Date(Date.now() - 60_000).toISOString();
    markSessionStarted(sessionId);
    expect(await flush(transcript(before))).toBe("last turn already saved");
  });

  test("does nothing without a session start in this run", async () => {
    expect(await flush(transcript(later()))).toBe("no session start recorded in this run");
  });
});
