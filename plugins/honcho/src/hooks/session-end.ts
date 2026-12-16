import { Session } from "@honcho-ai/sdk";
import { initHook, loadConfig, getSessionName, getChatSessionName, getCachedStdin, readStdinText, isMessageSavingEnabled, type HonchoCLAUDEConfig } from "../config.js";
import { createHonchoClient } from "../honcho-client.js";
import { chunkContent } from "../cache.js";
import { clearSessionFiles, getSessionStartedAt, getTurnState, setTurnState, type TurnPart, type TurnState } from "../state.js";
import { logHook, setLogContext } from "../log.js";
import { getCurrentTurnAssistantMessages, getLastUserPrompt, uploadTurn } from "./stop.js";
import { postUserMessage } from "./save-user-message.js";
import { agentLabels, parentSessionFromEnv } from "../agent-labels.js";


interface HookInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  reason?: string;
  workspace_roots?: string[];
}

/** Whether `peer`'s latest messages in the session already hold `text`. */
async function landed(config: HonchoCLAUDEConfig, sessionName: string, peer: string, text: string): Promise<boolean> {
  const honcho = await createHonchoClient(config, { timeout: 3000, maxRetries: 0 });
  const noEnsure = () => Promise.resolve();
  const session = new Session(sessionName, honcho.workspaceId, honcho.http, undefined, undefined, noEnsure);
  const page = await session.messages({ size: 20, reverse: true });
  const first = chunkContent(text)[0].trim();
  return page.items.some((m) => m.peerId === peer && m.content.trim() === first);
}

/**
 * What SessionEnd does with the last prompt or reply, given what its upload hook
 * recorded: nothing once the hook saved it; check Honcho when the hook started but
 * may have been cancelled mid-upload; upload when the hook never got to it.
 */
export function finalTurnAction(state: TurnState | undefined): "none" | "check" | "upload" {
  if (state === "saved") return "none";
  return state === "pending" ? "check" : "upload";
}

/**
 * Save the last turn if its async upload hooks didn't. A one-shot `claude -p`
 * exits right after the reply and cancels Stop (and save-user-message, when the
 * model is quick), so the final turn was never saved. SessionEnd runs
 * synchronously at exit. Only this run's turns count (after its session start),
 * so exiting a resumed chat never uploads an earlier turn again. In an
 * interactive session the hooks have long finished, so this touches no network.
 */
export async function flushFinalTurn(
  config: HonchoCLAUDEConfig,
  hookInput: HookInput,
  sessionName: string,
): Promise<string> {
  const sessionId = hookInput.session_id;
  if (!sessionId || !hookInput.transcript_path) return "no transcript";
  const chatName = getChatSessionName(sessionId);
  const cwd = hookInput.workspace_roots?.[0] || hookInput.cwd || process.cwd();
  const startedAt = getSessionStartedAt(sessionId);
  if (!startedAt) return "no session start recorded in this run";
  const thisRun = (ts?: string) => !!ts && ts >= startedAt;
  const done: string[] = [];

  const needs = async (part: TurnPart, peer: string, text: string) => {
    const action = finalTurnAction(getTurnState(sessionId, part, text));
    if (action === "none") return false;
    if (action === "check" && await landed(config, sessionName, peer, text)) {
      setTurnState(sessionId, part, text, "saved");
      return false;
    }
    return true;
  };

  // The prompt first, so it stays ahead of the reply in the session.
  const prompt = getLastUserPrompt(hookInput.transcript_path);
  if (prompt && thisRun(prompt.timestamp) && await needs("prompt", config.peerName, prompt.text)) {
    const labels = agentLabels(prompt.raw, { parent: parentSessionFromEnv(sessionId), opening: prompt.opening, notTyped: prompt.notTyped });
    await postUserMessage(config, prompt.text, sessionName, chatName, cwd, { createdAt: prompt.timestamp, labels });
    setTurnState(sessionId, "prompt", prompt.text, "saved");
    done.push("prompt");
  }

  const blocks = getCurrentTurnAssistantMessages(hookInput.transcript_path).filter((b) => thisRun(b.timestamp));
  if (blocks.length) {
    const reply = blocks[blocks.length - 1].text;
    if (await needs("reply", config.aiPeer, reply)) {
      await uploadTurn(config, sessionName, blocks, "session-end", chatName, cwd);
      setTurnState(sessionId, "reply", reply, "saved");
      done.push(`${blocks.length} assistant message(s)`);
    }
  }
  return done.length ? `saved the last turn's ${done.join(" and ")}, which the async hooks did not` : "last turn already saved";
}

/**
 * SessionEnd hook. On /exit the harness aborts slow hooks and surfaces
 * "SessionEnd hook failed: Hook cancelled", so it touches the network only when
 * the async hooks didn't save the last turn (see flushFinalTurn).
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

  // A repo-local config can keep a project's messages out of Honcho.
  if (sessionName && !config.invalid && isMessageSavingEnabled()) {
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
