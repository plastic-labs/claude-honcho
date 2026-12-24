import { afterEach, describe, expect, test } from "bun:test";
import { AuthenticationError, HonchoError } from "@honcho-ai/sdk";
import { outOfCredits } from "../src/honcho-client";
import { clearSessionFiles, getPauseReason, setPaused, takePauseNotice } from "../src/state";

const sessionId = `test-pause-${process.pid}-${Date.now()}`;
const REASON = "Insufficient credits. Please add credits at https://app.honcho.dev/billing or enable auto top-up.";

afterEach(() => clearSessionFiles(sessionId));

describe("out of credits", () => {
  test("only a 402 counts, in Honcho's own words", () => {
    expect(outOfCredits(new HonchoError(`Payment required: ${REASON}`, 402))).toBe(REASON);
    expect(outOfCredits(new AuthenticationError())).toBeUndefined();
    expect(outOfCredits(new Error("fetch failed"))).toBeUndefined();
  });

  test("the user hears once when saves stop and once when they resume", () => {
    setPaused(sessionId);
    expect(takePauseNotice(sessionId)).toBeUndefined();

    setPaused(sessionId, REASON);
    expect(getPauseReason(sessionId)).toBe(REASON);
    expect(takePauseNotice(sessionId)).toContain(REASON);
    setPaused(sessionId, REASON);
    expect(takePauseNotice(sessionId)).toBeUndefined();

    setPaused(sessionId);
    expect(getPauseReason(sessionId)).toBeUndefined();
    expect(takePauseNotice(sessionId)).toContain("saving again");
    expect(takePauseNotice(sessionId)).toBeUndefined();
  });

  test("a pause that ended before the user heard of it says nothing", () => {
    setPaused(sessionId, REASON);
    setPaused(sessionId);
    expect(takePauseNotice(sessionId)).toBeUndefined();
  });
});
