import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { finalTurnAction, flushFinalTurn } from "../src/hooks/session-end";
import { clearSessionFiles, getTurnState, setTurnState } from "../src/state";

const config = { apiKey: "k", peerName: "u", workspace: "ws", aiPeer: "claude", baseUrl: "http://127.0.0.1:1" };
const sessionId = `test-${process.pid}-${Date.now()}`;

function transcript(reply: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "session-end-")), "t.jsonl");
  writeFileSync(path, [
    { type: "user", message: { content: "Reply with exactly: the final answer is 42" } },
    { type: "assistant", message: { content: [{ type: "text", text: reply }] } },
  ].map((l) => JSON.stringify(l)).join("\n"));
  return path;
}

afterEach(() => clearSessionFiles(sessionId));

describe("SessionEnd and the last turn", () => {
  test("uploads when Stop never recorded the reply, checks when it was cancelled mid-upload, skips once saved", () => {
    expect(finalTurnAction(undefined)).toBe("upload");
    expect(finalTurnAction("pending")).toBe("check");
    expect(finalTurnAction("saved")).toBe("none");
  });

  test("the turn state belongs to one reply", () => {
    setTurnState(sessionId, "the final answer is 42", "saved");
    expect(getTurnState(sessionId, "the final answer is 42")).toBe("saved");
    expect(getTurnState(sessionId, "another reply")).toBeUndefined();
  });

  test("touches no network when Stop saved the reply", async () => {
    setTurnState(sessionId, "the final answer is 42", "saved");
    const path = transcript("the final answer is 42");
    // baseUrl points at a closed port, so any request would throw.
    expect(await flushFinalTurn(config, { session_id: sessionId, transcript_path: path }, sessionId)).toBe("last reply already saved");
  });

  test("tries to upload when Stop was cancelled before it started", async () => {
    const path = transcript("the final answer is 42");
    await expect(flushFinalTurn(config, { session_id: sessionId, transcript_path: path }, sessionId)).rejects.toThrow();
    expect(getTurnState(sessionId, "the final answer is 42")).toBeUndefined();
  });
});
