import { Session } from "@honcho-ai/sdk";
import { initHook, loadConfig, getSessionName, getCachedStdin, readStdinText, type HonchoCLAUDEConfig } from "../config.js";
import { createHonchoClient } from "../honcho-client.js";
import { chunkContent } from "../cache.js";
import { clearSessionFiles, getTurnState, setTurnState, type TurnState } from "../state.js";
import { logHook, setLogContext } from "../log.js";
import { getCurrentTurnAssistantMessages, uploadTurn, type TurnBlock } from "./stop.js";


interface HookInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  reason?: string;
  workspace_roots?: string[];
  last_assistant_message?: string;
}

/** Whether the AI peer's latest messages in the session already hold `reply`. */
async function replyLanded(config: HonchoCLAUDEConfig, sessionName: string, reply: string): Promise<boolean> {
  const honcho = await createHonchoClient(config, { timeout: 3000, maxRetries: 0 });
  const noEnsure = () => Promise.resolve();
  const session = new Session(sessionName, honcho.workspaceId, honcho.http, undefined, undefined, noEnsure);
  const page = await session.messages({ size: 20, reverse: true });
  const first = chunkContent(reply)[0].trim();
  return page.items.some((m) => m.peerId === config.aiPeer && m.content.trim() === first);
}

/**
 * What SessionEnd does with the last turn's reply, given what the Stop hook
 * recorded for it: nothing once Stop saved it; check Honcho when Stop started
 * but may have been cancelled mid-upload; upload when Stop never got to it.
 */
export function finalTurnAction(state: TurnState | undefined): "none" | "check" | "upload" {
  if (state === "saved") return "none";
  return state === "pending" ? "check" : "upload";
}

/**
 * Save the last turn's reply if the Stop hook didn't. Stop runs async, and a
 * one-shot `claude -p` exits right after the reply and cancels it, so the final
 * turn was never saved. SessionEnd runs synchronously at exit. In an interactive
 * session Stop has long finished, so this touches no network.
 */
export async function flushFinalTurn(
  config: HonchoCLAUDEConfig,
  hookInput: HookInput,
  sessionName: string,
): Promise<string> {
  const sessionId = hookInput.session_id;
  if (!sessionId || !hookInput.transcript_path) return "no transcript";
  const blocks: TurnBlock[] = getCurrentTurnAssistantMessages(hookInput.transcript_path, hookInput.last_assistant_message);
  if (blocks.length === 0) return "no assistant reply";
  const reply = blocks[blocks.length - 1].text;
  const action = finalTurnAction(getTurnState(sessionId, reply));
  if (action === "none") return "last reply already saved";
  if (action === "check" && await replyLanded(config, sessionName, reply)) {
    setTurnState(sessionId, reply, "saved");
    return "last reply already saved";
  }
  await uploadTurn(config, sessionName, blocks, "session-end");
  setTurnState(sessionId, reply, "saved");
  return `saved the last turn (${blocks.length} assistant message(s)) that Stop did not`;
}

/**
 * SessionEnd hook. On /exit the harness aborts slow hooks and surfaces
 * "SessionEnd hook failed: Hook cancelled", so it touches the network only when
 * the Stop hook didn't save the last reply (see flushFinalTurn).
 */
export async function handleSessionEnd(): Promise<void> {
  const config = loadConfig();
  if (!config) {
    process.exit(0);
  }

  let hookInput: HookInput = {};
  try {
    const input = getCachedStdin() ?? await readStdinText();
    if (input.trim()) {
      hookInput = JSON.parse(input);
    }
  } catch {
    // Continue with defaults
  }

  const cwd = hookInput.workspace_roots?.[0] || hookInput.cwd || process.cwd();
  const reason = hookInput.reason || "unknown";
  const sessionName = getSessionName(hookInput.session_id);

  setLogContext(cwd, sessionName ?? undefined);
  logHook("session-end", `Session ending`, { reason });

  if (sessionName && !config.invalid) {
    try {
      logHook("session-end", await flushFinalTurn(config, hookInput, sessionName));
    } catch (error) {
      logHook("session-end", `Could not save the last turn: ${error}`, { error: String(error) });
    }
  }

  clearSessionFiles(hookInput.session_id);
  process.exit(0);
}

/** Entry point: reads stdin once, then runs the handler. */
export async function main(): Promise<void> {
  await initHook();
  await handleSessionEnd();
}
