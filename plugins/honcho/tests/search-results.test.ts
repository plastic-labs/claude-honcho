import { describe, expect, test } from "bun:test";
import { Message } from "@honcho-ai/sdk";
import { searchResults } from "../src/mcp/server";

describe("search results", () => {
  test("each message carries its peerId and createdAt", () => {
    const msg = new Message("m1", "hello", "alice", "s1", "ws", {}, "2026-12-15T10:00:00Z", 1);
    const { messages } = searchResults([msg], []);
    expect(messages).toEqual([{ content: "hello", peerId: "alice", createdAt: "2026-12-15T10:00:00Z" }]);
  });
});
