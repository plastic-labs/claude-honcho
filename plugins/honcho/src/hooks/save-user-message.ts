import { Session, Peer } from "@honcho-ai/sdk";
import { initHook, loadConfig, getSessionName, getChatSessionName, getCachedStdin, readStdinText, isMessageSavingEnabled } from "../config.js";
import { createHonchoClient, outOfCredits } from "../honcho-client.js";
import { joinSharedSession } from "../skills/backfill.js";
import { chunkContent, addMessagesBatched } from "../cache.js";
import { logHook, logApiCall, setLogContext } from "../log.js";
import { isHarnessInjected, isSlashCommand, stripLeadingReminders } from "../prompt-filters.js";
import { setPaused, setTurnState } from "../state.js";
import { agentLabels, parentSessionFromEnv, type AgentLabels } from "../agent-labels.js";
import { isOpeningPrompt } from "./stop.js";

interface HookInput {
  prompt?: string;
  cwd?: string;
  session_id?: string;
  transcript_path?: string;
  workspace_roots?: string[];
}

/**
 * Async UserPromptSubmit companion to user-prompt.ts: persists the user's
 * prompt to Honcho off the turn's critical path.
 *
 * This runs as a separate `async: true` hook so the write never blocks the
 * model's response. user-prompt.ts is the synchronous half; it only shows the
 * session link and update banners.
 *
 * Being async, it runs detached — it awaits the upload to completion here
 * rather than racing process exit, so a slow POST still lands.
 */
export async function handleSaveUserMessage(): Promise<void> {
  const config = loadConfig();
  if (!config) {
    process.exit(0);
  }
  // A repo-local config can keep a project's messages out of Honcho.
  if (!isMessageSavingEnabled()) {
    process.exit(0);
  }

  let hookInput: HookInput = {};
  try {
    const input = getCachedStdin() ?? await readStdinText();
    if (input.trim()) {
      hookInput = JSON.parse(input);
    }
  } catch {
    process.exit(0);
  }

  const prompt = hookInput.prompt || "";
  if (!prompt.trim()) {
    process.exit(0);
  }

  const cwd = hookInput.workspace_roots?.[0] || hookInput.cwd || process.cwd();
  const sessionName = getSessionName(hookInput.session_id);

  setLogContext(cwd, sessionName ?? undefined);
  if (!sessionName) {
    logHook("save-user-message", "No Claude Code session id; skipping");
    process.exit(0);
  }

  if (isHarnessInjected(prompt) || isSlashCommand(prompt)) {
    logHook("save-user-message", "Skipping upload (slash command or harness-injected content)");
    process.exit(0);
  }

  const text = stripLeadingReminders(prompt);
  const sessionId = hookInput.session_id!;
  // An agent's prompt (a relay, or a session started by another session's agent)
  // is saved as before, labeled as the agent's (see agent-labels.ts).
  const parent = parentSessionFromEnv(sessionId);
  const labels = agentLabels(prompt, { parent, opening: !!parent && isOpeningPrompt(hookInput.transcript_path, text) });
  if (labels) logHook("save-user-message", "Saving an agent's prompt, labeled", { ...labels });
  setTurnState(sessionId, "prompt", text, "pending");
  try {
    await postUserMessage(config, text, sessionName, getChatSessionName(sessionId), cwd, { labels });
    setTurnState(sessionId, "prompt", text, "saved");
    setPaused(sessionId);
  } catch (e) {
    logHook("save-user-message", `Upload failed: ${e}`);
    const reason = outOfCredits(e);
    if (reason) setPaused(sessionId, reason);
  }

  process.exit(0);
}

// Upload a user prompt. SessionStart already created the session/peers, so we
// use local handles with a noEnsure stub to skip the get-or-create round-trip,
// falling back to a real lookup only if the direct POST fails.
export async function postUserMessage(
  config: any,
  prompt: string,
  sessionName: string,
  chatName: string | null,
  cwd: string,
  { createdAt = new Date().toISOString(), labels }: { createdAt?: string; labels?: AgentLabels } = {},
): Promise<void> {
  const honcho = await createHonchoClient(config);
  const noEnsure = () => Promise.resolve();
  await joinSharedSession(honcho, config.workspace, sessionName, chatName, cwd)
    .catch((e) => logHook("save-user-message", `Could not join the shared session: ${e}`));

  const userPeer = new Peer(config.peerName, honcho.workspaceId, honcho.http, undefined, undefined, noEnsure);
  const messages = chunkContent(prompt).map((chunk) => userPeer.message(chunk, labels ? { createdAt, metadata: { ...labels } } : { createdAt }));

  logApiCall("session.addMessages", "POST", `user prompt (${prompt.length} chars, ${messages.length} msg, direct)`);
  const session = new Session(sessionName, honcho.workspaceId, honcho.http, undefined, undefined, noEnsure);
  await addMessagesBatched(session, messages, (e) => {
    logHook("save-user-message", `Direct upload failed, retrying via get-or-create: ${e}`);
    return honcho.session(sessionName);
  });
}

/** Entry point: reads stdin once, then runs the handler. */
export async function main(): Promise<void> {
  await initHook();
  await handleSaveUserMessage();
}
